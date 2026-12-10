from __future__ import annotations

from .desktop_input import desktop_to_thread

import asyncio
import ctypes
import difflib
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

from ..audit_db import AuditDatabase
from ..config import CompanionConfig
from ..security import SecurityError, SecurityKernel, require_active_execution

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

# Windows ships these desktop launch shims alongside their packaged versions.
_BUILTIN_PACKAGES = {
    'calculator': 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App',
    'notepad': 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App',
}

# Entry priority when the same application surfaces from multiple sources.
_SOURCE_PRIORITY = {
    "configured_allowlist": 0,
    "windows_builtin": 1,
    "known_browser": 1,
    "known_dev": 1,
    "known_media": 1,
    "app_paths": 2,
    "windows_registry": 3,
    "start_menu_shortcut": 4,
    "packaged_app": 5,
    "execution_alias": 6,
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
    """Prefer known installations over PATH lookup."""
    if sys.platform != "win32":
        return ""
    target_lower = exe_name.lower()
    windows = Path(os.environ['SystemRoot'])
    for folder in (windows / 'System32', windows):
        if (folder / exe_name).is_file():
            return str(folder / exe_name)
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
    return (cleaned in BLOCKED_BINARIES or base in BLOCKED_BINARIES or stem in BLOCKED_BINARIES
            or bool(re.fullmatch(r'(?:unins(?:tall)?\d*|pythonw?[\d.]*|bash|wsl|msiexec|node|ruby|perl|javaw?)', stem)))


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
                "-Command",
                "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); Get-StartApps | ConvertTo-Json -Compress",
            ],
            capture_output=True,
            encoding="utf-8",
            timeout=4,
            shell=False,
            creationflags=subprocess.CREATE_NO_WINDOW,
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
            if entry.suffix.lower() != ".exe" or _is_blocked_binary(entry.name):
                continue
            try:
                if getattr(entry.lstat(), 'st_reparse_tag', 0) != 0x8000001B:
                    continue
            except OSError:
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
    window_pids = {window.get('pid') for window in _enumerate_windows_enriched_sync(200).get('openWindows', [])}
    for proc in psutil.process_iter(["pid", "name", "exe"]):
        try:
            name = (proc.info.get("name") or "").strip()
            exe = (proc.info.get("exe") or "").strip()
            if proc.info['pid'] not in window_pids or not name or not exe or _is_blocked_binary(name) or _is_blocked_binary(exe):
                continue
            lowered = _normalize_name(Path(name).stem)
            if lowered not in out:
                out[lowered] = {"name": Path(name).stem, "path": exe, "source": "running_process", "pid": str(proc.info["pid"])}
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            continue
    return list(out.values())


def discover_installed_apps_sync(config: CompanionConfig) -> List[Dict[str, str]]:
    """Merged, deduplicated application inventory across every Windows source.

    Prefer the strongest install source per name. Keep distinct entries from
    equally strong sources so a name collision can be reported.
    """
    global _app_discovery_cache
    now = time.monotonic()
    scope = tuple(sorted(config.extra_approved_app_paths.items()))
    if (_app_discovery_cache is not None and _app_discovery_cache['scope'] == scope
            and now - _app_discovery_cache["at"] < APP_DISCOVERY_CACHE_TTL):
        return _app_discovery_cache["apps"]

    ranked: Dict[str, List[Dict[str, str]]] = {}

    def _offer(entry: Dict[str, str]) -> None:
        key = _normalize_name(entry.get("name") or "")
        if not key:
            return
        if not (entry.get("path") or entry.get("aumid")):
            return  # unusable for launching or switching
        if _is_blocked_binary(entry.get("path") or ""):
            return
        current = ranked.get(key, [])
        priority = _SOURCE_PRIORITY.get(entry.get("source", ""), 99)
        if not current or priority < _SOURCE_PRIORITY.get(current[0].get("source", ""), 99):
            ranked[key] = [entry]
        elif priority == _SOURCE_PRIORITY.get(current[0].get("source", ""), 99) and all(
            other['path'].casefold() != entry['path'].casefold() for other in current
        ):
            current.append(entry)

    packaged_apps = _scan_packaged_apps()
    for key, spec in BUILTIN_SAFE_APPS.items():
        package = next((entry for entry in packaged_apps if entry['aumid'].casefold()
                        == _BUILTIN_PACKAGES.get(key, '').casefold()), None)
        if package:
            _offer({**package, 'name': spec['name']})
            continue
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
    for entry in packaged_apps:
        _offer(entry)
    for entry in _scan_running_apps():
        _offer(entry)

    apps = sorted((entry for group in ranked.values() for entry in group), key=lambda item: _normalize_name(item["name"]))
    _app_discovery_cache = {"at": now, "apps": apps, 'scope': scope}
    return apps


