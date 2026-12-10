from ctypes import wintypes
from typing import Any

from ..security import SecurityError, require_active_execution
from .apps import _validate_app_window, _wait_for_window


def arrange_window(target: dict, user32: Any, args: dict) -> dict:
    import win32api
    import win32gui

    hwnd = _validate_app_window(target, user32, None, None)
    action = args["action"]
    if user32.IsIconic(hwnd) or user32.IsZoomed(hwnd):
        raise SecurityError("WINDOW_RESTORE_REQUIRED", "Restore the intended window before changing its bounds.", 409)
    left, top, right, bottom = win32gui.GetWindowRect(hwnd)
    width, height = right - left, bottom - top
    monitors = sorted(win32api.EnumDisplayMonitors(), key=lambda item: tuple(item[2]))
    monitor = win32api.MonitorFromWindow(hwnd, 2)
    area = win32api.GetMonitorInfo(monitor)["Work"]
    if action == "move":
        if args.get("x") is None or args.get("y") is None:
            raise SecurityError("WINDOW_GEOMETRY_REQUIRED", "Supply screen x and y coordinates.", 400)
        left, top = args["x"], args["y"]
        monitor = win32api.MonitorFromPoint((left, top), 2)
        area = win32api.GetMonitorInfo(monitor)["Work"]
    elif action == "resize":
        if args.get("width") is None or args.get("height") is None:
            raise SecurityError("WINDOW_GEOMETRY_REQUIRED", "Supply width and height.", 400)
        width, height = args["width"], args["height"]
    elif action == "snap":
        if not args.get("edge"):
            raise SecurityError("WINDOW_GEOMETRY_REQUIRED", "Choose the left or right edge.", 400)
        left, top, right, bottom = area
        width, height = (right - left) // 2, bottom - top
        if args["edge"] == "right":
            left = right - width
    else:
        index = int(args.get("monitor") or 0)
        if not 1 <= index <= len(monitors):
            raise SecurityError("DISPLAY_NOT_FOUND", "Choose an available monitor number from the desktop observation.", 404)
        area = win32api.GetMonitorInfo(monitors[index - 1][0])["Work"]
        left, top = area[:2]

    x0, y0, x1, y1 = area
    width, height = min(width, x1 - x0), min(height, y1 - y0)
    left, top = max(x0, min(left, x1 - width)), max(y0, min(top, y1 - height))
    expected = left, top, left + width, top + height
    _validate_app_window(target, user32, None, None)
    require_active_execution()
    user32.SetWindowPos.argtypes = (wintypes.HWND, wintypes.HWND, wintypes.INT, wintypes.INT,
                                   wintypes.INT, wintypes.INT, wintypes.UINT)
    user32.SetWindowPos.restype = wintypes.BOOL
    if not user32.SetWindowPos(hwnd, None, left, top, width, height, 0x0004 | 0x0010 | 0x4000):
        raise SecurityError("WINDOW_GEOMETRY_FAILED", "Windows declined the requested bounds.", 409)
    verified = _wait_for_window(lambda: user32.IsWindow(hwnd) and win32gui.GetWindowRect(hwnd) == expected)
    observed = win32gui.GetWindowRect(hwnd) if user32.IsWindow(hwnd) else None
    return {"verified": verified, "action": action, "targetWindow": target, "expectedBounds": expected,
            "finalBounds": observed}
