from __future__ import annotations

import ipaddress
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, List

from .windows_storage import known_folders

PROTOCOL_VERSION = "1.1.0"
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}

DEFAULT_APPROVED_WEB_DOMAINS: List[str] = [
    "google.com",
    "www.google.com",
    "duckduckgo.com",
    "html.duckduckgo.com",
    "mail.google.com",
    "calendar.google.com",
    "drive.google.com",
    "docs.google.com",
    "github.com",
    "docs.python.org",
    "developer.mozilla.org",
    "stackoverflow.com",
    "wikipedia.org",
    "en.wikipedia.org",
    "youtube.com",
    "www.youtube.com",
    "microsoft.com",
    "learn.microsoft.com",
    "aistudio.google.com",
    "ai.google.dev",
    "console.groq.com",
    "news.ycombinator.com",
    "arxiv.org",
    "npmjs.com",
    "www.npmjs.com",
    "pypi.org",
]

DEFAULT_BLOCKED_SENSITIVE_APPS: List[str] = [
    "1password",
    "bitwarden",
    "keepass",
    "keepassxc",
    "lastpass",
    "dashlane",
    "nordpass",
    "roboform",
    "credential manager",
    "windows security",
    "cmd",
    "powershell",
    "pwsh",
    "regedit",
]


def _default_authorized_folders() -> Dict[str, str]:
    roots: Dict[str, str] = {}
    folders = known_folders()
    for key in ("desktop", "documents", "downloads"):
        candidate = folders[key]
        # Preserve redirected local paths without resolving through junctions.
        if not str(candidate).startswith(("\\\\", "//")) and candidate != Path(candidate.anchor):
            roots[key] = str(candidate)

    extra_raw = os.environ.get("COMPANION_ALLOWED_FOLDERS", "").strip()
    if extra_raw:
        sep = ";" if ";" in extra_raw else ","
        for idx, raw in enumerate(extra_raw.split(sep)):
            cleaned = raw.strip()
            if not cleaned:
                continue
            path_obj = Path(cleaned).expanduser()
            resolved = str(path_obj.resolve()) if path_obj.exists() else str(path_obj)
            roots[f"custom_{idx + 1}"] = resolved

    return roots


def _parse_csv(raw: str, default: List[str]) -> List[str]:
    if not raw.strip():
        return list(default)
    return [item.strip() for item in raw.split(",") if item.strip()]


@dataclass(frozen=True)
class CompanionConfig:
    host: str
    port: int
    shared_secret: str
    token_ttl_seconds: int
    allowed_origins: List[str]
    authorized_folders: Dict[str, str]
    allowed_web_domains: List[str]
    allow_any_public_https: bool
    db_path: str
    rate_limit_per_minute: int
    default_timeout_seconds: float
    protocol_version: str = PROTOCOL_VERSION
    extra_approved_app_paths: Dict[str, str] = field(default_factory=dict)
    default_allow_screen_capture: bool = False
    default_allow_cloud_visual_disclosure: bool = False
    browser_headless: bool = False
    blocked_sensitive_apps: List[str] = field(default_factory=lambda: list(DEFAULT_BLOCKED_SENSITIVE_APPS))
    app_url: str = "http://127.0.0.1:3000"
    wake_word_enabled: bool = True
    wake_phrase: str = "hey jarvis"
    wake_word_sensitivity: float = 0.5
    wake_word_model_dir: str = ""
    tray_enabled: bool = True
    catalog_max_mib: int = 256


def validate_loopback_host(host: str) -> str:
    normalized = host.strip().lower()
    if normalized in LOOPBACK_HOSTS:
        return host.strip()
    try:
        ip = ipaddress.ip_address(normalized)
        if ip.is_loopback:
            return host.strip()
    except ValueError:
        pass
    raise ValueError(
        f"Refusing non-loopback bind host '{host}'. Companion must bind to 127.0.0.1, localhost, or ::1."
    )