async def handle_discover_apps(args: Dict[str, Any], config: CompanionConfig) -> Dict[str, Any]:
    query = (args.get("query") or "").strip()
    limit = int(args.get("limit", 40))

    if args.get('refreshCache'):
        invalidate_app_discovery_cache()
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
        return {"candidates": []}
    distinct_matches = [(score, entry) for score, entry in scored if entry['path'].casefold() != top_entry['path'].casefold()]
    runner_up = distinct_matches[0][0] if distinct_matches else 0.0
    # Distinct applications with near-identical scores are ambiguous.
    if runner_up >= 0.55 and top_score - runner_up < 0.15 and (top_score < 0.95 or runner_up == top_score):
        distinct: List[Dict[str, str]] = []
        seen: set[str] = set()
        for _s, e in [(top_score, top_entry), *distinct_matches[:4]]:
            key = e["path"].casefold()
            if key not in seen:
                seen.add(key)
                distinct.append(e)
        return {"candidates": distinct[:4]}
    return {"entry": top_entry}


def _resolve_launch_target(app_name: str, config: CompanionConfig, *, exact: bool = False) -> Dict[str, str]:
    cleaned = app_name.strip()
    lower = cleaned.lower()
    if any(char in cleaned for char in '\\/:') or not cleaned:
        raise SecurityError('APP_NAME_REQUIRED', 'Provide the installed application name instead of a path or command.', 400)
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
    discovered = [item for item in discover_installed_apps_sync(config) if item['source'] != 'running_process']
    if exact:
        name = _normalize_name(cleaned)
        known_names = {name, _normalize_name(APP_NAME_ALIASES.get(name, name))}
        exact_names = [item for item in discovered if _normalize_name(item["name"]) in known_names]
        discovered = exact_names or [item for item in discovered if item.get("path", "").lower().endswith(".exe")
                                    and _normalize_name(Path(item["path"]).stem) == name.removesuffix(".exe")]
    resolution = _fuzzy_resolve(cleaned, discovered)
    if exact and len(discovered) == 1:
        resolution = {"entry": discovered[0]}
    entry = resolution.get("entry")
    if entry and (entry.get("path") or entry.get("aumid")):
        return entry  # type: ignore[return-value]

    # 3. Built-in safe aliases fallback (PATH + known install locations)
    for spec in BUILTIN_SAFE_APPS.values():
        if lower == spec["name"].lower() or lower in spec["aliases"] or _normalize_name(cleaned) in [
            _normalize_name(a) for a in spec["aliases"]
        ] + [_normalize_name(spec["name"])]:
            resolved = _resolve_known_exe(spec["exe"])
            if resolved and not resolution.get('candidates'):
                return {"name": spec["name"], "path": resolved, "source": spec["source"]}

    candidates = resolution.get("candidates") or []
    if candidates:
        listed = ", ".join(f"{c['name']} ({c['source']}: {Path(c['path']).name})" for c in candidates[:5])
        raise SecurityError(
            "APP_AMBIGUOUS",
            f"Multiple installed applications matched '{cleaned}'. Candidates: {listed}. Ask the user to be more specific.",
            409,
        )
    raise SecurityError(
        "APP_NOT_FOUND",
        f"Windows application '{cleaned}' was not found in the installed application inventory.",
        404,
    )


