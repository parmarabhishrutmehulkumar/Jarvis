import ctypes
import secrets
import time
from ctypes import wintypes

from ..security import SecurityError, require_active_execution
from .desktop_input import cancellable_delay, desktop_to_thread
from .environment import _enumerate_windows_enriched_sync
from .gui_automation import (_confirm_foreground, _ensure_gui_allowed, _prepare_target, _uia_session,
                             _validate_control, auto)

_observations = {}
_TTL = 20


async def handle_pointer(args, security, audit_db, context):
    policy = _ensure_gui_allowed(security, audit_db)

    def run():
        import win32api
        import win32gui

        now = time.monotonic()
        for token, entry in list(_observations.items()):
            if now - entry[0] > _TTL:
                del _observations[token]
        cursor = win32api.GetCursorPos()
        window = _enumerate_windows_enriched_sync(1)["activeWindow"]
        if not window or args.get("hwnd") not in (None, window["hwnd"]):
            raise SecurityError("FOREGROUND_CHANGED", "Observe the intended foreground window before using the pointer.", 409)
        security.check_app_allowed(window["processName"], window["title"], policy=policy)
        user32, hwnd = _prepare_target(window, require_foreground=False)
        bounds = win32gui.GetWindowRect(hwnd)
        action = args["action"]
        if action == "observe":
            if len(_observations) >= 128:
                del _observations[next(iter(_observations))]
            token = secrets.token_urlsafe(24)
            _observations[token] = now, context, hwnd, window["pid"], bounds, cursor
            return {"verified": True, "observation": token, "observedAt": int(time.time() * 1000),
                    "expiresInMs": _TTL * 1000, "targetWindow": window, "cursor": cursor,
                    "monitors": [tuple(m[2]) for m in sorted(win32api.EnumDisplayMonitors(), key=lambda item: tuple(item[2]))]}

        entry = _observations.get(args.get("observation"))
        if not entry or entry[1:5] != (context, hwnd, window["pid"], bounds) or args.get("hwnd") != hwnd:
            raise SecurityError("STALE_DESKTOP_OBSERVATION", "The pointer observation expired or the window changed. Observe again.", 409)
        if cursor != entry[5]:
            raise SecurityError("USER_INPUT_CHANGED", "The cursor moved after observation. Observe again.", 409)
        del _observations[args["observation"]]
        space = args["space"]
        origin = {"screen": (0, 0), "window": bounds[:2], "relative": cursor}[space]

        def point(x, y):
            if x is None or y is None:
                raise SecurityError("POINTER_COORDINATES_REQUIRED", "Supply both coordinates.", 400)
            return origin[0] + x, origin[1] + y

        def validate(position):
            require_active_execution()
            _confirm_foreground(window, user32)
            if win32gui.GetWindowRect(hwnd) != bounds or win32gui.GetAncestor(win32gui.WindowFromPoint(position), 2) != hwnd:
                raise SecurityError("POINTER_TARGET_OCCLUDED", "The requested point is outside the target window or is obscured.", 409)
            control = auto.ControlFromPoint(*position)
            _validate_control(control, window, security, hwnd)
            return control

        def move(position, expected_cursor):
            intended = validate(position)
            if win32api.GetCursorPos() != expected_cursor:
                raise SecurityError("USER_INPUT_CHANGED", "The desktop pointer moved during execution.", 409)
            if any(user32.GetAsyncKeyState(button) & 0x8000 for button in (1, 2, 4, 5, 6, 0x10, 0x11, 0x12, 0x5B, 0x5C)):
                raise SecurityError("INPUT_HELD", "Release the mouse buttons and modifier keys before using pointer automation.", 409)
            win32api.SetCursorPos(position)
            validate_current(position, intended)
            return intended

        def validate_current(position, intended):
            if win32api.GetCursorPos() != position or not auto.ControlsAreSame(intended, validate(position)):
                raise SecurityError("POINTER_TARGET_CHANGED", "The pointer or control changed before execution.", 409)

        send = user32.SendInput
        send.argtypes = (wintypes.UINT, ctypes.POINTER(auto.INPUT), ctypes.c_int)
        send.restype = wintypes.UINT

        def inject(flags, data=0):
            batch = (auto.INPUT * 1)(auto.MouseInput(0, 0, dwFlags=flags, mouseData=data & 0xffffffff))
            if send(1, batch, ctypes.sizeof(auto.INPUT)) != 1:
                raise SecurityError("WINDOWS_INPUT_REJECTED", "Windows rejected the pointer event.", 409)

        start = point(args.get("x"), args.get("y"))
        with _uia_session(user32, hwnd, "pointer"):
            end = point(args.get("endX"), args.get("endY")) if action == "drag" else None
            destination = validate(end) if end is not None else None
            intended = move(start, cursor)
            if action in ("move", "hover"):
                if action == "hover":
                    cancellable_delay(0.4)
                    require_active_execution()
                    _confirm_foreground(window, user32)
                return {"verified": win32api.GetCursorPos() == start, "cursor": win32api.GetCursorPos(),
                        "targetWindow": window, "action": action}
            if action in ("scroll", "horizontal_scroll"):
                validate_current(start, intended)
                inject(0x800 if action == "scroll" else 0x1000, args["steps"] * 120)
            else:
                down, up = (8, 16) if action == "right_click" else (2, 4)
                for _ in range(2 if action == "double_click" else 1):
                    validate_current(start, intended)
                    inject(down)
                    try:
                        if end is not None:
                            previous = start
                            for step in range(1, 11):
                                position = tuple(round(a + (b - a) * step / 10) for a, b in zip(start, end))
                                validate(position)
                                if win32api.GetCursorPos() != previous:
                                    raise SecurityError("USER_INPUT_CHANGED", "The pointer moved during the drag.", 409)
                                win32api.SetCursorPos(position)
                                previous = position
                                cancellable_delay(0.02)
                            validate_current(end, destination)
                    finally:
                        inject(up)
            return {"verified": False, "outcome": "dispatched", "action": action,
                    "cursor": win32api.GetCursorPos(), "targetWindow": window,
                    "limitation": "Inspect the resulting interface to verify the effect of the dispatched input."}

    return await desktop_to_thread(run)
