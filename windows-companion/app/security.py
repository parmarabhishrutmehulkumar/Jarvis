from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import ipaddress
import json
import os
import sys
import re
import secrets
import stat
import threading
import time
import urllib.parse
from collections import deque
from contextvars import ContextVar
from pathlib import Path, PureWindowsPath
from typing import Deque, Dict, Iterable, List, Optional, Tuple

from .config import CompanionConfig
from .windows_storage import KNOWN_FOLDERS, known_folders

WINDOWS_RESERVED_DEVICE_NAMES = {
    "CON",
    "PRN",
    "AUX",
    "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
}

BLOCKED_EXEC_EXTENSIONS = {
    ".exe",
    ".bat",
    ".cmd",
    ".ps1",
    ".psm1",
    ".vbs",
    ".vbe",
    ".js",
    ".jse",
    ".wsf",
    ".wsh",
    ".msi",
    ".msp",
    ".scr",
    ".pif",
    ".hta",
    ".reg",
    ".lnk",
    ".url",
    ".application",
    ".appref-ms",
    ".chm",
    ".msc",
    ".com", ".cpl", ".jar", ".settingcontent-ms", ".inf", ".scf", ".iso", ".img",
    ".vhd", ".vhdx", ".docm", ".dotm", ".xlsm", ".xlam", ".pptm", ".ppam", ".ppsm",
}

SAFE_SHELL_OPEN_EXTENSIONS = {
    ".txt", ".md", ".csv", ".tsv", ".json", ".log", ".pdf", ".rtf", ".docx", ".xlsx", ".pptx",
    ".odt", ".ods", ".odp", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tif", ".tiff",
    ".mp3", ".wav", ".ogg", ".flac", ".m4a", ".mp4", ".mov", ".mkv", ".webm",
    ".zip", ".7z", ".rar", ".blend", ".psd", ".kra",
}

FILE_ATTRIBUTE_REPARSE_POINT = 0x0400

SAFE_FOLDER_NAME_RE = re.compile(r"^[^<>:\"/\\|?*\x00-\x1f]+$")


class SecurityError(Exception):
    def __init__(self, code: str, message: str, status_code: int = 403) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code


execution_stop: ContextVar[threading.Event | None] = ContextVar("execution_stop", default=None)


def require_active_execution() -> None:
    stopped = execution_stop.get()
    if stopped is not None and stopped.is_set():
        raise SecurityError("CANCELLED", "Execution was stopped before the next Windows action.", 409)


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(raw: str) -> bytes:
    padding = "=" * (-len(raw) % 4)
    return base64.urlsafe_b64decode(raw + padding)


class SlidingWindowRateLimiter:
    def __init__(self, max_requests: int, window_seconds: int = 60) -> None:
        self.max_requests = max_requests
        self.window_seconds = window_seconds
        self._lock = threading.Lock()
        self._buckets: Dict[str, Deque[float]] = {}

    def check(self, key: str) -> bool:
        now = time.monotonic()
        cutoff = now - self.window_seconds
        with self._lock:
            bucket = self._buckets.setdefault(key, deque())
            while bucket and bucket[0] < cutoff:
                bucket.popleft()
            if len(bucket) >= self.max_requests:
                return False
            bucket.append(now)
            return True


