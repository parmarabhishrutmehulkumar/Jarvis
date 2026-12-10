from __future__ import annotations

import asyncio
import ctypes
import os
import sys
from contextlib import contextmanager
from ctypes import wintypes
from typing import Any, Dict, List, Optional

from ..audit_db import AuditDatabase
from ..security import SecurityError, SecurityKernel, require_active_execution
from .desktop_input import desktop_to_thread
from .environment import _enumerate_windows_enriched_sync, _is_uia_password_control
from .windows_ui import _log_gui_failure, _process_token, _window_owner

try:
    import uiautomation as auto  # type: ignore
    from comtypes import COMError
except ImportError:  # pragma: no cover
    auto = None  # type: ignore
    COMError = ()  # type: ignore

ALLOWED_SAFE_SHORTCUTS = {
    'enter': (0x0D,), 'escape': (0x1B,), 'esc': (0x1B,), 'tab': (0x09,),
    'shift+tab': (0x10, 0x09),
    **{f'ctrl+{key.lower()}': (0x11, ord(key)) for key in 'FSCVAZL'},
    'pageup': (0x21,), 'pagedown': (0x22,), 'end': (0x23,), 'home': (0x24,),
    'up': (0x26,), 'down': (0x28,), 'left': (0x25,), 'right': (0x27,),
    'backspace': (0x08,), 'shift+left': (0x10, 0x25), 'shift+right': (0x10, 0x27),
}


@contextmanager
def _uia_session(user32: Any, hwnd: int, operation: str):
    try:
        with auto.UIAutomationInitializerInThread():
            yield
    except COMError as exc:
        hresult = exc.hresult & 0xFFFFFFFF
        _log_gui_failure(operation, user32, hwnd, hresult=f'0x{hresult:08X}')
        if hresult == 0x80040201:  # UIA_E_ELEMENTNOTAVAILABLE
            raise SecurityError('UI_ELEMENT_CHANGED', 'The UI Automation element is no longer available.', 409) from exc
        if hresult == 0x80070005:  # E_ACCESSDENIED
            raise SecurityError('UIA_ACCESS_DENIED', 'The target UI Automation provider returned access denied.', 403) from exc
        if hresult == 0x80040204:  # UIA_E_NOTSUPPORTED
            raise SecurityError('UIA_PATTERN_UNSUPPORTED', 'The target does not support this UI Automation operation.', 501) from exc
        raise SecurityError('UIA_PROVIDER_ERROR', f'UI Automation returned HRESULT 0x{hresult:08X}.', 409) from exc


def _uia_pattern(control: Any, pattern_id: int):
    # The convenience getters are control-type-specific and suppress COM errors.
    try:
        pattern = control.Element.GetCurrentPattern(pattern_id)
    except COMError as exc:
        if exc.hresult & 0xFFFFFFFF == 0x80040204:
            return None
        raise
    return auto.CreatePattern(pattern_id, pattern) if pattern else None


def _send_shortcut(target: Dict[str, Any], user32: Any, shortcut: str, expected_control: Any) -> int:
    keys = ALLOWED_SAFE_SHORTCUTS[shortcut]
    flags = [1 if 0x21 <= key <= 0x28 else 0 for key in keys]
    down = [auto.KeyboardInput(key, 0, flag) for key, flag in zip(keys, flags)]
    up = [auto.KeyboardInput(key, 0, flag | 2) for key, flag in reversed(list(zip(keys, flags)))]
    return _send_keyboard(target, user32, expected_control, down + up, up)


