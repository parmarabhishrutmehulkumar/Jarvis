from __future__ import annotations

import asyncio
import difflib
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

from ..config import CompanionConfig
from ..security import SecurityError

try:
    import psutil  # type: ignore
except ImportError:  # pragma: no cover
    psutil = None  # type: ignore

if sys.platform == "win32":
    import winreg  # type: ignore
else:  # pragma: no cover
    winreg = None  # type: ignore


# Discovery cache lifetime (seconds). Invalidation also happens whenever a
# launch fails to find its target so newly installed apps appear immediately.
APP_DISCOVERY_CACHE_TTL = 600.0
_app_discovery_cache: Optional[Dict[str, Any]] = None


def invalidate_app_discovery_cache() -> None:
    global _app_discovery_cache
    _app_discovery_cache = None


BLOCKED_BINARIES = {
    "cmd",
    "cmd.exe",
    "powershell",
    "powershell.exe",
    "pwsh",
    "pwsh.exe",
    "wscript",
    "wscript.exe",
    "cscript",
    "cscript.exe",
    "mshta",
    "mshta.exe",
    "reg",
    "reg.exe",
    "regedit",
    "regedit.exe",
    "python",
    "python.exe",
    "python3",
    "pythonw",
    "bash",
    "wsl",
    "wsl.exe",
    "rundll32",
    "rundll32.exe",
}

BUILTIN_SAFE_APPS: Dict[str, Dict[str, Any]] = {
    "notepad": {"name": "Notepad", "aliases": ["notepad", "notepad.exe"], "exe": "notepad.exe", "source": "windows_builtin"},
    "calculator": {"name": "Calculator", "aliases": ["calculator", "calc", "calc.exe"], "exe": "calc.exe", "source": "windows_builtin"},
    "paint": {"name": "Paint", "aliases": ["paint", "mspaint", "mspaint.exe"], "exe": "mspaint.exe", "source": "windows_builtin"},
    "file explorer": {"name": "File Explorer", "aliases": ["explorer", "file explorer", "explorer.exe"], "exe": "explorer.exe", "source": "windows_builtin"},
    "task manager": {"name": "Task Manager", "aliases": ["task manager", "taskmgr", "taskmgr.exe"], "exe": "taskmgr.exe", "source": "windows_builtin"},
    "snipping tool": {"name": "Snipping Tool", "aliases": ["snipping tool", "snippingtool"], "exe": "SnippingTool.exe", "source": "windows_builtin"},
    "chrome": {"name": "Google Chrome", "aliases": ["chrome", "google chrome", "chrome.exe"], "exe": "chrome.exe", "source": "known_browser"},
    "edge": {"name": "Microsoft Edge", "aliases": ["edge", "microsoft edge", "msedge", "msedge.exe"], "exe": "msedge.exe", "source": "known_browser"},
    "firefox": {"name": "Mozilla Firefox", "aliases": ["firefox", "mozilla firefox", "firefox.exe"], "exe": "firefox.exe", "source": "known_browser"},
    "brave": {"name": "Brave", "aliases": ["brave", "brave browser", "brave.exe"], "exe": "brave.exe", "source": "known_browser"},
    "vscode": {"name": "Visual Studio Code", "aliases": ["vscode", "vs code", "visual studio code", "code", "code.exe"], "exe": "Code.exe", "source": "known_dev"},
    "vlc": {"name": "VLC media player", "aliases": ["vlc", "vlc media player", "vlc.exe"], "exe": "vlc.exe", "source": "known_media"},
    "spotify": {"name": "Spotify", "aliases": ["spotify", "spotify.exe"], "exe": "Spotify.exe", "source": "known_media"},
}

# Normalized alias hints used by the fuzzy resolver so conversational names
# ("whatsapp", "word", "only office") map onto their installed display names.
APP_NAME_ALIASES: Dict[str, str] = {
    "whatsapp": "WhatsApp",
    "whats app": "WhatsApp",
    "brave": "Brave",
    "chrome": "Google Chrome",
    "edge": "Microsoft Edge",
    "firefox": "Mozilla Firefox",
    "vscode": "Visual Studio Code",
    "vs code": "Visual Studio Code",
    "visual studio code": "Visual Studio Code",
    "code": "Visual Studio Code",
    "word": "Microsoft Word",
    "excel": "Microsoft Excel",
    "powerpoint": "Microsoft PowerPoint",
    "outlook": "Microsoft Outlook",
    "office": "Microsoft Office",
    "onlyoffice": "ONLYOFFICE",
    "only office": "ONLYOFFICE",
    "onlyoffice desktop editors": "ONLYOFFICE Desktop Editors",
    "settings": "Settings",
    "windows settings": "Settings",
    "store": "Microsoft Store",
    "spotify": "Spotify",
    "calculator": "Calculator",
    "calc": "Calculator",
    "file explorer": "File Explorer",
    "explorer": "File Explorer",
    "notepad": "Notepad",
}