class SecurityKernel:
    """Enforces session tokens, origin checks, rate limiting, emergency stop, cancellation, and path/URL confinement."""

    def __init__(self, config: CompanionConfig) -> None:
        self.config = config
        self.rate_limiter = SlidingWindowRateLimiter(config.rate_limit_per_minute, 60)
        self.auth_rate_limiter = SlidingWindowRateLimiter(25, 60)
        self._state_lock = threading.Lock()
        self._emergency_stop_active = False
        self.disabled = False
        self.folder_grants: Dict[str, Dict[str, str]] = {}
        self._configured_roots = {}
        for key, root in config.authorized_folders.items():
            path = Path(os.path.abspath(Path(root).expanduser()))
            try:
                self._validate_path_tokens(str(path))
                self._validate_path_components(path, missing_allowed=True)
                canonical = Path(os.path.realpath(path))
                self._validate_path_tokens(str(canonical))
                self._configured_roots[key] = canonical
            except (OSError, SecurityError):
                # Keep unusable configured locations visible; dispatch still checks them.
                self._configured_roots[key] = path
        self.filesystem_exclusions: tuple[Path, ...] = ()
        self.filesystem_policy_generation = 0
        self._policy_db = Path(config.db_path).resolve() if config.db_path != ":memory:" else None
        project_root = Path(__file__).resolve().parents[2]
        data_dir = Path(os.environ.get("PROJECT_X_DATA_DIR") or project_root / "data").resolve()
        self._protected_state = {data_dir / "project-x-store.json", data_dir / "context-sessions.json"}
        self._credential_roots = tuple(Path.home() / name for name in (".ssh", ".aws", ".gnupg"))
        self._system_root = Path(os.environ["SystemRoot"]) if sys.platform == "win32" and "SystemRoot" in os.environ else None
        self._emergency_stop_reason: Optional[str] = None
        self._emergency_stop_at: Optional[int] = None
        self._active_tasks: Dict[str, Tuple[asyncio.Task, threading.Event]] = {}

    def verify_shared_secret(self, candidate: str) -> bool:
        if not candidate or not self.config.shared_secret:
            return False
        return hmac.compare_digest(candidate.encode("utf-8"), self.config.shared_secret.encode("utf-8"))

    def mint_session_token(self, client_name: str = "project-x-server") -> Tuple[str, int]:
        now = int(time.time())
        expires_at = now + self.config.token_ttl_seconds
        payload = {
            "iss": "project-x-windows-companion",
            "sub": client_name[:64],
            "iat": now,
            "exp": expires_at,
            "jti": secrets.token_hex(16),
        }
        payload_bytes = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
        encoded_payload = _b64url_encode(payload_bytes)
        sig = hmac.new(
            self.config.shared_secret.encode("utf-8"),
            encoded_payload.encode("ascii"),
            hashlib.sha256,
        ).digest()
        return f"{encoded_payload}.{_b64url_encode(sig)}", expires_at * 1000

    def verify_session_token(self, token: str) -> Dict[str, object]:
        if not token or "." not in token:
            raise SecurityError("UNAUTHORIZED", "Missing or malformed session token.", 401)
        encoded_payload, encoded_sig = token.split(".", 1)
        expected_sig = hmac.new(
            self.config.shared_secret.encode("utf-8"),
            encoded_payload.encode("ascii"),
            hashlib.sha256,
        ).digest()
        try:
            provided_sig = _b64url_decode(encoded_sig)
        except Exception as exc:
            raise SecurityError("UNAUTHORIZED", "Invalid session token signature encoding.", 401) from exc

        if not hmac.compare_digest(provided_sig, expected_sig):
            raise SecurityError("UNAUTHORIZED", "Invalid session token signature.", 401)

        try:
            payload = json.loads(_b64url_decode(encoded_payload).decode("utf-8"))
        except Exception as exc:
            raise SecurityError("UNAUTHORIZED", "Corrupted session token payload.", 401) from exc

        exp = int(payload.get("exp", 0))
        if int(time.time()) >= exp:
            raise SecurityError("TOKEN_EXPIRED", "Companion session token has expired.", 401)

        return payload

    def validate_origin(self, origin: Optional[str]) -> None:
        if origin is None or not origin.strip():
            # Server-to-server HTTP/WS clients on loopback may omit Origin; Bearer token is still mandatory.
            return
        normalized = origin.strip().rstrip("/")
        allowed = {o.rstrip("/") for o in self.config.allowed_origins}
        if normalized not in allowed:
            raise SecurityError(
                "ORIGIN_FORBIDDEN",
                f"Origin '{normalized}' is not in the companion allowed_origins list.",
                403,
            )

    def is_emergency_stop_active(self) -> bool:
        with self._state_lock:
            return self._emergency_stop_active

    def get_emergency_stop_state(self) -> Dict[str, object]:
        with self._state_lock:
            return {
                "active": self._emergency_stop_active,
                "reason": self._emergency_stop_reason,
                "triggeredAt": self._emergency_stop_at,
            }

    def register_task(self, request_id: str, task: asyncio.Task, stop: threading.Event) -> None:
        with self._state_lock:
            if request_id in self._active_tasks:
                raise SecurityError("REQUEST_ALREADY_RUNNING", "This request is already running.", 409)
            self._active_tasks[request_id] = (task, stop)

    def unregister_task(self, request_id: str) -> None:
        with self._state_lock:
            self._active_tasks.pop(request_id, None)

    def cancel_request(self, request_id: str) -> bool:
        with self._state_lock:
            active = self._active_tasks.get(request_id)
        if active and not active[0].done():
            task, stop = active
            stop.set()
            task.cancel()
            return True
        return False

    def trigger_emergency_stop(self, reason: str = "User triggered emergency stop") -> int:
        with self._state_lock:
            self._emergency_stop_active = True
            self._emergency_stop_reason = reason[:200]
            self._emergency_stop_at = int(time.time() * 1000)
        return self.cancel_active_tasks()

    def cancel_active_tasks(self) -> int:
        cancelled = 0
        with self._state_lock:
            tasks = list(self._active_tasks.values())
        for task, stop in tasks:
            stop.set()
            if not task.done():
                task.cancel()
                cancelled += 1
        return cancelled

    def reset_emergency_stop(self) -> None:
        with self._state_lock:
            self._emergency_stop_active = False
            self._emergency_stop_reason = None
            self._emergency_stop_at = None

    @staticmethod
    def _is_reparse_point_or_symlink(path: Path) -> bool:
        if os.path.islink(path):
            return True
        try:
            st = os.lstat(path)
        except OSError:
            return False
        if stat.S_ISLNK(st.st_mode):
            return True
        attrs = getattr(st, "st_file_attributes", 0)
        if attrs & FILE_ATTRIBUTE_REPARSE_POINT:
            return True
        return False

    @staticmethod
    def _validate_path_components(path: Path, *, missing_allowed: bool = False) -> None:
        for component in (*reversed(path.parents), path):
            try:
                info = os.lstat(component)
            except FileNotFoundError:
                if missing_allowed:
                    return
                raise
            except PermissionError as exc:
                raise SecurityError("WINDOWS_ACCESS_DENIED", f"Windows denied access to '{component}'.") from exc
            if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & FILE_ATTRIBUTE_REPARSE_POINT:
                raise SecurityError("REPARSE_BLOCKED", f"Windows link or reparse point blocked at '{component}'.")

    def prepare_folder_grant(self, raw_path: str, access: str) -> Tuple[str, Dict[str, str]]:
        path = Path(raw_path.strip())
        self._validate_path_tokens(raw_path)
        if not path.is_absolute():
            raise SecurityError("INVALID_PATH", "Enter an absolute local Windows folder or drive path.", 400)
        try:
            self._validate_path_components(path)
            path = path.resolve(strict=True)
            self._validate_path_tokens(str(path))
            self.validate_filesystem_target(path)
            if not path.is_dir():
                raise SecurityError("NOT_A_FOLDER", "Select a folder or drive root.", 400)
            with os.scandir(path):
                pass
        except FileNotFoundError as exc:
            raise SecurityError("FOLDER_NOT_FOUND", "The selected folder does not exist.", 404) from exc
        except PermissionError as exc:
            raise SecurityError("WINDOWS_ACCESS_DENIED", "Windows denied access to the selected folder.") from exc
        key = "grant_" + hashlib.sha256(os.path.normcase(str(path)).encode("utf-8")).hexdigest()[:24]
        from .windows_storage import volume_id
        return key, {"path": str(path), "access": access, "volume": str(path.stat().st_dev),
                     **({"nativeVolume": native} if (native := volume_id(path)) else {})}

    def authorized_roots(self, *, allow_grants: bool = True) -> Dict[str, Path]:
        roots = dict(self._configured_roots)
        if allow_grants:
            roots.update({key: Path(grant["path"]) for key, grant in self.folder_grants.items()})
        return roots

    def validate_filesystem_target(self, path: Path) -> None:
        name = path.name.lower()
        if (path in self._protected_state or any(path.is_relative_to(root) for root in self._credential_roots)
                or any(path.is_relative_to(root) for root in self.filesystem_exclusions)
                or self._system_root and path.is_relative_to(self._system_root)
                or name == ".env" or name.startswith(".env.") and name != ".env.example"
                or self._policy_db and path.parent == self._policy_db.parent
                and (path == self._policy_db or name.startswith(self._policy_db.name.lower() + "-")
                     or name == "filesystem-catalog.db" or name.startswith("filesystem-catalog.db-"))):
            raise SecurityError("SENSITIVE_FILE_BLOCKED", "This file is protected by OPHION policy.")

    @staticmethod
    def _validate_path_tokens(raw_path: str) -> None:
        if not raw_path or not raw_path.strip():
            raise SecurityError("INVALID_PATH", "Path cannot be empty.", 400)
        if "\x00" in raw_path:
            raise SecurityError("INVALID_PATH", "Null bytes are not allowed in paths.", 400)
        trimmed = raw_path.strip()
        if trimmed.startswith("\\\\") or trimmed.startswith("//"):
            raise SecurityError("UNC_BLOCKED", "UNC network paths are blocked for security.", 403)
        if len(trimmed) >= 2 and trimmed[1] == ":" and (len(trimmed) == 2 or trimmed[2] not in ("\\", "/")):
            raise SecurityError("INVALID_PATH", "Drive-relative paths are not allowed.", 403)

        segments = [seg for seg in re.split(r"[\\/]+", trimmed) if seg]
        for seg in segments:
            if seg == ".." or seg == ".":
                raise SecurityError("PATH_TRAVERSAL", "Path traversal segments ('.', '..') are not allowed.", 403)
            if (":" in seg and not (seg == segments[0] and re.fullmatch(r"[A-Za-z]:", seg))) or seg.endswith((" ", ".")):
                raise SecurityError("INVALID_PATH", "Windows streams and ambiguous path segments are not allowed.", 403)
            stem = seg.split(".", 1)[0].rstrip().upper()
            if stem in WINDOWS_RESERVED_DEVICE_NAMES:
                raise SecurityError(
                    "RESERVED_DEVICE_NAME",
                    f"Windows reserved device name '{seg}' is not allowed.",
                    403,
                )

    def resolve_confined_path(
        self,
        raw_path: str,
        default_root_key: str = "desktop",
        allow_executable_target: bool = False,
        write: bool = False,
        allow_grants: bool = True,
    ) -> Tuple[Path, str]:
        """Resolve a user/model-supplied folder or file path strictly inside authorized_folders."""
        self._validate_path_tokens(raw_path)
        trimmed = raw_path.strip()

        authorized = self.authorized_roots(allow_grants=allow_grants)
        if not authorized:
            raise SecurityError("PATH_OUTSIDE_SANDBOX", "No local folder is authorized.")

        candidate: Optional[Path] = None
        matched_key: Optional[str] = None

        # Match friendly prefixes like "Desktop/Research" or "Documents\Notes"
        normalized_slashes = trimmed.replace("\\", "/")
        parts = [p for p in normalized_slashes.split("/") if p]
        first_lower = parts[0].lower() if parts else ""
        if sys.platform == "win32" and PureWindowsPath(trimmed).root and not PureWindowsPath(trimmed).drive:
            raise SecurityError("PATH_OUTSIDE_SANDBOX", "Drive-root-relative paths are not allowed.", 403)
        if PureWindowsPath(trimmed).is_absolute() or Path(trimmed).is_absolute():
            candidate = Path(trimmed)
        elif first_lower in authorized:
            matched_key = first_lower
            base = authorized[first_lower]
            candidate = base.joinpath(*parts[1:]) if len(parts) > 1 else base
        elif first_lower in KNOWN_FOLDERS:
            candidate = known_folders()[first_lower].joinpath(*parts[1:])
        else:
            fallback_key = default_root_key if default_root_key in authorized else next(iter(authorized))
            matched_key = fallback_key
            candidate = authorized[fallback_key].joinpath(*parts)

        # Ensure candidate resolves cleanly inside one of the authorized roots
        candidate_path = Path(os.path.abspath(candidate))
        self._validate_path_components(candidate_path, missing_allowed=True)
        candidate_real = Path(os.path.realpath(candidate_path))
        self._validate_path_tokens(str(candidate_real))
        containing = [(key, root) for key, root in authorized.items()
                      if candidate_real.is_relative_to(root)]
        if not containing:
            raise SecurityError(
                "PATH_OUTSIDE_SANDBOX",
                f"Path '{raw_path}' is outside authorized folders ({', '.join(authorized.keys())}).",
                403,
            )

        # The most specific scope wins. An explicit grant overrides a default at the same path.
        matched_key, selected_root = max(containing, key=lambda item: (len(item[1].parts), item[0] in self.folder_grants))
        grant = self.folder_grants.get(matched_key, {})
        if grant.get("volume"):
            try:
                current_volume = str(selected_root.stat().st_dev)
            except OSError as exc:
                raise SecurityError("WINDOWS_VOLUME_UNAVAILABLE", "The authorized volume is unavailable.", 409) from exc
            if current_volume != grant["volume"]:
                raise SecurityError("WINDOWS_VOLUME_CHANGED", "The selected path is on a different volume. Review and grant access again.")
        if grant.get("nativeVolume"):
            from .windows_storage import volume_id
            if volume_id(selected_root) != grant["nativeVolume"]:
                raise SecurityError("WINDOWS_VOLUME_CHANGED", "The selected path is on a different Windows volume.")
        if write and grant.get("access") == "read":
            raise SecurityError("PATH_WRITE_NOT_AUTHORIZED", "The selected scope grants read access only.")
        self.validate_filesystem_target(candidate_real)

        if not allow_executable_target and candidate_real.suffix.lower() in BLOCKED_EXEC_EXTENSIONS:
            raise SecurityError(
                "EXECUTABLE_PATH_BLOCKED",
                f"Opening executable/script file '{candidate_real.name}' directly via path tool is blocked.",
                403,
            )

        return candidate_real, matched_key

    def validate_folder_name(self, folder_name: str) -> str:
        cleaned = folder_name.strip()
        if not cleaned or len(cleaned) > 120:
            raise SecurityError("INVALID_FOLDER_NAME", "Folder name must be 1–120 characters.", 400)
        if "/" in cleaned or "\\" in cleaned or ".." in cleaned:
            raise SecurityError(
                "INVALID_FOLDER_NAME",
                "Folder name must be a single name without path separators or traversal.",
                400,
            )
        if not SAFE_FOLDER_NAME_RE.match(cleaned):
            raise SecurityError("INVALID_FOLDER_NAME", "Folder name contains invalid Windows filename characters.", 400)
        stem = cleaned.split(".", 1)[0].upper()
        if stem in WINDOWS_RESERVED_DEVICE_NAMES:
            raise SecurityError("RESERVED_DEVICE_NAME", f"'{cleaned}' is a reserved Windows device name.", 403)
        return cleaned

    def validate_website_url(self, raw_url: str) -> str:
        trimmed = raw_url.strip()
        if not trimmed or len(trimmed) > 2048:
            raise SecurityError("INVALID_URL", "URL must be between 1 and 2048 characters.", 400)

        if "://" not in trimmed:
            trimmed = f"https://{trimmed}"

        parsed = urllib.parse.urlparse(trimmed)
        if parsed.scheme.lower() != "https":
            raise SecurityError("UNSAFE_URL_SCHEME", "Only https:// URLs are permitted.", 403)

        hostname = (parsed.hostname or "").strip().lower().rstrip(".")
        if not hostname:
            raise SecurityError("INVALID_URL", "URL is missing a hostname.", 400)

        if hostname in {"localhost"} or hostname.endswith(".local") or hostname.endswith(".internal"):
            raise SecurityError("PRIVATE_HOST_BLOCKED", "Local or internal hostnames are blocked.", 403)

        try:
            ip = ipaddress.ip_address(hostname)
            if (
                ip.is_private
                or ip.is_loopback
                or ip.is_link_local
                or ip.is_multicast
                or ip.is_reserved
                or ip.is_unspecified
            ):
                raise SecurityError("PRIVATE_IP_BLOCKED", "Private, loopback, or metadata IP addresses are blocked.", 403)
        except ValueError:
            pass

        if not self.config.allow_any_public_https:
            allowed_domains: Iterable[str] = self.config.allowed_web_domains
            matched = any(
                hostname == domain or hostname.endswith(f".{domain}")
                for domain in allowed_domains
            )
            if not matched:
                raise SecurityError(
                    "DOMAIN_NOT_APPROVED",
                    f"Domain '{hostname}' is not in the companion's approved website allowlist.",
                    403,
                )

        return parsed.geturl()

    # --- Phase 7 Security & Privacy Guards ---

    SENSITIVE_FIELD_RE = re.compile(
        r"\b(password|passcode|passphrase|pin\s*code|otp|one[- ]time|2fa|secret|api[-_ ]?key|access[-_ ]?token|auth[-_ ]?token|cvv|cvc|card[-_ ]?number|ssn|social[-_ ]?security|private[-_ ]?key|seed[-_ ]?phrase)\b",
        re.IGNORECASE,
    )

    SECRET_REDACTION_PATTERNS: Tuple[Tuple[re.Pattern[str], str], ...] = (
        (re.compile(r"\bAIza[0-9A-Za-z_-]{20,}\b"), "[REDACTED_GOOGLE_KEY]"),
        (re.compile(r"\bgsk_[0-9A-Za-z_-]{16,}\b"), "[REDACTED_GROQ_KEY]"),
        (re.compile(r"\bsk-[0-9A-Za-z_-]{16,}\b"), "[REDACTED_API_KEY]"),
        (re.compile(r"\bghp_[0-9A-Za-z]{20,}\b"), "[REDACTED_GITHUB_TOKEN]"),
        (re.compile(r"(?im)^([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|API_KEY|PRIVATE_KEY)[A-Z0-9_]*\s*=\s*)(.+)$"), r"\1[REDACTED]"),
    )

    ALLOWED_READ_DOCUMENT_EXTENSIONS = {
        ".txt", ".md", ".markdown", ".json", ".csv", ".tsv", ".log", ".yaml", ".yml",
        ".xml", ".toml", ".ini", ".cfg", ".conf", ".env.example", ".py", ".ts", ".tsx",
        ".js", ".jsx", ".css", ".html", ".sql", ".docx", ".xlsx", ".pdf",
    }

    ALLOWED_WRITE_FILE_EXTENSIONS = {
        ".txt", ".md", ".markdown", ".json", ".csv", ".tsv", ".log", ".yaml", ".yml",
        ".xml", ".docx", ".xlsx", ".html", ".css",
    }

    def get_effective_policy(self, stored_overrides: Optional[Dict[str, object]] = None) -> Dict[str, object]:
        ov = stored_overrides or {}
        blocked_raw = ov.get("blockedApps", self.config.blocked_sensitive_apps)
        blocked = [str(x).strip().lower() for x in (blocked_raw if isinstance(blocked_raw, list) else self.config.blocked_sensitive_apps) if str(x).strip()]
        allowed_raw = ov.get("allowedApps", [])
        allowed = [str(x).strip().lower() for x in (allowed_raw if isinstance(allowed_raw, list) else []) if str(x).strip()]
        return {
            "allowScreenCapture": bool(ov.get("allowScreenCapture", self.config.default_allow_screen_capture)),
            "allowCloudVisualDisclosure": bool(ov.get("allowCloudVisualDisclosure", self.config.default_allow_cloud_visual_disclosure)),
            "allowBrowserAutomation": bool(ov.get("allowBrowserAutomation", True)),
            "allowGuiAutomation": bool(ov.get("allowGuiAutomation", True)),
            "allowDevWorkspaceWrite": bool(ov.get("allowDevWorkspaceWrite", False)),
            "blockedApps": blocked,
            "allowedApps": allowed,
        }

    def check_app_allowed(
        self,
        app_or_process_name: str,
        window_title: str = "",
        policy: Optional[Dict[str, object]] = None,
    ) -> None:
        eff = policy or self.get_effective_policy()
        combined = f"{app_or_process_name} {window_title}".lower()
        blocked_list = eff.get("blockedApps", self.config.blocked_sensitive_apps)
        if isinstance(blocked_list, list):
            for blocked in blocked_list:
                b = str(blocked).strip().lower()
                if b and b in combined:
                    raise SecurityError(
                        "SENSITIVE_APP_BLOCKED",
                        f"Application/window matching '{b}' is protected by privacy policy and cannot be automated.",
                        403,
                    )
        allowed_list = eff.get("allowedApps", [])
        if isinstance(allowed_list, list) and len(allowed_list) > 0 and app_or_process_name.strip():
            lower_app = app_or_process_name.strip().lower()
            if not any(a in lower_app for a in allowed_list):
                raise SecurityError(
                    "APP_NOT_IN_ALLOWLIST",
                    f"Application '{app_or_process_name}' is not in the configured allowedApps policy.",
                    403,
                )

    def check_sensitive_field(
        self,
        *,
        label: str = "",
        role: str = "",
        automation_id: str = "",
        is_password: bool = False,
        window_title: str = "",
    ) -> None:
        if is_password:
            raise SecurityError(
                "SENSITIVE_FIELD_BLOCKED",
                "Interaction with password or masked credential fields is strictly blocked.",
                403,
            )
        combined = f"{label} {role} {automation_id} {window_title}".strip()
        if combined and self.SENSITIVE_FIELD_RE.search(combined):
            raise SecurityError(
                "SENSITIVE_FIELD_BLOCKED",
                f"Field or window '{label or window_title}' appears to involve sensitive credentials/tokens/messages and is protected.",
                403,
            )

    @classmethod
    def redact_sensitive_text(cls, text: str) -> str:
        redacted = text
        for pattern, replacement in cls.SECRET_REDACTION_PATTERNS:
            redacted = pattern.sub(replacement, redacted)
        return redacted

    def validate_safe_file_read(self, path: Path) -> None:
        lower_name = path.name.lower()
        if lower_name == ".env" or (lower_name.startswith(".env.") and lower_name != ".env.example"):
            raise SecurityError(
                "SENSITIVE_FILE_BLOCKED",
                f"Direct reading of secret environment file '{path.name}' is blocked for privacy.",
                403,
            )
        suffix = path.suffix.lower()
        if suffix and suffix not in self.ALLOWED_READ_DOCUMENT_EXTENSIONS and not lower_name.endswith(".env.example"):
            raise SecurityError(
                "UNSUPPORTED_FILE_TYPE",
                f"File extension '{suffix}' is not in the supported safe document/source read list.",
                403,
            )

    def validate_safe_file_write(self, path: Path) -> None:
        self.validate_folder_name(path.name)
        suffix = path.suffix.lower()
        if suffix in BLOCKED_EXEC_EXTENSIONS:
            raise SecurityError(
                "EXECUTABLE_PATH_BLOCKED",
                f"Creating or writing executable/script file '{path.name}' is blocked.",
                403,
            )
        if suffix not in self.ALLOWED_WRITE_FILE_EXTENSIONS:
            raise SecurityError(
                "UNSUPPORTED_WRITE_EXTENSION",
                f"Writing files with extension '{suffix or '(none)'}' is not permitted.",
                403,
            )