def _send_keyboard(target, user32, expected_control, events, release_keys=()) -> int:
    require_active_execution()
    hwnd = int(target['hwnd'])
    sender = _process_token(os.getpid())
    receiver = _process_token(_window_owner(user32, hwnd)[1])
    if ('integrityRid' in sender and 'integrityRid' in receiver and not sender['uiAccess']
            and sender['integrityRid'] < receiver['integrityRid']):
        _log_gui_failure('SendInput', user32, hwnd, reason='integrity mismatch')
        raise SecurityError('WINDOWS_INTEGRITY_MISMATCH', 'The target runs at higher integrity than the companion. Windows input was not sent.', 403)
    if any(user32.GetAsyncKeyState(key) & 0x8000 for key in (0x10, 0x11, 0x12, 0x5B, 0x5C)):
        raise SecurityError('INPUT_MODIFIER_HELD', 'Release the modifier keys before sending the shortcut.', 409)

    batch = (auto.INPUT * len(events))(*events)
    send = user32.SendInput
    send.argtypes = (wintypes.UINT, ctypes.POINTER(auto.INPUT), ctypes.c_int)
    send.restype = wintypes.UINT
    focused = auto.GetFocusedControl()
    if focused is None or not auto.ControlsAreSame(expected_control, focused):
        raise SecurityError('UI_CONTROL_CHANGED', 'The intended input control lost focus. No keyboard events were sent.', 409)
    _confirm_foreground(target, user32)
    ctypes.set_last_error(0)
    sent = send(len(batch), batch, ctypes.sizeof(auto.INPUT))
    error = ctypes.get_last_error()
    if sent != len(batch):
        # Release only keys whose down events Windows accepted without their corresponding up events.
        key_count = len(release_keys)
        pending = release_keys[key_count - min(sent, key_count) + max(0, sent - key_count):]
        if pending:
            release = (auto.INPUT * len(pending))(*pending)
            send(len(release), release, ctypes.sizeof(auto.INPUT))
        _log_gui_failure('SendInput', user32, hwnd, inserted=sent, requested=len(batch), winerror=error)
        raise SecurityError('WINDOWS_INPUT_REJECTED', f'Windows inserted {sent} of {len(batch)} keyboard events (Win32 error {error}).', 409)
    return sent


def _click_verified_point(
    target: Dict[str, Any], user32: Any, control: Any, x: int, y: int,
) -> bool:
    import win32api
    import win32gui

    hwnd = int(target["hwnd"])
    point = (x, y)
    if win32gui.GetAncestor(win32gui.WindowFromPoint(point), 2) != hwnd:
        raise SecurityError("WINDOW_TARGET_CHANGED", "The click point is covered by another window.", 409)
    before_focus = bool(control.HasKeyboardFocus)
    require_active_execution()
    win32api.SetCursorPos(point)
    _confirm_foreground(target, user32)
    actual = auto.ControlFromPoint(x, y)
    if (win32api.GetCursorPos() != point or not actual or not auto.ControlsAreSame(control, actual)
            or win32gui.GetAncestor(win32gui.WindowFromPoint(point), 2) != hwnd):
        raise SecurityError("UI_CONTROL_CHANGED", "The target under the pointer changed before the click.", 409)
    require_active_execution()
    batch = (auto.INPUT * 2)(auto.MouseInput(0, 0, dwFlags=2), auto.MouseInput(0, 0, dwFlags=4))
    send = user32.SendInput
    send.argtypes = (wintypes.UINT, ctypes.POINTER(auto.INPUT), ctypes.c_int)
    send.restype = wintypes.UINT
    sent = send(2, batch, ctypes.sizeof(auto.INPUT))
    if sent != 2:
        if sent == 1:
            release = (auto.INPUT * 1)(auto.MouseInput(0, 0, dwFlags=4))
            send(1, release, ctypes.sizeof(auto.INPUT))
        raise SecurityError("WINDOWS_INPUT_REJECTED", "Windows did not accept the complete mouse click.", 409)
    focused = auto.GetFocusedControl()
    return bool(not before_focus and focused and auto.ControlsAreSame(control, focused)
                and user32.GetForegroundWindow() == hwnd)