# Entry priority when the same application surfaces from multiple sources.
_SOURCE_PRIORITY = {
    "configured_allowlist": 0,
    "windows_builtin": 1,
    "app_paths": 2,
    "windows_registry": 3,
    "start_menu_shortcut": 4,
    "execution_alias": 5,
    "packaged_app": 6,
    "running_process": 7,
}

# Known install locations for common non-PATH applications.
_KNOWN_EXE_LOCATIONS: List[Path] = []


def _known_exe_locations() -> List[Path]:
    global _KNOWN_EXE_LOCATIONS
    if not _KNOWN_EXE_LOCATIONS and sys.platform == "win32":
        pf = Path(os.environ.get("PROGRAMFILES", r"C:\Program Files"))
        pf86 = Path(os.environ.get("PROGRAMFILES(X86)", r"C:\Program Files (x86)"))
        la = Path(os.environ.get("LOCALAPPDATA", ""))
        _KNOWN_EXE_LOCATIONS = [
            pf / "Google" / "Chrome" / "Application" / "chrome.exe",
            pf86 / "Google" / "Chrome" / "Application" / "chrome.exe",
            pf86 / "Microsoft" / "Edge" / "Application" / "msedge.exe",
            pf / "BraveSoftware" / "Brave-Browser" / "Application" / "brave.exe",
            pf86 / "BraveSoftware" / "Brave-Browser" / "Application" / "brave.exe",
            pf / "Mozilla Firefox" / "firefox.exe",
            la / "Programs" / "Microsoft VS Code" / "Code.exe",
            pf / "Microsoft VS Code" / "Code.exe",
            pf / "VideoLAN" / "VLC" / "vlc.exe",
            la / "Programs" / "Spotify" / "Spotify.exe",
            pf / "Microsoft Office" / "root" / "Office16" / "WINWORD.EXE",
            pf / "Microsoft Office" / "root" / "Office16" / "EXCEL.EXE",
            pf / "Microsoft Office" / "root" / "Office16" / "POWERPNT.EXE",
            pf / "ONLYOFFICE" / "DesktopEditors" / "DesktopEditors.exe",
            pf / "ONLYOFFICE" / "DocSpace" / "DocSpace.exe",
        ]
    return _KNOWN_EXE_LOCATIONS


def _resolve_known_exe(exe_name: str) -> str:
    """Resolve an executable via PATH then known install locations."""
    if sys.platform != "win32":
        return ""
    resolved = shutil.which(exe_name)
    if resolved:
        return resolved
    target_lower = exe_name.lower()
    for candidate in _known_exe_locations():
        if candidate.name.lower() == target_lower and candidate.is_file():
            return str(candidate)
    return ""


def _normalize_name(value: str) -> str:
    """Lowercase, drop common corporate/edition suffix noise for matching."""
    lowered = value.strip().lower()
    for noise in ("microsoft corporation", " - shortcut", "(r)", "(tm)"):
        lowered = lowered.replace(noise, " ")
    return " ".join(lowered.split())


