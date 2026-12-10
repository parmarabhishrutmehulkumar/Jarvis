from __future__ import annotations

import asyncio
import ctypes
import logging
import os
import sys
from ctypes import wintypes
from functools import lru_cache
from typing import Any, Dict, List, Optional

from ..security import SecurityError

try:
    import psutil  # type: ignore
except ImportError:  # pragma: no cover
    psutil = None  # type: ignore


_ENUM_CALLBACK = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM) if sys.platform == 'win32' else None


@lru_cache(maxsize=1)
def ctypes_win32():
    user32 = ctypes.WinDLL('user32', use_last_error=True)
    signatures = {
        'GetForegroundWindow': ((), wintypes.HWND),
        'GetWindowThreadProcessId': ((wintypes.HWND, ctypes.POINTER(wintypes.DWORD)), wintypes.DWORD),
        'GetWindowTextLengthW': ((wintypes.HWND,), ctypes.c_int),
        'GetWindowTextW': ((wintypes.HWND, wintypes.LPWSTR, ctypes.c_int), ctypes.c_int),
        'GetWindowRect': ((wintypes.HWND, ctypes.POINTER(wintypes.RECT)), wintypes.BOOL),
        'EnumWindows': ((_ENUM_CALLBACK, wintypes.LPARAM), wintypes.BOOL),
        'IsWindow': ((wintypes.HWND,), wintypes.BOOL),
        'IsWindowVisible': ((wintypes.HWND,), wintypes.BOOL),
        'GetWindow': ((wintypes.HWND, wintypes.UINT), wintypes.HWND),
        'IsWindowEnabled': ((wintypes.HWND,), wintypes.BOOL),
        'IsIconic': ((wintypes.HWND,), wintypes.BOOL),
        'IsZoomed': ((wintypes.HWND,), wintypes.BOOL),
        'SetForegroundWindow': ((wintypes.HWND,), wintypes.BOOL),
        'ShowWindow': ((wintypes.HWND, ctypes.c_int), wintypes.BOOL),
        'PostMessageW': ((wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM), wintypes.BOOL),
        'GetAsyncKeyState': ((ctypes.c_int,), wintypes.SHORT),
    }
    for name, (argtypes, restype) in signatures.items():
        function = getattr(user32, name)
        function.argtypes, function.restype = argtypes, restype
    return user32


def _window_owner(user32: Any, hwnd: int) -> tuple[int, int]:
    if not hwnd:
        return 0, 0
    pid = wintypes.DWORD()
    thread_id = user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    return int(thread_id or 0), pid.value


def _process_token(pid: int) -> Dict[str, Any]:
    import pywintypes
    import win32api
    import win32security as security

    if not pid:
        return {}
    try:
        process = win32api.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        try:
            token = security.OpenProcessToken(process, 8)  # TOKEN_QUERY
            try:
                sid = security.ConvertSidToStringSid(security.GetTokenInformation(token, security.TokenIntegrityLevel)[0])
                return {'integrityRid': int(sid.rsplit('-', 1)[1]),
                        'elevated': bool(security.GetTokenInformation(token, security.TokenElevation)),
                        'elevationType': security.GetTokenInformation(token, security.TokenElevationType),
                        'uiAccess': bool(security.GetTokenInformation(token, security.TokenUIAccess)),
                        'sessionId': security.GetTokenInformation(token, security.TokenSessionId)}
            finally:
                token.Close()
        finally:
            process.Close()
    except pywintypes.error as exc:
        return {'tokenQueryError': exc.winerror}


def _log_gui_failure(operation: str, user32: Any, hwnd: int, **details: Any) -> None:
    foreground = user32.GetForegroundWindow() or 0
    target_thread, target_pid = _window_owner(user32, hwnd)
    foreground_thread, foreground_pid = _window_owner(user32, foreground)
    logging.getLogger('uvicorn.error').warning(
        'Windows GUI failure operation=%s sender=%s target=%s foreground=%s details=%s', operation,
        {'pid': os.getpid(), **_process_token(os.getpid())},
        {'hwnd': hwnd, 'threadId': target_thread, 'pid': target_pid, **_process_token(target_pid)},
        {'hwnd': foreground, 'threadId': foreground_thread, 'pid': foreground_pid, **_process_token(foreground_pid)}, details,
    )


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
        user32 = ctypes_win32()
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
        user32 = ctypes_win32()
        foreground_hwnd = user32.GetForegroundWindow()
        windows: List[Dict[str, Any]] = []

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
                    "isForeground": hwnd == foreground_hwnd,
                    **proc_info,
                }
            )
            return True

        cb = _ENUM_CALLBACK(_callback)
        user32.EnumWindows(cb, 0)
        return {
            "verified": True,
            "totalWindows": len(windows),
            "windows": windows[:limit],
        }

    return await asyncio.to_thread(_enumerate)