def _launchable_executable(target: Dict[str, str]) -> Path:
    path = Path(target['path'])
    if path.suffix.lower() == '.lnk':
        import pythoncom
        from win32com.client import Dispatch
        pythoncom.CoInitialize()
        try:
            shortcut = Dispatch('WScript.Shell').CreateShortcut(str(path))
            if shortcut.Arguments.strip():
                raise SecurityError('APP_SHORTCUT_UNSUPPORTED', 'Shortcuts with command arguments are not launched.', 403)
            path = Path(os.path.expandvars(shortcut.TargetPath))
        finally:
            pythoncom.CoUninitialize()
    if not path.is_absolute() or str(path).startswith('\\\\') or path.suffix.lower() != '.exe' or _is_blocked_binary(str(path)):
        raise SecurityError('APP_EXECUTABLE_BLOCKED', 'The application did not resolve to a supported local executable.', 403)
    local = Path(os.environ['LOCALAPPDATA'])
    aliases = local / 'Microsoft' / 'WindowsApps'
    if target['source'] == 'execution_alias' and path.parent == aliases:
        stat = path.lstat()
        if getattr(stat, 'st_reparse_tag', 0) == 0x8000001B:  # IO_REPARSE_TAG_APPEXECLINK
            return path
    resolved = path.resolve(strict=True)
    install_roots = [Path(os.environ[key]).resolve() for key in ('ProgramFiles', 'ProgramFiles(x86)') if os.environ.get(key)]
    install_roots += [local / 'Programs', local / 'Microsoft' / 'WindowsApps', local / 'BraveSoftware', local / 'Spotify']
    builtin = target['source'] == 'windows_builtin' and resolved.parent in {
        Path(os.environ['SystemRoot']), Path(os.environ['SystemRoot']) / 'System32',
    }
    if _is_blocked_binary(str(resolved)) or not resolved.is_file() or (not builtin and target['source'] != 'configured_allowlist'
            and not any(resolved.is_relative_to(root.resolve()) for root in install_roots)):
        raise SecurityError('APP_EXECUTABLE_BLOCKED', 'The executable is outside recognized installation locations. Configure it explicitly to approve a custom location.', 403)
    return resolved


def _process_aumid(pid: int) -> str:
    from ctypes import wintypes
    kernel = ctypes.windll.kernel32
    kernel.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.GetApplicationUserModelId.argtypes = (wintypes.HANDLE, ctypes.POINTER(wintypes.UINT), wintypes.LPWSTR)
    kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
    handle = kernel.OpenProcess(0x1000, False, pid)
    if not handle:
        return ''
    try:
        buffer = ctypes.create_unicode_buffer(512)
        length = wintypes.UINT(len(buffer))
        return buffer.value if kernel.GetApplicationUserModelId(handle, ctypes.byref(length), buffer) == 0 else ''
    finally:
        kernel.CloseHandle(handle)


