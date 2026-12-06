from __future__ import annotations

import asyncio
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
    "vscode": {"name": "Visual Studio Code", "aliases": ["vscode", "vs code", "visual studio code", "code", "code.exe"], "exe": "Code.exe", "source": "known_dev"},
    "vlc": {"name": "VLC media player", "aliases": ["vlc", "vlc media player", "vlc.exe"], "exe": "vlc.exe", "source": "known_media"},
    "spotify": {"name": "Spotify", "aliases": ["spotify", "spotify.exe"], "exe": "Spotify.exe", "source": "known_media"},
}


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


def discover_installed_apps_sync(config: CompanionConfig) -> List[Dict[str, str]]:
    discovered: Dict[str, Dict[str, str]] = {}

    for key, spec in BUILTIN_SAFE_APPS.items():
        resolved = shutil.which(spec["exe"]) if sys.platform == "win32" else ""
        if resolved or sys.platform == "win32":
            discovered[spec["name"].lower()] = {
                "name": spec["name"],
                "path": resolved or spec["exe"],
                "source": spec["source"],
            }

    for alias, custom_path in config.extra_approved_app_paths.items():
        if not _is_blocked_binary(alias) and not _is_blocked_binary(custom_path):
            discovered[alias.lower()] = {
                "name": alias,
                "path": custom_path,
                "source": "configured_allowlist",
            }

    for entry in _scan_registry_apps():
        if entry["path"] and not _is_blocked_binary(entry["path"]):
            discovered.setdefault(entry["name"].lower(), entry)

    for entry in _scan_start_menu_shortcuts():
        if not _is_blocked_binary(entry["name"]):
            discovered.setdefault(entry["name"].lower(), entry)

    return sorted(discovered.values(), key=lambda item: item["name"].lower())


async def handle_discover_apps(args: Dict[str, Any], config: CompanionConfig) -> Dict[str, Any]:
    query = (args.get("query") or "").strip().lower()
    limit = int(args.get("limit", 40))

    apps = await asyncio.to_thread(discover_installed_apps_sync, config)
    if query:
        apps = [
            app
            for app in apps
            if query in app["name"].lower() or query in app["path"].lower()
        ]

    total = len(apps)
    sliced = apps[:limit]
    return {
        "verified": True,
        "platform": sys.platform,
        "totalMatched": total,
        "apps": sliced,
    }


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

    # 2. Built-in safe aliases
    for spec in BUILTIN_SAFE_APPS.values():
        if lower == spec["name"].lower() or lower in spec["aliases"]:
            exe = spec["exe"]
            resolved = shutil.which(exe) if sys.platform == "win32" else None
            # Common Windows install fallback paths for Edge/Chrome/VSCode
            if not resolved and sys.platform == "win32":
                candidates = [
                    Path(os.environ.get("PROGRAMFILES", r"C:\Program Files")) / "Google" / "Chrome" / "Application" / "chrome.exe",
                    Path(os.environ.get("PROGRAMFILES(X86)", r"C:\Program Files (x86)")) / "Microsoft" / "Edge" / "Application" / "msedge.exe",
                    Path(os.environ.get("LOCALAPPDATA", "")) / "Programs" / "Microsoft VS Code" / "Code.exe",
                ]
                for cand in candidates:
                    if cand.name.lower() == exe.lower() and cand.is_file():
                        resolved = str(cand)
                        break
            return {"name": spec["name"], "path": resolved or exe, "source": spec["source"]}

    # 3. Discovered installed apps (registry + Start Menu)
    discovered = discover_installed_apps_sync(config)
    exact = [a for a in discovered if a["name"].lower() == lower]
    if exact and exact[0].get("path"):
        return exact[0]

    prefix = [a for a in discovered if a.get("path") and lower in a["name"].lower()]
    if len(prefix) == 1:
        return prefix[0]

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

    target = await asyncio.to_thread(_resolve_launch_target, args["appName"], config)
    target_path = target["path"]
    if _is_blocked_binary(target_path):
        raise SecurityError("SHELL_BINARY_BLOCKED", "Blocked binary target.", 403)

    launched_pid: Optional[int] = None
    if target_path.lower().endswith(".lnk"):
        if not os.path.isfile(target_path):
            raise SecurityError("APP_SHORTCUT_MISSING", f"Shortcut '{target_path}' does not exist.", 404)
        os.startfile(target_path)  # noqa: S606 - validated Start Menu .lnk only
        expected_stem = Path(target["name"]).stem.lower()
    else:
        resolved_exe = shutil.which(target_path) or target_path
        if not os.path.isfile(resolved_exe):
            raise SecurityError("APP_EXECUTABLE_MISSING", f"Executable '{resolved_exe}' was not found on disk.", 404)
        proc = subprocess.Popen([resolved_exe], shell=False)
        launched_pid = proc.pid
        target_path = resolved_exe
        expected_stem = Path(resolved_exe).stem.lower()

    verified = False
    verified_process_name: Optional[str] = None
    if psutil is not None:
        deadline = time.monotonic() + 2.5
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
                if expected_stem and expected_stem in pname:
                    verified = True
                    launched_pid = launched_pid or p.info.get("pid")
                    verified_process_name = p.info.get("name")
                    break
            if verified:
                break
            await asyncio.sleep(0.25)

    return {
        "launched": True,
        "verified": verified,
        "appName": target["name"],
        "executablePath": target_path,
        "source": target["source"],
        "pid": launched_pid,
        "processName": verified_process_name,
    }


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