def _scan_registry_apps() -> List[Dict[str, str]]:
    if sys.platform != "win32" or winreg is None:
        return []

    found: Dict[str, Dict[str, str]] = {}
    uninstall_roots = [
        (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"),
        (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"),
        (winreg.HKEY_CURRENT_USER, r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"),
    ]
    for hive, subkey in uninstall_roots:
        try:
            with winreg.OpenKey(hive, subkey) as root_key:
                count = winreg.QueryInfoKey(root_key)[0]
                for idx in range(count):
                    try:
                        child_name = winreg.EnumKey(root_key, idx)
                        with winreg.OpenKey(root_key, child_name) as app_key:
                            display_name, _ = winreg.QueryValueEx(app_key, "DisplayName")
                            name_clean = str(display_name).strip()
                            if not name_clean:
                                continue
                            exe_path = ""
                            for val_name in ("DisplayIcon", "InstallLocation"):
                                try:
                                    raw_val, _ = winreg.QueryValueEx(app_key, val_name)
                                    val_str = str(raw_val).strip().strip('"').split(",")[0].strip()
                                    if val_str.lower().endswith(".exe") and os.path.isfile(val_str):
                                        exe_path = val_str
                                        break
                                except OSError:
                                    continue
                            found.setdefault(
                                name_clean.lower(),
                                {
                                    "name": name_clean,
                                    "path": exe_path,
                                    "source": "windows_registry",
                                },
                            )
                    except OSError:
                        continue
        except OSError:
            continue

    app_paths_subkey = r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths"
    for hive in (winreg.HKEY_LOCAL_MACHINE, winreg.HKEY_CURRENT_USER):
        try:
            with winreg.OpenKey(hive, app_paths_subkey) as root_key:
                count = winreg.QueryInfoKey(root_key)[0]
                for idx in range(count):
                    try:
                        exe_name = winreg.EnumKey(root_key, idx)
                        with winreg.OpenKey(root_key, exe_name) as entry_key:
                            default_val, _ = winreg.QueryValueEx(entry_key, "")
                            exe_path = str(default_val).strip().strip('"')
                            if exe_path and os.path.isfile(exe_path):
                                friendly = Path(exe_name).stem
                                found.setdefault(
                                    friendly.lower(),
                                    {
                                        "name": friendly,
                                        "path": exe_path,
                                        "source": "app_paths",
                                    },
                                )
                    except OSError:
                        continue
        except OSError:
            continue

    return list(found.values())


def _scan_start_menu_shortcuts() -> List[Dict[str, str]]:
    if sys.platform != "win32":
        return []
    candidates = [
        Path(os.environ.get("PROGRAMDATA", r"C:\ProgramData")) / "Microsoft" / "Windows" / "Start Menu" / "Programs",
        Path(os.environ.get("APPDATA", "")) / "Microsoft" / "Windows" / "Start Menu" / "Programs",
    ]
    shortcuts: Dict[str, Dict[str, str]] = {}
    for root in candidates:
        if not root.exists():
            continue
        for lnk in root.rglob("*.lnk"):
            stem = lnk.stem.strip()
            if not stem:
                continue
            lower_stem = stem.lower()
            if any(bad in lower_stem for bad in ("uninstall", "powershell", "command prompt", "cmd")):
                continue
            shortcuts.setdefault(
                lower_stem,
                {
                    "name": stem,
                    "path": str(lnk),
                    "source": "start_menu_shortcut",
                },
            )
    return list(shortcuts.values())


def _is_blocked_binary(name_or_path: str) -> bool:
    cleaned = name_or_path.strip().lower()
    base = Path(cleaned).name
    stem = Path(cleaned).stem
    return cleaned in BLOCKED_BINARIES or base in BLOCKED_BINARIES or stem in BLOCKED_BINARIES


def _scan_packaged_apps() -> List[Dict[str, str]]:
    """Enumerate Store/packaged applications (AUMIDs) via the Start Menu.

    This runs one fixed, read-only inventory command (`Get-StartApps`) with no
    caller-controlled input; it is an OS API equivalent, not an exposed shell
    endpoint. Results are cached by the caller.
    """
    if sys.platform != "win32":
        return []
    try:
        proc = subprocess.run(  # noqa: S603 - fixed read-only inventory query
            [
                "powershell.exe",
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                "Get-StartApps | ConvertTo-Json -Compress",
            ],
            capture_output=True,
            text=True,
            timeout=12,
            shell=False,
        )
        if proc.returncode != 0 or not proc.stdout.strip():
            return []
        raw = json.loads(proc.stdout)
        entries = raw if isinstance(raw, list) else [raw]
    except (OSError, ValueError, subprocess.SubprocessError):
        return []

    apps: List[Dict[str, str]] = []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        name = str(entry.get("Name") or "").strip()
        aumid = str(entry.get("AppID") or "").strip()
        if not name or not aumid or "!" not in aumid:
            continue  # classic .exe entries carry no AUMID marker
        if _is_blocked_binary(name) or _is_blocked_binary(aumid):
            continue
        apps.append({"name": name, "path": aumid, "source": "packaged_app", "aumid": aumid})
    return apps


def _scan_execution_aliases() -> List[Dict[str, str]]:
    """Find per-user app execution aliases (e.g. Store WhatsApp's whatsapp.exe)."""
    if sys.platform != "win32":
        return []
    alias_dir = Path(os.environ.get("LOCALAPPDATA", "")) / "Microsoft" / "WindowsApps"
    if not alias_dir.is_dir():
        return []
    out: List[Dict[str, str]] = []
    try:
        for entry in alias_dir.iterdir():
            if not entry.is_file() or entry.suffix.lower() != ".exe":
                continue
            if _is_blocked_binary(entry.name):
                continue
            out.append(
                {
                    "name": entry.stem,
                    "path": str(entry),
                    "source": "execution_alias",
                }
            )
    except OSError:
        return []
    return out


def _scan_running_apps() -> List[Dict[str, str]]:
    """Add currently running GUI applications so switching/launching to them works."""
    if psutil is None:
        return []
    out: Dict[str, Dict[str, str]] = {}
    for proc in psutil.process_iter(["pid", "name", "exe"]):
        try:
            name = (proc.info.get("name") or "").strip()
            exe = (proc.info.get("exe") or "").strip()
            if not name or not exe or _is_blocked_binary(name) or _is_blocked_binary(exe):
                continue
            lowered = _normalize_name(Path(name).stem)
            if lowered not in out:
                out[lowered] = {"name": Path(name).stem, "path": exe, "source": "running_process", "pid": str(proc.info["pid"])}
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            continue
    return list(out.values())


def discover_installed_apps_sync(config: CompanionConfig) -> List[Dict[str, str]]:
    """Merged, deduplicated application inventory across every Windows source.

    A single entry per normalized name wins, preferring the highest-priority
    launch mechanism (explicit config > builtin > App Paths > registry > Start
    Menu shortcut > execution alias > packaged AUMID > running process).
    """
    global _app_discovery_cache
    now = time.monotonic()
    if _app_discovery_cache is not None and now - _app_discovery_cache["at"] < APP_DISCOVERY_CACHE_TTL:
        return _app_discovery_cache["apps"]

    ranked: Dict[str, Dict[str, str]] = {}

    def _offer(entry: Dict[str, str]) -> None:
        key = _normalize_name(entry.get("name") or "")
        if not key:
            return
        if not (entry.get("path") or entry.get("aumid")):
            return  # unusable for launching or switching
        if _is_blocked_binary(entry.get("path") or ""):
            return
        current = ranked.get(key)
        if current is None or _SOURCE_PRIORITY.get(
            entry.get("source", ""), 99
        ) < _SOURCE_PRIORITY.get(current.get("source", ""), 99):
            ranked[key] = entry
        else:
            # Keep secondary identifiers (e.g. AUMID) on the surviving entry.
            if entry.get("aumid") and not ranked[key].get("aumid"):
                ranked[key]["aumid"] = entry["aumid"]
            if entry.get("pid") and not ranked[key].get("pid"):
                ranked[key]["pid"] = entry["pid"]

    for key, spec in BUILTIN_SAFE_APPS.items():
        resolved = _resolve_known_exe(spec["exe"])
        if resolved:
            _offer({"name": spec["name"], "path": resolved, "source": spec["source"]})
            _offer({"name": key, "path": resolved, "source": spec["source"]})

    for alias, custom_path in config.extra_approved_app_paths.items():
        if not _is_blocked_binary(alias) and not _is_blocked_binary(custom_path):
            _offer({"name": alias, "path": custom_path, "source": "configured_allowlist"})

    for entry in _scan_registry_apps():
        _offer(entry)
    for entry in _scan_start_menu_shortcuts():
        _offer(entry)
    for entry in _scan_execution_aliases():
        _offer(entry)
    for entry in _scan_packaged_apps():
        _offer(entry)
    for entry in _scan_running_apps():
        _offer(entry)

    apps = sorted(ranked.values(), key=lambda item: _normalize_name(item["name"]))
    _app_discovery_cache = {"at": now, "apps": apps}
    return apps


async def handle_discover_apps(args: Dict[str, Any], config: CompanionConfig) -> Dict[str, Any]:
    query = (args.get("query") or "").strip()
    limit = int(args.get("limit", 40))

    apps = await asyncio.to_thread(discover_installed_apps_sync, config)
    if query:
        alias_target = APP_NAME_ALIASES.get(_normalize_name(query), "")
        lowered = _normalize_name(query)

        def _matches(app: Dict[str, str]) -> bool:
            name = _normalize_name(app.get("name") or "")
            path = (app.get("path") or "").lower()
            if lowered and (lowered in name or lowered in path):
                return True
            if alias_target and _normalize_name(alias_target) in name:
                return True
            return _score_match(query, app.get("name") or "") >= 0.55

        apps = [app for app in apps if _matches(app)]

    total = len(apps)
    sliced = apps[:limit]
    return {
        "verified": True,
        "platform": sys.platform,
        "totalMatched": total,
        "apps": sliced,
    }


def _score_match(query: str, candidate: str) -> float:
    """Token-aware similarity in [0, 1]; rewards exact/substring hits."""
    q = _normalize_name(query)
    c = _normalize_name(candidate)
    if not q or not c:
        return 0.0
    if q == c:
        return 1.0
    if q in c or c in q:
        return 0.9
    q_tokens = set(q.split())
    c_tokens = set(c.split())
    token_overlap = len(q_tokens & c_tokens) / max(1, len(q_tokens | c_tokens))
    ratio = difflib.SequenceMatcher(None, q, c).ratio()
    return max(ratio, 0.65 * token_overlap)


def _fuzzy_resolve(app_name: str, discovered: List[Dict[str, str]]) -> Dict[str, Any]:
    """Pick the best discovery entry for a conversational app name.

    Returns {"entry": best} or {"candidates": [...]}. A unique best match must
    beat the runner-up by a margin, otherwise the caller must disambiguate.
    """
    normalized_query = _normalize_name(app_name)
    alias_target = APP_NAME_ALIASES.get(normalized_query) or ""
    alias_normalized = _normalize_name(alias_target)

    scored: List[tuple[float, Dict[str, str]]] = []
    for entry in discovered:
        display = _normalize_name(entry.get("name") or "")
        score = _score_match(app_name, entry.get("name") or "")
        if alias_normalized:
            # Conversational aliases ("word") map to canonical display names
            # ("Microsoft Word"); score the canonical form when it applies.
            score = max(score, _score_match(alias_target, entry.get("name") or ""))
            if alias_normalized == display:
                score = 1.0
        scored.append((score, entry))

    if not scored:
        return {"candidates": []}

    scored.sort(key=lambda pair: pair[0], reverse=True)
    top_score, top_entry = scored[0]
    if top_score < 0.55:
        return {"candidates": [e for _s, e in scored[:5]]}
    runner_up = scored[1][0] if len(scored) > 1 else 0.0
    # Distinct applications with near-identical scores are ambiguous.
    if top_score - runner_up < 0.15 and top_score < 0.95:
        distinct: List[Dict[str, str]] = []
        seen: set[str] = set()
        for _s, e in scored[:5]:
            key = _normalize_name(e.get("name") or "")
            if key and key not in seen:
                seen.add(key)
                distinct.append(e)
        return {"candidates": distinct[:4]}
    return {"entry": top_entry}


def _resolve_launch_target(app_name: str, config: CompanionConfig) -> Dict[str, str]:
    cleaned = app_name.strip()
    lower = cleaned.lower()
    if _is_blocked_binary(lower):
        raise SecurityError(
            "SHELL_BINARY_BLOCKED",
            f"Launching shell or interpreter binary '{cleaned}' is prohibited by security policy.",
            403,
        )

    # 1. Explicit configured extra apps
    if lower in config.extra_approved_app_paths:
        target = config.extra_approved_app_paths[lower]
        if _is_blocked_binary(target):
            raise SecurityError("SHELL_BINARY_BLOCKED", "Configured target is blocked.", 403)
        return {"name": cleaned, "path": target, "source": "configured_allowlist"}

    # 2. Discovered installed apps (registry + App Paths + Start Menu + Store + aliases + running)
    discovered = discover_installed_apps_sync(config)
    resolution = _fuzzy_resolve(cleaned, discovered)
    entry = resolution.get("entry")
    if entry and (entry.get("path") or entry.get("aumid")):
        return entry  # type: ignore[return-value]

    # 3. Built-in safe aliases fallback (PATH + known install locations)
    for spec in BUILTIN_SAFE_APPS.values():
        if lower == spec["name"].lower() or lower in spec["aliases"] or _normalize_name(cleaned) in [
            _normalize_name(a) for a in spec["aliases"]
        ] + [_normalize_name(spec["name"])]:
            resolved = _resolve_known_exe(spec["exe"])
            return {"name": spec["name"], "path": resolved or spec["exe"], "source": spec["source"]}

    candidates = resolution.get("candidates") or []
    if candidates:
        listed = ", ".join(sorted({c.get("name") or "?" for c in candidates[:5]}))
        raise SecurityError(
            "APP_AMBIGUOUS",
            f"Multiple installed applications matched '{cleaned}'. Candidates: {listed}. Ask the user to be more specific.",
            409,
        )
    raise SecurityError(
        "APP_NOT_APPROVED_OR_FOUND",
        f"Application '{cleaned}' was not found among approved or installed Windows applications.",
        404,
    )


async def handle_launch_app(args: Dict[str, Any], config: CompanionConfig) -> Dict[str, Any]:
    if sys.platform != "win32":
        raise SecurityError(
            "WINDOWS_REQUIRED",
            f"Cannot launch Windows desktop app on non-Windows host ({sys.platform}).",
            501,
        )

    invalidate_on_missing = bool(args.get("refreshCache", False))

    def _attempt() -> Dict[str, Any]:
        target = _resolve_launch_target(args["appName"], config)
        target_path = target.get("path", "")
        aumid = target.get("aumid") or (target_path if "!" in target_path and not target_path.lower().endswith((".exe", ".lnk")) else None)
        if _is_blocked_binary(target_path):
            raise SecurityError("SHELL_BINARY_BLOCKED", "Blocked binary target.", 403)

        launched_pid: Optional[int] = None
        expected_stem = ""

        if aumid:
            if "!" not in aumid or len(aumid) > 512 or any(ch in aumid for ch in " ;&|<>\"'"):
                raise SecurityError("INVALID_AUMID", "Packaged application identifier failed validation.", 400)
            os.startfile(f"shell:AppsFolder\\{aumid}")  # noqa: S606 - OS-validated AUMID launch
            expected_stem = _normalize_name(target.get("name") or "")
        elif target_path.lower().endswith(".lnk"):
            if not os.path.isfile(target_path):
                raise SecurityError("APP_SHORTCUT_MISSING", f"Shortcut '{target_path}' does not exist.", 404)
            os.startfile(target_path)  # noqa: S606 - validated Start Menu .lnk only
            expected_stem = Path(target["name"]).stem.lower()
        else:
            resolved_exe = shutil.which(target_path) or target_path
            if not os.path.isfile(resolved_exe):
                raise SecurityError("APP_EXECUTABLE_MISSING", f"Executable '{resolved_exe}' was not found on disk.", 404)
            proc = subprocess.Popen([resolved_exe], shell=False)  # noqa: S603 - allowlisted path
            launched_pid = proc.pid
            expected_stem = Path(resolved_exe).stem.lower()

        verified = False
        verified_process_name: Optional[str] = None
        if psutil is not None:
            deadline = time.monotonic() + 3.5
            while time.monotonic() < deadline:
                if launched_pid is not None:
                    try:
                        p = psutil.Process(launched_pid)
                        if p.is_running():
                            verified = True
                            verified_process_name = p.name()
                            break
                    except psutil.Error:
                        pass
                # Also check matching process name (e.g. UWP Calculator or .lnk spawns child process)
                for p in psutil.process_iter(["pid", "name"]):
                    pname = (p.info.get("name") or "").lower()
                    if expected_stem and (expected_stem in pname or expected_stem in pname.replace(" ", "")):
                        verified = True
                        launched_pid = launched_pid or p.info.get("pid")
                        verified_process_name = p.info.get("name")
                        break
                if verified:
                    break
                time.sleep(0.25)

        return {
            "launched": True,
            "verified": verified,
            "appName": target.get("name"),
            "executablePath": target_path,
            "launchMethod": "aumid" if aumid else ("shortcut" if target_path.lower().endswith(".lnk") else "executable"),
            "source": target.get("source"),
            "pid": launched_pid,
            "processName": verified_process_name,
        }

    try:
        return await asyncio.to_thread(_attempt)
    except SecurityError as exc:
        if exc.code == "APP_NOT_APPROVED_OR_FOUND" or exc.code == "APP_AMBIGUOUS":
            # A newly installed app may not be in the cache yet.
            if not invalidate_on_missing:
                invalidate_app_discovery_cache()
                return await asyncio.to_thread(_attempt)
        raise


async def handle_list_running_apps(args: Dict[str, Any], _config: CompanionConfig) -> Dict[str, Any]:
    if psutil is None:
        raise SecurityError("DEPENDENCY_MISSING", "psutil is not installed.", 500)

    query = (args.get("query") or "").strip().lower()
    limit = int(args.get("limit", 40))

    def _collect() -> Dict[str, Any]:
        processes: List[Dict[str, Any]] = []
        for proc in psutil.process_iter(["pid", "name", "memory_info", "status"]):
            try:
                info = proc.info
                name = (info.get("name") or "").strip()
                if not name:
                    continue
                if query and query not in name.lower():
                    continue
                mem_info = info.get("memory_info")
                mem_mb = round((mem_info.rss / (1024 * 1024)), 1) if mem_info else 0.0
                processes.append(
                    {
                        "pid": info["pid"],
                        "name": name,
                        "memoryMb": mem_mb,
                        "status": info.get("status") or "running",
                    }
                )
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                continue

        processes.sort(key=lambda item: item["memoryMb"], reverse=True)
        return {
            "verified": True,
            "totalProcesses": len(processes),
            "processes": processes[:limit],
        }

    return await asyncio.to_thread(_collect)


async def handle_is_app_running(args: Dict[str, Any], _config: CompanionConfig) -> Dict[str, Any]:
    if psutil is None:
        raise SecurityError("DEPENDENCY_MISSING", "psutil is not installed.", 500)

    target = args["appName"].strip().lower()
    stem = target[:-4] if target.endswith(".exe") else target

    def _check() -> Dict[str, Any]:
        matches: List[Dict[str, Any]] = []
        for proc in psutil.process_iter(["pid", "name", "memory_info"]):
            try:
                name = (proc.info.get("name") or "").strip()
                lower_name = name.lower()
                if not name:
                    continue
                if lower_name == target or lower_name == f"{stem}.exe" or stem in lower_name:
                    mem_info = proc.info.get("memory_info")
                    matches.append(
                        {
                            "pid": proc.info["pid"],
                            "name": name,
                            "memoryMb": round((mem_info.rss / (1024 * 1024)), 1) if mem_info else 0.0,
                        }
                    )
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                continue

        return {
            "verified": True,
            "appName": args["appName"],
            "running": len(matches) > 0,
            "matchCount": len(matches),
            "matches": matches[:20],
        }

    return await asyncio.to_thread(_check)


# ---------------------------------------------------------------------------
# Application switching and closing (target-aware, verified)
# ---------------------------------------------------------------------------

from .environment import _enumerate_windows_enriched_sync  # noqa: E402

BROWSER_PROCESS_NAMES = {"chrome.exe", "msedge.exe", "brave.exe", "firefox.exe", "opera.exe", "vivaldi.exe"}


def _windows_for_app(app_name: str, config: CompanionConfig, limit: int = 60) -> tuple[List[Dict[str, Any]], Dict[str, Any]]:
    """Resolve the open windows belonging to a named application.

    Matching is done on the window's process executable stem and the window
    title, using the same normalization and alias map as app discovery.
    """
    win_data = _enumerate_windows_enriched_sync(limit)
    open_windows: List[Dict[str, Any]] = list(win_data.get("openWindows") or [])

    normalized_query = _normalize_name(app_name)
    alias_target = APP_NAME_ALIASES.get(normalized_query, "")
    alias_normalized = _normalize_name(alias_target)

    def _window_score(win: Dict[str, Any]) -> float:
        process_name = _normalize_name(Path(win.get("processName") or "").stem)
        title = _normalize_name(win.get("title") or "")
        score = max(
            _score_match(app_name, Path(win.get("processName") or "").stem),
            _score_match(app_name, win.get("title") or ""),
            _score_match(process_name, normalized_query) * 0.8,
        )
        if alias_normalized:
            score = max(score, _score_match(alias_target, win.get("title") or ""))
            if alias_normalized == process_name:
                score = max(score, 0.95)
        return score

    scored = sorted(
        ((w, _window_score(w)) for w in open_windows),
        key=lambda pair: pair[1],
        reverse=True,
    )
    relevant = [w for w, s in scored if s >= 0.55]
    if not relevant:
        # Fall back to discovery: is the app even installed/running as a process?
        discovered = discover_installed_apps_sync(config)
        resolution = _fuzzy_resolve(app_name, discovered)
        entry = resolution.get("entry")
        if entry:
            stem = _normalize_name(Path(entry.get("path") or entry.get("name") or "").stem)
            relevant = [
                w
                for w in open_windows
                if stem and stem in _normalize_name(Path(w.get("processName") or "").stem)
            ]
    return relevant, win_data


def _set_foreground(hwnd: int) -> bool:
    user32 = ctypes_win32()
    if user32 is None:
        return False
    if user32.IsIconic(hwnd):
        user32.ShowWindow(hwnd, 9)  # SW_RESTORE
    user32.SetForegroundWindow(hwnd)
    time.sleep(0.2)
    fg = user32.GetForegroundWindow()
    return int(fg) == int(hwnd)


def ctypes_win32():
    if sys.platform != "win32":
        return None
    import ctypes

    return ctypes.windll.user32


async def handle_switch_app(args: Dict[str, Any], config: CompanionConfig) -> Dict[str, Any]:
    if sys.platform != "win32":
        raise SecurityError("WINDOWS_REQUIRED", f"Switching applications requires Windows ({sys.platform}).", 501)

    app_name = str(args["appName"]).strip()
    action = str(args.get("action", "focus")).lower()  # focus|minimize|maximize|restore

    def _switch() -> Dict[str, Any]:
        matches, win_data = _windows_for_app(app_name, config)
        if not matches:
            raise SecurityError(
                "APP_WINDOW_NOT_FOUND",
                f"No open window matched application '{app_name}'. Launch it first with win_launch_app.",
                404,
            )
        target = matches[0]
        hwnd = int(target["hwnd"])
        user32 = ctypes_win32()
        if action == "minimize":
            user32.ShowWindow(hwnd, 6)  # SW_MINIMIZE
        elif action == "maximize":
            user32.ShowWindow(hwnd, 3)  # SW_MAXIMIZE
            _set_foreground(hwnd)
        elif action == "restore":
            user32.ShowWindow(hwnd, 9)  # SW_RESTORE
            _set_foreground(hwnd)
        else:
            _set_foreground(hwnd)

        time.sleep(0.3)
        after = _enumerate_windows_enriched_sync(40)
        target_after = next(
            (w for w in after.get("openWindows", []) if int(w["hwnd"]) == hwnd), None
        )
        fg = after.get("activeWindow")
        if action == "minimize":
            verified = bool(target_after and target_after.get("state") == "minimized")
        else:
            verified = bool(fg and int(fg.get("hwnd", -1)) == hwnd)
        return {
            "switched": verified,
            "verified": verified,
            "action": action,
            "appName": app_name,
            "matchedWindows": len(matches),
            "targetWindow": target,
            "foregroundAfter": fg,
        }

    return await asyncio.to_thread(_switch)


async def handle_close_app(args: Dict[str, Any], config: CompanionConfig) -> Dict[str, Any]:
    if sys.platform != "win32":
        raise SecurityError("WINDOWS_REQUIRED", f"Closing applications requires Windows ({sys.platform}).", 501)

    app_name = str(args["appName"]).strip()
    mode = str(args.get("mode", "graceful")).lower()  # graceful only; never force-kill

    if mode != "graceful":
        raise SecurityError("CLOSE_MODE_NOT_ALLOWED", "Only graceful window-close is supported.", 400)

    def _close() -> Dict[str, Any]:
        matches, _win_data = _windows_for_app(app_name, config)
        if not matches:
            raise SecurityError("APP_WINDOW_NOT_FOUND", f"No open window matched application '{app_name}'.", 404)
        user32 = ctypes_win32()
        closed = 0
        for win in matches:
            user32.PostMessageW(int(win["hwnd"]), 0x0010, 0, 0)  # WM_CLOSE
            closed += 1

        deadline = time.monotonic() + 4.0
        remaining = len(matches)
        while time.monotonic() < deadline:
            after = _enumerate_windows_enriched_sync(60)
            hwnds = {int(w["hwnd"]) for w in after.get("openWindows", [])}
            remaining = sum(1 for w in matches if int(w["hwnd"]) in hwnds)
            if remaining == 0:
                break
            time.sleep(0.4)

        return {
            "closed": closed,
            "verified": remaining == 0,
            "remainingWindows": remaining,
            "appName": app_name,
        }

    return await asyncio.to_thread(_close)