async def handle_launch_app(args: Dict[str, Any], config: CompanionConfig, security: Optional[SecurityKernel] = None,
                            policy: Optional[Dict[str, object]] = None) -> Dict[str, Any]:
    if sys.platform != "win32":
        raise SecurityError(
            "WINDOWS_REQUIRED",
            f"Cannot launch Windows desktop app on non-Windows host ({sys.platform}).",
            501,
        )

    def _attempt() -> Dict[str, Any]:
        if args.get("refreshCache"):
            invalidate_app_discovery_cache()
        exact = bool(args.get("exact"))
        try:
            target = _resolve_launch_target(args["appName"], config, exact=exact)
        except SecurityError as error:
            if error.code != "APP_NOT_FOUND" or args.get("refreshCache"):
                raise
            invalidate_app_discovery_cache()
            target = _resolve_launch_target(args["appName"], config, exact=exact)
        target_path = target.get("path", "")
        if security:
            security.check_app_allowed(target['name'], target_path, policy=policy)
        aumid = target.get("aumid") or (target_path if "!" in target_path and not target_path.lower().endswith((".exe", ".lnk")) else None)
        if _is_blocked_binary(target_path):
            raise SecurityError("SHELL_BINARY_BLOCKED", "Blocked binary target.", 403)

        user32 = ctypes_win32()
        requested_mode = args.get("mode", "foreground")
        initial_foreground = user32.GetForegroundWindow()
        executable = None
        if aumid:
            if not re.fullmatch(r'[A-Za-z0-9._-]+![A-Za-z0-9._-]+', aumid):
                raise SecurityError("INVALID_AUMID", "Packaged application identifier failed validation.", 400)
        else:
            try:
                executable = _launchable_executable(target)
            except OSError as exc:
                raise SecurityError('APP_EXECUTABLE_MISSING', 'The resolved executable is no longer available.', 404) from exc
            if security:
                security.check_app_allowed(executable.name, target['name'], policy=policy)
        windows = _windows_for_identity(aumid, executable)
        if len(windows) > 1 and requested_mode == "foreground" and not any(w["isForeground"] for w in windows):
            raise SecurityError("WINDOW_AMBIGUOUS", "Multiple windows belong to this application. Select a window handle.", 409)
        dispatched = not windows
        focus_changed = False
        if dispatched:
            require_active_execution()
            show_mode = 4 if requested_mode == "background" else 1  # SW_SHOWNOACTIVATE / SW_SHOWNORMAL
            if aumid:
                os.startfile(f"shell:AppsFolder\\{aumid}", show_cmd=show_mode)  # noqa: S606
            else:
                startup = subprocess.STARTUPINFO()
                startup.dwFlags = subprocess.STARTF_USESHOWWINDOW
                startup.wShowWindow = show_mode
                subprocess.Popen([str(executable)], shell=False, stdout=subprocess.DEVNULL,
                                 stderr=subprocess.DEVNULL, startupinfo=startup)
            deadline = time.monotonic() + 5
            visible_since = None
            last_handles = set()
            while time.monotonic() < deadline:
                require_active_execution()
                focus_changed |= user32.GetForegroundWindow() != initial_foreground
                windows = _windows_for_identity(aumid, executable)
                handles = {window["hwnd"] for window in windows}
                if handles != last_handles:
                    visible_since = time.monotonic() if handles else None
                    last_handles = handles
                if visible_since is not None and time.monotonic() - visible_since >= 0.65:
                    break
                time.sleep(0.15)

        window = next((item for item in windows if item["isForeground"]), windows[0] if len(windows) == 1 else None)
        observed_foreground = user32.GetForegroundWindow()
        if requested_mode == "foreground" and window is not None:
            hwnd = _validate_app_window(window, user32, security, policy)
            if observed_foreground == initial_foreground and observed_foreground != hwnd and not focus_changed:
                _set_foreground(hwnd)
            observed_foreground = user32.GetForegroundWindow()
        preserved = not focus_changed and observed_foreground == initial_foreground
        foreground = any(item["hwnd"] == observed_foreground for item in windows)
        verified = bool(windows and (foreground if requested_mode == "foreground" else preserved))

        return {
            "launched": dispatched,
            "verified": verified,
            "mode": requested_mode,
            "windowObserved": bool(windows),
            "foreground": foreground,
            "focusPreserved": preserved,
            "outcome": "verified" if verified else "dispatched" if dispatched else "unverified",
            "limitation": None if verified else (
                "No application window was observed within the launch deadline." if not windows else
                "Foreground focus changed during the background launch." if requested_mode == "background" else
                "The application window did not gain foreground focus."),
            "appName": target.get("name"),
            "executablePath": target_path,
            "launchMethod": "aumid" if aumid else ("shortcut" if target_path.lower().endswith(".lnk") else "executable"),
            "source": target.get("source"),
            "pid": window["pid"] if window else None,
            "processName": window["processName"] if window else None,
            "window": window,
        }

    return await desktop_to_thread(_attempt)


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
from .windows_ui import _log_gui_failure, ctypes_win32  # noqa: E402

BROWSER_PROCESS_NAMES = {"chrome.exe", "msedge.exe", "brave.exe", "firefox.exe", "opera.exe", "vivaldi.exe"}