def _find_matching_window(target: str, open_windows: List[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    q = target.strip().lower()
    if not q:
        return None
    exact = [
        w
        for w in open_windows
        if (w.get("title") or "").lower() == q or (w.get("processName") or "").lower() == q
    ]
    if exact:
        if len(exact) == 1:
            return exact[0]
        raise SecurityError('WINDOW_AMBIGUOUS', 'Multiple windows match. Provide a unique title or window handle.', 409)
    partial = [
        w
        for w in open_windows
        if q in (w.get("title") or "").lower() or q in (w.get("processName") or "").lower()
    ]
    if len(partial) > 1:
        raise SecurityError('WINDOW_AMBIGUOUS', 'Multiple windows match. Provide a unique title or window handle.', 409)
    return partial[0] if partial else None


def _resolve_target_window(
    args: Dict[str, Any],
    win_data: Dict[str, Any],
) -> Optional[Dict[str, Any]]:
    """Resolve the intended window using the strongest identifier available.

    Priority: explicit hwnd > exact title/process match > hint match >
    foreground (only when the caller explicitly allows it).
    """
    open_windows = list(win_data.get("openWindows") or [])

    hwnd = args.get('hwnd')
    if hwnd is not None:
        open_windows = [win for win in open_windows if win['hwnd'] == hwnd]
    process_hint = str(args.get('processHint') or '').strip().casefold()
    if process_hint:
        process_hint = process_hint.removesuffix('.exe')
        open_windows = [win for win in open_windows if str(win.get('processName') or '').casefold().removesuffix('.exe') == process_hint]
    title = str(args.get('windowTitle') or '').strip().casefold()
    if title:
        exact = [win for win in open_windows if str(win.get('title') or '').casefold() == title]
        open_windows = exact or [win for win in open_windows if title in str(win.get('title') or '').casefold()]
    if (hwnd is None and not process_hint and not title) or not open_windows:
        return None
    if len(open_windows) != 1:
        raise SecurityError('WINDOW_AMBIGUOUS', 'Multiple windows match. Provide a unique title or window handle.', 409)
    return open_windows[0]


def _ensure_gui_allowed(security: SecurityKernel, audit_db: AuditDatabase) -> Dict[str, object]:
    policy = security.get_effective_policy(audit_db.get_policy_map())
    if not policy.get("allowGuiAutomation", True):
        raise SecurityError(
            "GUI_AUTOMATION_DISABLED",
            "GUI automation is currently disabled by Windows Companion privacy policy.",
            403,
        )
    return policy


async def handle_focus_window(
    args: Dict[str, Any],
    security: SecurityKernel,
    audit_db: AuditDatabase,
) -> Dict[str, Any]:
    policy = _ensure_gui_allowed(security, audit_db)
    target = str(args.get("target") or '')
    action = str(args.get("action", "focus")).lower()

    win_data = await asyncio.to_thread(_enumerate_windows_enriched_sync, 200)
    active = not target and args.get('hwnd') is None
    if active and action not in ('minimize', 'maximize', 'restore'):
        raise SecurityError('GUI_TARGET_REQUIRED', 'Provide the handle or title of the intended window.', 400)
    match = (win_data['activeWindow'] if active else
             _resolve_target_window({'hwnd': args.get('hwnd'), 'windowTitle': target}, win_data)
             if args.get('hwnd') is not None else _find_matching_window(target, win_data.get('openWindows', [])))
    if not match:
        raise SecurityError(
            "WINDOW_NOT_FOUND",
            f"No visible open window matched '{target}'.",
            404,
        )

    security.check_app_allowed(
        str(match.get("processName") or ""),
        str(match.get("title") or ""),
        policy=policy,
    )

    hwnd = int(match["hwnd"])

    def _perform_window_action() -> Dict[str, Any]:
        from .apps import ctypes_win32, _set_foreground, _validate_app_window, _wait_for_window
        user32 = ctypes_win32()
        _validate_app_window(match, user32, security, policy)
        if active:
            _confirm_foreground(match, user32)
        require_active_execution()
        WM_CLOSE = 0x0010
        state_result = {}

        if action in ('move', 'resize', 'snap', 'monitor'):
            from .window_geometry import arrange_window
            return arrange_window(match, user32, args)
        if action in ('minimize', 'maximize', 'restore'):
            from .window_state import change_window_state
            state_result = change_window_state(user32, match, action, audit_db)
        elif action == "close":
            ctypes.set_last_error(0)
            if not user32.PostMessageW(hwnd, WM_CLOSE, 0, 0):
                _log_gui_failure('PostMessageW', user32, hwnd, winerror=ctypes.get_last_error())
                raise SecurityError('WINDOW_CLOSE_FAILED', 'Windows did not accept the close request.', 409)
        elif not _set_foreground(hwnd):
            raise SecurityError('FOREGROUND_DENIED', 'Windows did not grant foreground activation for the target window.', 409)

        checks = {
            'focus': lambda: user32.GetForegroundWindow() == hwnd,
            'close': lambda: not user32.IsWindow(hwnd),
            'minimize': lambda: bool(user32.IsWindow(hwnd) and user32.IsIconic(hwnd)),
            'maximize': lambda: bool(user32.IsWindow(hwnd) and user32.IsZoomed(hwnd)),
            'restore': lambda: bool(user32.IsWindow(hwnd) and not user32.IsZoomed(hwnd) and not user32.IsIconic(hwnd)),
        }
        verified = state_result['verified'] if state_result else _wait_for_window(checks[action], 3.0 if action == 'close' else 1.0)
        fg = _enumerate_windows_enriched_sync(30).get('activeWindow')

        return {
            "verified": verified,
            "action": action,
            **state_result,
            "targetWindow": match,
            "previousWindow": win_data.get("activeWindow") if action == "focus" else None,
            "foregroundAfter": fg,
        }

    return await desktop_to_thread(_perform_window_action)


def _locate_uia_control(
    root: Any,
    *,
    name: str = "",
    role: str = "",
    automation_id: str = "",
    max_depth: int = 6,
) -> Optional[Any]:
    name_q = name.strip().lower()
    role_q = role.strip().lower()
    id_q = automation_id.strip().lower()

    stack: List[tuple[Any, int]] = [(root, 0)]
    visited = 0
    exact, partial = [], []

    while stack and visited < 500:
        ctrl, depth = stack.pop(0)
        visited += 1
        try:
            ctype = str(getattr(ctrl, "ControlTypeName", "") or "")
            cname = str(getattr(ctrl, "Name", "") or "").strip()
            cid = str(getattr(ctrl, "AutomationId", "") or "").strip()

            id_hit = bool(id_q and cid.lower() == id_q)
            name_exact = bool(name_q and cname.lower() == name_q)
            name_part = bool(name_q and name_q in cname.lower())
            role_ok = (not role_q) or (role_q in ctype.lower())

            if role_ok and (not id_q or id_hit):
                if name_exact or (id_hit and not name_q):
                    exact.append(ctrl)
                elif name_part:
                    partial.append(ctrl)

            if depth < max_depth:
                for child in (ctrl.GetChildren() or [])[:30]:
                    stack.append((child, depth + 1))
        except COMError as exc:
            if exc.hresult & 0xFFFFFFFF != 0x80040201:
                raise

    matches = exact or partial
    if len(matches) > 1:
        raise SecurityError('UI_ELEMENT_AMBIGUOUS', 'Provide the unique automation ID of the intended control.', 409)
    return matches[0] if matches else None


async def handle_ui_click(args: Dict[str, Any], security: SecurityKernel, audit_db: AuditDatabase) -> Dict[str, Any]:
    policy = _ensure_gui_allowed(security, audit_db)
    target = await _explicit_window(args, security, policy)
    name, role, automation_id = (str(args.get(key) or '').strip() for key in ('elementName', 'role', 'automationId'))

    def click():
        user32, hwnd = _prepare_target(target, require_foreground=False)
        with _uia_session(user32, hwnd, 'Invoke'):
            root = auto.ControlFromHandle(hwnd)
            control = _locate_uia_control(root, name=name, role=role, automation_id=automation_id) if (name or automation_id) else None
            if control is None and args.get('x') is not None and args.get('y') is not None:
                raise SecurityError('DESKTOP_OBSERVATION_REQUIRED', 'Use win_pointer with a fresh observation for screen coordinates.', 409)
            _validate_control(control, target, security, hwnd)
            pattern = _uia_pattern(control, auto.PatternId.InvokePattern)
            if pattern is None:
                selection = _uia_pattern(control, auto.PatternId.SelectionItemPattern)
                toggle = _uia_pattern(control, auto.PatternId.TogglePattern)
                if selection is not None or toggle is not None:
                    from .apps import _wait_for_window
                    _revalidate_target(target, user32)
                    require_active_execution()
                    if selection is not None:
                        selection.Select()
                        method = 'windows_uia_select'
                        verified = _wait_for_window(lambda: bool(selection.IsSelected), 0.5)
                    else:
                        state = toggle.ToggleState
                        toggle.Toggle()
                        method = 'windows_uia_toggle'
                        verified = _wait_for_window(lambda: toggle.ToggleState != state, 0.5)
                    return {'clicked': True, 'verified': verified, 'outcome': 'verified' if verified else 'dispatched',
                            'method': method, 'elementName': name, 'targetWindow': target}
            if pattern is None and args.get('allowCoordinateFallback'):
                _prepare_target(target)
                _validate_control(control, target, security, hwnd)
                rect = control.BoundingRectangle
                if control.IsOffscreen or not rect or rect.right <= rect.left or rect.bottom <= rect.top:
                    raise SecurityError('UI_ELEMENT_NOT_VISIBLE', 'The intended control has no visible bounds.', 409)
                x, y = (rect.left + rect.right) // 2, (rect.top + rect.bottom) // 2
                verified = _click_verified_point(target, user32, control, x, y)
                return {"clicked": True, "verified": verified, "method": "windows_mouse",
                        "elementName": control.Name, "targetWindow": target}
            if pattern is None:
                raise SecurityError('UI_CLICK_UNSUPPORTED', 'This control does not support target-bound UI Automation invocation.', 501)
            _revalidate_target(target, user32)
            require_active_execution()
            pattern.Invoke()
            return {'clicked': True, 'verified': False, 'outcome': 'dispatched',
                    'method': 'windows_uia_invoke', 'elementName': name, 'targetWindow': target}

    return await desktop_to_thread(click)


async def handle_ui_type(args: Dict[str, Any], security: SecurityKernel, audit_db: AuditDatabase) -> Dict[str, Any]:
    policy = _ensure_gui_allowed(security, audit_db)
    target = await _explicit_window(args, security, policy)
    name, automation_id = (str(args.get(key) or '').strip() for key in ('elementName', 'automationId'))
    text = args['text']

    def type_text():
        user32, hwnd = _prepare_target(target)
        with _uia_session(user32, hwnd, 'SetValue'):
            root = auto.ControlFromHandle(hwnd)
            control = (_locate_uia_control(root, name=name, automation_id=automation_id)
                       if name or automation_id else auto.GetFocusedControl())
            _validate_control(control, target, security, hwnd)
            if control.ControlTypeName not in ('EditControl', 'DocumentControl') or not control.IsEnabled:
                raise SecurityError('UI_TYPE_UNSUPPORTED', 'Select an editable document or text field first.', 409)
            if not control.HasKeyboardFocus:
                control.SetFocus()
            focused = auto.GetFocusedControl()
            if focused is None or not auto.ControlsAreSame(control, focused):
                raise SecurityError('UI_CONTROL_CHANGED', 'The intended editor did not acquire keyboard focus.', 409)
            _confirm_foreground(target, user32)
            value = _uia_pattern(control, auto.PatternId.ValuePattern)
            require_active_execution()
            if args.get('mode', 'replace') == 'replace' and value is not None and not value.IsReadOnly:
                value.SetValue(text)
                verified = value.Value == text
                method = 'uia_value_pattern'
            else:
                pattern = _uia_pattern(control, auto.PatternId.TextPattern)
                if (value is None and pattern is None) or (value is not None and value.IsReadOnly):
                    raise SecurityError('UI_TYPE_UNSUPPORTED', 'The focused control has no readable editable text.', 501)
                if any(ord(character) < 32 and character not in '\r\n' for character in text):
                    raise SecurityError('TEXT_CONTROL_CHARACTER', 'Use an explicit keyboard operation for control characters.', 400)
                def read_editor():
                    actual = value.Value if value is not None else pattern.DocumentRange.GetText(8192)
                    return actual.replace('\r\n', '\n').replace('\r', '\n')

                before = read_editor()
                if args.get('mode', 'replace') == 'replace':
                    _send_shortcut(target, user32, 'ctrl+a', control)
                payload = text.replace('\r\n', '\n').replace('\r', '\n')
                for character in payload:
                    if character == '\n':
                        _send_shortcut(target, user32, 'enter', control)
                        continue
                    encoded = character.encode('utf-16-le')
                    units = [int.from_bytes(encoded[index:index + 2], 'little') for index in range(0, len(encoded), 2)]
                    events = [auto.KeyboardInput(0, unit, flag) for unit in units for flag in (4, 6)]
                    _send_keyboard(target, user32, control, events)
                from .apps import _wait_for_window
                def text_matches():
                    actual = read_editor()
                    return (actual in (payload, payload + '\n') if args.get('mode', 'replace') == 'replace'
                            else actual.count(payload) > before.count(payload))
                verified = _wait_for_window(text_matches, 0.7)
                method = 'windows_unicode_input'
            if verified and args.get('pressEnter'):
                control.SetFocus()
                _confirm_foreground(target, user32)
                focused = auto.GetFocusedControl()
                if focused is None or not auto.ControlsAreSame(control, focused):
                    raise SecurityError('UI_CONTROL_CHANGED', 'The intended input did not retain focus. Enter was not sent.', 409)
                _send_shortcut(target, user32, 'enter', control)
            return {'typed': verified, 'verified': verified, 'method': method, 'charCount': len(text), 'targetWindow': target}

    return await desktop_to_thread(type_text)


def _control_belongs_to_window(ctrl: Any, hwnd: int, max_walk: int = 30) -> bool:
    for _ in range(max_walk):
        if ctrl is None:
            break
        if getattr(ctrl, 'NativeWindowHandle', None) == hwnd:
            return True
        ctrl = ctrl.GetParentControl()
    return False


async def _explicit_window(args: Dict[str, Any], security: SecurityKernel, policy: Dict[str, object]) -> Dict[str, Any]:
    if not any(args.get(key) for key in ('windowTitle', 'processHint', 'hwnd')):
        raise SecurityError('GUI_TARGET_REQUIRED', 'Provide a window title, process name, or window handle.', 400)
    target = _resolve_target_window(args, await asyncio.to_thread(_enumerate_windows_enriched_sync, 200))
    if not target:
        raise SecurityError('WINDOW_NOT_FOUND', 'The specified window could not be verified.', 404)
    security.check_app_allowed(str(target.get('processName') or ''), str(target.get('title') or ''), policy=policy)
    return target


def _prepare_target(target: Dict[str, Any], *, require_foreground: bool = True):
    from .apps import ctypes_win32, _is_blocked_binary, _set_foreground
    if sys.platform != 'win32' or auto is None:
        raise SecurityError('UI_AUTOMATION_UNAVAILABLE', 'Windows UI Automation is unavailable.', 501)
    user32 = ctypes_win32()
    hwnd = _revalidate_target(target, user32)
    process = str(target.get('processName') or '').casefold()
    title = str(target.get('title') or '').strip().casefold()
    if (_is_blocked_binary(process) or process in {'windowsterminal.exe', 'openconsole.exe', 'conhost.exe',
                                                   'consent.exe', 'credentialuibroker.exe'}
            or (process in {'explorer.exe', 'taskmgr.exe'} and title in {'run', 'create new task', 'run new task'})):
        raise SecurityError('RESTRICTED_INPUT_TARGET', 'Windows shell and security surfaces do not accept OPHION input.', 403)
    if require_foreground and user32.GetForegroundWindow() != hwnd and not _set_foreground(hwnd):
        raise SecurityError('FOREGROUND_DENIED', 'Windows did not grant foreground activation for the target window.', 409)
    return user32, hwnd


def _revalidate_target(target: Dict[str, Any], user32: Any) -> int:
    from .apps import _validate_app_window
    return _validate_app_window(target, user32, None, None)


def _confirm_foreground(target: Dict[str, Any], user32: Any) -> None:
    hwnd = _revalidate_target(target, user32)
    if user32.GetForegroundWindow() != hwnd:
        _log_gui_failure('verifyForeground', user32, hwnd)
        raise SecurityError('FOREGROUND_CHANGED', 'The foreground changed. The operation was cancelled.', 409)


def _validate_control(control: Any, target: Dict[str, Any], security: SecurityKernel, hwnd: int) -> None:
    if control is None or not _control_belongs_to_window(control, hwnd):
        raise SecurityError('UI_ELEMENT_NOT_FOUND', 'The control could not be verified inside the target window.', 404)
    if _is_uia_password_control(control):
        raise SecurityError('SENSITIVE_FIELD_BLOCKED', 'The control is a protected field.', 403)
    security.check_sensitive_field(label=str(control.Name or ''), automation_id=str(control.AutomationId or ''),
                                   window_title=str(target.get('title') or ''))
    current = control
    for _ in range(12):
        if current is None:
            break
        name = str(current.Name or '').strip().casefold()
        identity = str(current.AutomationId or '').casefold()
        if name in {'terminal', 'integrated terminal', 'debug console', 'run command', 'run new task'} or 'xterm' in identity:
            raise SecurityError('RESTRICTED_INPUT_TARGET', 'The control belongs to a command execution surface.', 403)
        if current.NativeWindowHandle == hwnd:
            break
        current = current.GetParentControl()


async def handle_ui_scroll(args: Dict[str, Any], security: SecurityKernel, audit_db: AuditDatabase) -> Dict[str, Any]:
    policy = _ensure_gui_allowed(security, audit_db)
    target = await _explicit_window(args, security, policy)
    direction, amount = args.get('direction', 'down'), int(args.get('amount', 3))

    def scroll():
        user32, hwnd = _prepare_target(target)
        with _uia_session(user32, hwnd, 'Scroll'):
            control = auto.GetFocusedControl()
            while control is not None and _control_belongs_to_window(control, hwnd):
                pattern = _uia_pattern(control, auto.PatternId.ScrollPattern)
                if pattern is not None:
                    break
                control = control.GetParentControl()
            else:
                raise SecurityError('UI_SCROLL_UNSUPPORTED', 'The target does not expose a scrollable focused control.', 501)
            _validate_control(control, target, security, hwnd)
            horizontal = direction in ('left', 'right')
            axis = 'HorizontalScrollPercent' if horizontal else 'VerticalScrollPercent'
            before = getattr(pattern, axis)
            step = auto.ScrollAmount.SmallIncrement if direction in ('right', 'down') else auto.ScrollAmount.SmallDecrement
            none = auto.ScrollAmount.NoAmount
            for _ in range(amount):
                require_active_execution()
                _confirm_foreground(target, user32)
                pattern.Scroll(step if horizontal else none, none if horizontal else step)
            after = getattr(pattern, axis)
            return {'scrolled': before != after, 'verified': before != after, 'direction': direction, 'targetWindow': target}

    return await desktop_to_thread(scroll)


async def handle_ui_shortcut(args: Dict[str, Any], security: SecurityKernel, audit_db: AuditDatabase) -> Dict[str, Any]:
    policy = _ensure_gui_allowed(security, audit_db)
    combo = str(args['shortcut']).strip().lower()
    if combo not in ALLOWED_SAFE_SHORTCUTS:
        raise SecurityError('SHORTCUT_NOT_ALLOWED', 'Use a supported navigation/editing shortcut.', 403)
    target = await _explicit_window(args, security, policy)

    def keys():
        user32, hwnd = _prepare_target(target)
        with _uia_session(user32, hwnd, 'SendInput'):
            control = auto.GetFocusedControl()
            _validate_control(control, target, security, hwnd)
            inserted = _send_shortcut(target, user32, combo, control)
        return {'sent': True, 'eventsInserted': inserted, 'verified': user32.GetForegroundWindow() == hwnd,
                'shortcut': combo, 'targetWindow': target}

    return await desktop_to_thread(keys)


USER_BROWSER_PROCESSES = {
    'chrome.exe': 'Google Chrome', 'msedge.exe': 'Microsoft Edge', 'brave.exe': 'Brave',
    'firefox.exe': 'Mozilla Firefox', 'opera.exe': 'Opera', 'vivaldi.exe': 'Vivaldi',
}


def _is_user_browser(window: Dict[str, Any]) -> bool:
    if str(window.get('processName', '')).lower() not in USER_BROWSER_PROCESSES:
        return False
    from .apps import psutil
    if psutil is None:
        return False
    try:
        command = psutil.Process(int(window['pid'])).cmdline()
    except (psutil.Error, KeyError, ValueError):
        return False
    return not any('--ophion-managed-browser' == arg or 'playwright_chromiumdev_profile-' in arg.lower()
                   or 'playwright_firefoxdev_profile-' in arg.lower() for arg in command)


def _find_user_browser_window(browser: str, windows: List[Dict[str, Any]], hwnd: Optional[int] = None):
    wanted = browser.casefold().strip()
    candidates = [window for window in windows if _is_user_browser(window)]
    if hwnd is not None:
        candidates = [window for window in candidates if window['hwnd'] == hwnd]
    if wanted:
        def matches_browser(window):
            process = str(window['processName']).casefold()
            display = USER_BROWSER_PROCESSES[process].casefold()
            return wanted in {process, process.removesuffix('.exe'), display, display.split()[-1]}

        candidates = [window for window in candidates if matches_browser(window)]
    elif hwnd is None:
        candidates = [window for window in candidates if window['isForeground']]
    if len(candidates) > 1:
        raise SecurityError('WINDOW_AMBIGUOUS', 'Name the exact browser window or provide its handle.', 409)
    return candidates[0] if candidates else None


def _browser_tab_items(hwnd: int):
    from collections import deque
    root = auto.ControlFromHandle(hwnd)
    queue = deque([(root, 0)] if root else [])
    tabs = []
    for _ in range(500):
        if not queue:
            break
        control, depth = queue.popleft()
        try:
            kind = control.ControlTypeName
            if kind in ('DocumentControl', 'EditControl'):
                continue
            if kind == 'TabItemControl' and control.Name:
                parent = control.GetParentControl()
                if parent is not None and parent.ControlTypeName == 'TabControl':
                    pattern = _uia_pattern(control, auto.PatternId.SelectionItemPattern)
                    if pattern is not None:
                        tabs.append((control, pattern, str(control.Name)))
                continue
            if depth < 10:
                queue.extend((child, depth + 1) for child in control.GetChildren()[:40])
        except COMError as exc:
            if exc.hresult & 0xFFFFFFFF != 0x80040201:
                raise
    return tabs


async def handle_user_browser_tabs(args: Dict[str, Any], security: SecurityKernel, audit_db: AuditDatabase) -> Dict[str, Any]:
    policy = _ensure_gui_allowed(security, audit_db)
    windows = await asyncio.to_thread(_enumerate_windows_enriched_sync, 200)
    target = _find_user_browser_window(str(args.get('browser') or ''), windows['openWindows'], args.get('hwnd'))
    if target is None:
        raise SecurityError('BROWSER_WINDOW_NOT_FOUND', 'Specify an existing user browser window. No isolated Playwright session is used.', 404)
    security.check_app_allowed(str(target['processName']), str(target['title']), policy=policy)
    action = args.get('action', 'list')
    query = str(args.get('tabTitle') or '').strip().casefold()
    if action != 'list' and not query:
        raise SecurityError('TAB_TITLE_REQUIRED', 'Specify the tab title.', 400)

    def run():
        from .apps import _validate_app_window, _wait_for_window, ctypes_win32
        if sys.platform != 'win32' or auto is None:
            raise SecurityError('BROWSER_TAB_UNSUPPORTED', 'Windows UI Automation is unavailable.', 501)
        user32 = ctypes_win32()
        hwnd = _validate_app_window(target, user32, security, policy)
        with _uia_session(user32, hwnd, 'browser tabs'):
            tabs = _browser_tab_items(hwnd)
            if not tabs:
                raise SecurityError('BROWSER_TAB_UNSUPPORTED', 'This browser does not expose a supported UI Automation tab strip.', 501)
            if action == 'list':
                return {'verified': True, 'browser': target['processName'], 'window': target,
                        'tabs': [{'title': title, 'selected': bool(pattern.IsSelected)} for _, pattern, title in tabs]}
            matches = [tab for tab in tabs if tab[2].casefold() == query]
            if not matches and action == 'select':
                matches = [tab for tab in tabs if query in tab[2].casefold()]
            if len(matches) != 1:
                raise SecurityError('TAB_AMBIGUOUS' if matches else 'TAB_NOT_FOUND',
                                    'Specify a unique tab title from the list of open tabs.', 409 if matches else 404)
            control, pattern, title = matches[0]
            if action == 'select':
                _validate_app_window(target, user32, security, policy)
                pattern.Select()
                verified = _wait_for_window(lambda: bool(pattern.IsSelected) and bool(user32.IsWindow(hwnd)))
            else:
                close = next((child for child in control.GetChildren() if child.ControlTypeName == 'ButtonControl'
                              and child.Name.strip().casefold() in ('close', 'close tab')), None)
                invoke = _uia_pattern(close, auto.PatternId.InvokePattern) if close else None
                if invoke is None:
                    raise SecurityError('BROWSER_TAB_UNSUPPORTED', 'This browser exposes no target-bound close control for the tab.', 501)
                _validate_app_window(target, user32, security, policy)
                invoke.Invoke()
                def tab_is_closed():
                    if not user32.IsWindow(hwnd):
                        return True
                    remaining = _browser_tab_items(hwnd)
                    return bool(remaining) and not any(
                        auto.ControlsAreSame(control, candidate) for candidate, _, _ in remaining)

                verified = _wait_for_window(tab_is_closed)
            return {'verified': verified, 'action': action, 'browser': target['processName'], 'tabTitle': title, 'window': target}

    return await (asyncio.to_thread(run) if action == 'list' else desktop_to_thread(run))
