import os
import time

from ..security import require_active_execution
from .apps import _set_foreground, ctypes_win32


def open_shell_target(target, mode, observe_window=None):
    user32 = ctypes_win32()
    before = user32.GetForegroundWindow()
    require_active_execution()
    os.startfile(str(target), "open", show_cmd=4 if mode == "background" else 1)
    deadline = time.monotonic() + (3 if observe_window else 0.65)
    focus_changed = False
    hwnd = None
    while time.monotonic() < deadline:
        require_active_execution()
        focus_changed |= user32.GetForegroundWindow() != before
        hwnd = observe_window() if observe_window else None
        if hwnd:
            break
        time.sleep(0.1)
    if hwnd and mode == "foreground" and not focus_changed and user32.GetForegroundWindow() == before != hwnd:
        _set_foreground(hwnd)
    foreground = bool(hwnd and user32.GetForegroundWindow() == hwnd)
    preserved = not focus_changed and user32.GetForegroundWindow() == before
    verified = bool(hwnd and (foreground if mode == "foreground" else preserved))
    if verified:
        limitation = None
    elif mode == "background" and not preserved:
        limitation = "Foreground focus changed after the Windows Shell handoff."
    elif hwnd:
        limitation = "The folder was opened. Its Explorer window did not gain foreground focus."
    else:
        limitation = "Windows accepted the open request. The receiving application outcome could not be verified."
    return {"dispatched": True, "mode": mode, "verified": verified, "outcome": "verified" if verified else "dispatched",
            "hwnd": hwnd, "foreground": foreground, "focusPreserved": preserved, "limitation": limitation}