def _windows_for_app(app_name: str, config: CompanionConfig) -> List[Dict[str, Any]]:
    # Resolve the application identity before looking at windows. A page title
    # in Chrome must never be treated as the name of a Windows application.
    if not app_name or any(char in app_name for char in '\\/:') or _is_blocked_binary(app_name):
        raise SecurityError('APP_NAME_REQUIRED', 'Provide an allowed application name.', 400)
    resolution = _fuzzy_resolve(app_name, discover_installed_apps_sync(config))
    if resolution.get('candidates'):
        names = ', '.join(item['name'] for item in resolution['candidates'])
        raise SecurityError('APP_AMBIGUOUS', f'Choose an application: {names}.', 409)
    target = resolution.get('entry')
    if not target:
        return []
    aumid = target.get('aumid')
    executable = Path(target['path'])
    if not aumid and executable.suffix.lower() == '.lnk':
        executable = _launchable_executable(target)
    return _windows_for_identity(aumid, executable)


def _windows_for_identity(aumid: Optional[str], executable: Optional[Path]) -> List[Dict[str, Any]]:
    windows = _enumerate_windows_enriched_sync(200).get('openWindows', [])
    def matches(window: Dict[str, Any]) -> bool:
        pid = window.get('pid')
        if not pid:
            return False
        if aumid:
            if _process_aumid(int(pid)).casefold() == aumid.casefold():
                return True
            if (window.get('processName') or '').casefold() == 'applicationframehost.exe' and _hosts_packaged_app(window['hwnd'], aumid):
                window['hostedAppId'] = aumid
                return True
            return False
        if not psutil:
            return False
        try:
            return executable is not None and Path(psutil.Process(pid).exe()) == executable
        except (OSError, psutil.Error):
            return False

    return [window for window in windows if matches(window)]


def _hosts_packaged_app(hwnd: int, aumid: str) -> bool:
    import pywintypes
    import win32gui
    import win32process

    owners: set[int] = set()
    try:
        def collect(child, _):
            owners.add(win32process.GetWindowThreadProcessId(child)[1])
            return True

        win32gui.EnumChildWindows(hwnd, collect, None)
    except pywintypes.error:
        return False
    return any(_process_aumid(pid).casefold() == aumid.casefold() for pid in owners)


def _set_foreground(hwnd: int) -> bool:
    require_active_execution()
    user32 = ctypes_win32()
    if user32.IsIconic(hwnd):
        user32.ShowWindow(hwnd, 9)
    accepted = bool(user32.SetForegroundWindow(hwnd))
    focused = _wait_for_window(lambda: user32.GetForegroundWindow() == hwnd)
    if not focused and user32.IsWindow(hwnd):
        try:
            import uiautomation as auto
            from comtypes import COMError
        except ImportError:
            pass
        else:
            try:
                with auto.UIAutomationInitializerInThread():
                    window = auto.ControlFromHandle(hwnd)
                    if window and window.NativeWindowHandle == hwnd:
                        require_active_execution()
                        window.SetFocus()
                        focused = _wait_for_window(lambda: user32.GetForegroundWindow() == hwnd, 0.4)
            except COMError:
                pass
    if not focused:
        _log_gui_failure('SetForegroundWindow', user32, hwnd, accepted=accepted)
    return focused


def _wait_for_window(predicate, seconds: float = 1.0) -> bool:
    deadline = time.monotonic() + seconds
    while True:
        if predicate():
            return True
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.1)


def _validate_app_window(window: Dict[str, Any], user32: Any, security: Optional[SecurityKernel],
                         policy: Optional[Dict[str, object]]) -> int:
    from ctypes import wintypes
    hwnd = int(window['hwnd'])
    actual_pid = wintypes.DWORD()
    if not user32.IsWindow(hwnd) or not user32.GetWindowThreadProcessId(hwnd, ctypes.byref(actual_pid)) or actual_pid.value != window.get('pid'):
        _log_gui_failure('validateWindow', user32, hwnd, expectedPid=window.get('pid'))
        raise SecurityError('WINDOW_TARGET_CHANGED', 'The selected window is no longer owned by the intended application.', 409)
    if window.get('hostedAppId') and not _hosts_packaged_app(hwnd, window['hostedAppId']):
        raise SecurityError('WINDOW_TARGET_CHANGED', 'The frame no longer hosts the intended packaged application.', 409)
    if security:
        security.check_app_allowed(str(window.get('processName') or ''), str(window.get('title') or ''), policy=policy)
        if window.get('hostedAppId'):
            security.check_app_allowed(window['hostedAppId'], str(window.get('title') or ''), policy=policy)
    return hwnd