def load_config(require_secret: bool = True) -> CompanionConfig:
    host = validate_loopback_host(os.environ.get("COMPANION_HOST", "127.0.0.1"))
    port_raw = os.environ.get("COMPANION_PORT", "8765").strip()
    port = int(port_raw)
    if port < 1024 or port > 65535:
        raise ValueError(f"COMPANION_PORT must be between 1024 and 65535, got {port}")

    shared_secret = os.environ.get("COMPANION_SHARED_SECRET", "").strip()
    if require_secret and len(shared_secret) < 16:
        raise RuntimeError(
            "COMPANION_SHARED_SECRET must be set (minimum 16 characters) before starting the Windows Companion."
        )

    default_origins = [
        "http://127.0.0.1:3000",
        "http://localhost:3000",
        f"http://127.0.0.1:{port}",
        f"http://localhost:{port}",
    ]
    allowed_origins = _parse_csv(os.environ.get("COMPANION_ALLOWED_ORIGINS", ""), default_origins)
    allowed_web_domains = _parse_csv(
        os.environ.get("COMPANION_ALLOWED_WEB_DOMAINS", ""),
        DEFAULT_APPROVED_WEB_DOMAINS,
    )
    allow_any_public_https = os.environ.get("COMPANION_ALLOW_ANY_PUBLIC_HTTPS", "false").strip().lower() == "true"

    default_db = str(Path(__file__).resolve().parent.parent / "data" / "companion.db")
    db_path = os.environ.get("COMPANION_DB_PATH", default_db).strip() or default_db

    extra_apps: Dict[str, str] = {}
    extra_apps_raw = os.environ.get("COMPANION_EXTRA_APPS", "").strip()
    if extra_apps_raw:
        for pair in extra_apps_raw.split(";"):
            if "=" in pair:
                name, app_path = pair.split("=", 1)
                if name.strip() and app_path.strip():
                    extra_apps[name.strip().lower()] = app_path.strip()

    allow_screen = os.environ.get("COMPANION_ALLOW_SCREEN_CAPTURE", "false").strip().lower() == "true"
    allow_cloud_vision = os.environ.get("COMPANION_ALLOW_CLOUD_VISUAL_DISCLOSURE", "false").strip().lower() == "true"
    browser_headless = os.environ.get("COMPANION_BROWSER_HEADLESS", "false").strip().lower() == "true"
    blocked_apps = _parse_csv(
        os.environ.get("COMPANION_BLOCKED_APPS", ""),
        DEFAULT_BLOCKED_SENSITIVE_APPS,
    )
    default_model_dir = str(Path(__file__).resolve().parent.parent / "models")
    app_url = os.environ.get("PROJECT_X_APP_URL", "http://127.0.0.1:3000").strip() or "http://127.0.0.1:3000"
    wake_enabled = os.environ.get("COMPANION_WAKE_WORD_ENABLED", "true").strip().lower() != "false"
    wake_phrase = os.environ.get("COMPANION_WAKE_PHRASE", "hey jarvis").strip().lower() or "hey jarvis"
    try:
        wake_sensitivity = max(
            0.1,
            min(0.95, float(os.environ.get("COMPANION_WAKE_WORD_SENSITIVITY", "0.5"))),
        )
    except ValueError:
        wake_sensitivity = 0.5
    wake_model_dir = os.environ.get("COMPANION_WAKE_MODEL_DIR", default_model_dir).strip() or default_model_dir
    tray_enabled = os.environ.get("COMPANION_TRAY_ENABLED", "true").strip().lower() != "false"

    return CompanionConfig(
        host=host,
        port=port,
        shared_secret=shared_secret,
        token_ttl_seconds=max(60, int(os.environ.get("COMPANION_TOKEN_TTL_SECONDS", "3600"))),
        allowed_origins=allowed_origins,
        authorized_folders=_default_authorized_folders(),
        allowed_web_domains=[d.lower() for d in allowed_web_domains],
        allow_any_public_https=allow_any_public_https,
        db_path=db_path,
        rate_limit_per_minute=max(10, int(os.environ.get("COMPANION_RATE_LIMIT_PER_MIN", "120"))),
        default_timeout_seconds=max(2.0, float(os.environ.get("COMPANION_DEFAULT_TIMEOUT_SEC", "20.0"))),
        extra_approved_app_paths=extra_apps,
        default_allow_screen_capture=allow_screen,
        default_allow_cloud_visual_disclosure=allow_cloud_vision,
        browser_headless=browser_headless,
        blocked_sensitive_apps=[a.lower() for a in blocked_apps],
        app_url=app_url,
        wake_word_enabled=wake_enabled,
        wake_phrase=wake_phrase,
        wake_word_sensitivity=wake_sensitivity,
        wake_word_model_dir=wake_model_dir,
        tray_enabled=tray_enabled,
        catalog_max_mib=max(16, min(4096, int(os.environ.get("COMPANION_CATALOG_MAX_MIB", "256")))),
    )
