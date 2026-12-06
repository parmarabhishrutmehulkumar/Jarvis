from __future__ import annotations

import asyncio
import ctypes
import sys
from typing import Any, Dict, List, Optional

from ..security import SecurityError

try:
    import psutil  # type: ignore
except ImportError:  # pragma: no cover
    psutil = None  # type: ignore


def _get_window_title_ctypes(user32: Any, hwnd: int) -> str:
    length = user32.GetWindowTextLengthW(hwnd)
    if length <= 0:
        return ""
    buff = ctypes.create_unicode_buffer(length + 1)
    user32.GetWindowTextW(hwnd, buff, length + 1)
    return buff.value.strip()


def _get_process_info(pid: int, include_path: bool = False) -> Dict[str, Any]:
    if psutil is None or pid <= 0:
        return {"pid": pid, "processName": None}
    try:
        proc = psutil.Process(pid)
        data: Dict[str, Any] = {
            "pid": pid,
            "processName": proc.name(),
        }
        if include_path:
            data["executablePath"] = proc.exe()
        return data
    except psutil.Error:
        return {"pid": pid, "processName": None}


async def handle_active_window(args: Dict[str, Any]) -> Dict[str, Any]:
    if sys.platform != "win32":
        raise SecurityError(
            "WINDOWS_REQUIRED",
            f"Active Windows UI inspection is unavailable on non-Windows host ({sys.platform}).",
            501,
        )

    include_path = bool(args.get("includeProcessPath", False))

    def _inspect() -> Dict[str, Any]:
        user32 = ctypes.windll.user32
        hwnd = user32.GetForegroundWindow()
        if not hwnd:
            return {
                "verified": True,
                "active": False,
                "windowTitle": None,
                "pid": None,
                "processName": None,
            }
        title = _get_window_title_ctypes(user32, hwnd)
        pid_c = ctypes.c_ulong(0)
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid_c))
        proc_info = _get_process_info(int(pid_c.value), include_path=include_path)
        return {
            "verified": True,
            "active": True,
            "hwnd": int(hwnd),
            "windowTitle": title,
            **proc_info,
        }

    return await asyncio.to_thread(_inspect)


async def handle_list_windows(args: Dict[str, Any]) -> Dict[str, Any]:
    if sys.platform != "win32":
        raise SecurityError(
            "WINDOWS_REQUIRED",
            f"Window enumeration is unavailable on non-Windows host ({sys.platform}).",
            501,
        )

    query = (args.get("query") or "").strip().lower()
    limit = int(args.get("limit", 30))

    def _enumerate() -> Dict[str, Any]:
        user32 = ctypes.windll.user32
        foreground_hwnd = user32.GetForegroundWindow()
        windows: List[Dict[str, Any]] = []

        enum_proc_type = ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)

        def _callback(hwnd: int, _lparam: int) -> bool:
            if not user32.IsWindowVisible(hwnd):
                return True
            title = _get_window_title_ctypes(user32, hwnd)
            if not title:
                return True
            pid_c = ctypes.c_ulong(0)
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid_c))
            proc_info = _get_process_info(int(pid_c.value), include_path=False)
            pname = (proc_info.get("processName") or "").lower()
            if query and query not in title.lower() and query not in pname:
                return True
            windows.append(
                {
                    "hwnd": int(hwnd),
                    "title": title,
                    "isForeground": int(hwnd) == int(foreground_hwnd),
                    **proc_info,
                }
            )
            return True

        cb = enum_proc_type(_callback)
        user32.EnumWindows(cb, 0)
        return {
            "verified": True,
            "totalWindows": len(windows),
            "windows": windows[:limit],
        }

    return await asyncio.to_thread(_enumerate)