async def handle_switch_app(args: Dict[str, Any], config: CompanionConfig, security: Optional[SecurityKernel] = None,
                            policy: Optional[Dict[str, object]] = None, audit_db: AuditDatabase | None = None) -> Dict[str, Any]:
    if sys.platform != 'win32':
        raise SecurityError('WINDOWS_REQUIRED', 'Switching applications requires Windows.', 501)
    if policy is not None and not policy.get('allowGuiAutomation', True):
        raise SecurityError('GUI_AUTOMATION_DISABLED', 'GUI automation is disabled by privacy policy.', 403)
    name, action = args['appName'], args.get('action', 'focus')

    def switch() -> Dict[str, Any]:
        matches = _windows_for_app(name, config)
        if args.get('hwnd') is not None:
            matches = [window for window in matches if window['hwnd'] == args['hwnd']]
        if not matches:
            raise SecurityError('APP_WINDOW_NOT_FOUND', 'No open window belongs to the requested application.', 404)
        if len(matches) != 1:
            titles = ', '.join(str(w['title']) for w in matches[:6])
            raise SecurityError('WINDOW_AMBIGUOUS', f'Choose a specific window: {titles}.', 409)
        target = matches[0]
        user32 = ctypes_win32()
        hwnd = _validate_app_window(target, user32, security, policy)
        previous = _enumerate_windows_enriched_sync(1).get('activeWindow') if action == 'focus' else None
        state_result = {}
        if action == 'focus':
            verified = _set_foreground(hwnd)
            if not verified:
                raise SecurityError('FOREGROUND_DENIED', 'Windows did not let the companion focus that window. Bring it to the foreground and try again.', 409)
        else:
            from .window_state import change_window_state
            state_result = change_window_state(user32, target, action, audit_db)
            verified = state_result['verified']
        return {'switched': verified, 'verified': verified, 'action': action, 'appName': name,
                **state_result, 'targetWindow': target, 'previousWindow': previous, 'foregroundAfter': int(user32.GetForegroundWindow() or 0)}

    return await desktop_to_thread(switch)


async def handle_close_app(args: Dict[str, Any], config: CompanionConfig, security: Optional[SecurityKernel] = None,
                           policy: Optional[Dict[str, object]] = None) -> Dict[str, Any]:
    if sys.platform != 'win32':
        raise SecurityError('WINDOWS_REQUIRED', 'Closing applications requires Windows.', 501)

    if policy is not None and not policy.get('allowGuiAutomation', True):
        raise SecurityError('GUI_AUTOMATION_DISABLED', 'GUI automation is disabled by privacy policy.', 403)

    def close() -> Dict[str, Any]:
        require_active_execution()
        matches = _windows_for_app(args['appName'], config)
        if args.get('hwnd') is not None:
            matches = [window for window in matches if window['hwnd'] == args['hwnd']]
        if not matches:
            raise SecurityError('APP_WINDOW_NOT_FOUND', 'No open window belongs to the requested application.', 404)
        if len(matches) != 1:
            raise SecurityError('WINDOW_AMBIGUOUS', 'Provide the handle of the specific window to close.', 409)
        user32 = ctypes_win32()
        hwnd = _validate_app_window(matches[0], user32, security, policy)
        if not user32.PostMessageW(hwnd, 0x10, 0, 0):
            raise SecurityError('APP_CLOSE_FAILED', 'Windows did not accept the graceful close request.', 409)
        verified = _wait_for_window(lambda: not user32.IsWindow(hwnd), seconds=4.0)
        return {'closed': int(verified), 'verified': verified, 'remainingWindows': int(not verified),
                'appName': args['appName'], 'targetWindow': matches[0]}

    return await desktop_to_thread(close)
