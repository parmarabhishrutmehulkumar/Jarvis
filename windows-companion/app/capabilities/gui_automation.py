from __future__ import annotations

import asyncio
import ctypes
import sys
import time
from typing import Any, Dict, List, Optional

from ..audit_db import AuditDatabase
from ..security import SecurityError, SecurityKernel
from .environment import _enumerate_windows_enriched_sync, _is_uia_password_control

try:
    import uiautomation as auto  # type: ignore
except ImportError:  # pragma: no cover
    auto = None  # type: ignore

ALLOWED_SAFE_SHORTCUTS = {
    "enter": "{Enter}",
    "escape": "{Esc}",
    "esc": "{Esc}",
    "tab": "{Tab}",
    "shift+tab": "+{Tab}",
    "ctrl+f": "^f",
    "ctrl+s": "^s",
    "ctrl+c": "^c",
    "ctrl+v": "^v",
    "ctrl+a": "^a",
    "ctrl+z": "^z",
    "ctrl+l": "^l",
    "pageup": "{PgUp}",
    "pagedown": "{PgDn}",
    "home": "{Home}",
    "end": "{End}",
    "up": "{Up}",
    "down": "{Down}",
}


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


def _verify_foreground(hwnd: int, user32: Any, attempts: int = 2) -> bool:
    """Confirm the intended window is actually the foreground window.

    One re-focus attempt is allowed; after that the operation must be
    cancelled so keystrokes never land in an unrelated window.
    """
    for _ in range(max(1, attempts)):
        if user32.GetForegroundWindow() == hwnd:
            return True
        user32.SetForegroundWindow(int(hwnd))
        time.sleep(0.15)
    return user32.GetForegroundWindow() == hwnd


async def handle_focus_window(
    args: Dict[str, Any],
    security: SecurityKernel,
    audit_db: AuditDatabase,
) -> Dict[str, Any]:
    policy = _ensure_gui_allowed(security, audit_db)
    target = str(args.get("target") or '')
    action = str(args.get("action", "focus")).lower()

    win_data = await asyncio.to_thread(_enumerate_windows_enriched_sync, 40)
    match = (_resolve_target_window({'hwnd': args.get('hwnd'), 'windowTitle': target}, win_data)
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
        from .apps import ctypes_win32, _validate_app_window, _wait_for_window
        user32 = ctypes_win32()
        _validate_app_window(match, user32, security, policy)
        SW_RESTORE = 9
        SW_MINIMIZE = 6
        SW_MAXIMIZE = 3
        WM_CLOSE = 0x0010

        if action == "minimize":
            user32.ShowWindow(hwnd, SW_MINIMIZE)
        elif action == "maximize":
            user32.ShowWindow(hwnd, SW_MAXIMIZE)
            user32.SetForegroundWindow(hwnd)
        elif action == "restore":
            user32.ShowWindow(hwnd, SW_RESTORE)
            user32.SetForegroundWindow(hwnd)
        elif action == "close":
            if not user32.PostMessageW(hwnd, WM_CLOSE, 0, 0):
                raise SecurityError('WINDOW_CLOSE_FAILED', 'Windows did not accept the close request.', 409)
        else:
            if user32.IsIconic(hwnd):
                user32.ShowWindow(hwnd, SW_RESTORE)
            user32.SetForegroundWindow(hwnd)

        time.sleep(0.25)
        after = _enumerate_windows_enriched_sync(30)
        fg = after.get("activeWindow")
        if action == "close":
            verified = _wait_for_window(lambda: not user32.IsWindow(hwnd), 3.0)
        elif action == "minimize":
            target_after = next((w for w in after.get("openWindows", []) if int(w["hwnd"]) == hwnd), None)
            verified = bool(target_after and target_after.get("state") == "minimized")
        else:
            verified = bool(fg and int(fg["hwnd"]) == hwnd and
                            (action != 'maximize' or user32.IsZoomed(hwnd)) and
                            (action != 'restore' or (not user32.IsZoomed(hwnd) and not user32.IsIconic(hwnd))))

        return {
            "verified": verified,
            "action": action,
            "targetWindow": match,
            "foregroundAfter": fg,
        }

    return await asyncio.to_thread(_perform_window_action)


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
        except Exception:
            continue

    matches = exact or partial
    if len(matches) > 1:
        raise SecurityError('UI_ELEMENT_AMBIGUOUS', 'Provide the unique automation ID of the intended control.', 409)
    return matches[0] if matches else None


async def handle_ui_click(args: Dict[str, Any], security: SecurityKernel, audit_db: AuditDatabase) -> Dict[str, Any]:
    policy = _ensure_gui_allowed(security, audit_db)
    target = await _explicit_window(args, security, policy)
    name, role, automation_id = (str(args.get(key) or '').strip() for key in ('elementName', 'role', 'automationId'))

    def click():
        user32, hwnd = _prepare_target(target)
        with auto.UIAutomationInitializerInThread():
            root = auto.ControlFromHandle(hwnd)
            control = _locate_uia_control(root, name=name, role=role, automation_id=automation_id) if (name or automation_id) else None
            if control is None and args.get('allowCoordinateFallback') and args.get('x') is not None and args.get('y') is not None:
                control = auto.ControlFromPoint(int(args['x']), int(args['y']))
            _validate_control(control, target, security, hwnd)
            try:
                pattern = control.GetInvokePattern()
            except Exception:
                pattern = None
            if pattern is None:
                raise SecurityError('UI_CLICK_UNSUPPORTED', 'This control does not support target-bound UI Automation invocation.', 501)
            _confirm_foreground(target, user32)
            pattern.Invoke()
            return {'clicked': True, 'verified': True, 'method': 'windows_uia_invoke', 'elementName': control.Name, 'targetWindow': target}

    return await asyncio.to_thread(click)


async def handle_ui_type(args: Dict[str, Any], security: SecurityKernel, audit_db: AuditDatabase) -> Dict[str, Any]:
    policy = _ensure_gui_allowed(security, audit_db)
    target = await _explicit_window(args, security, policy)
    name, automation_id = (str(args.get(key) or '').strip() for key in ('elementName', 'automationId'))
    if not name and not automation_id:
        raise SecurityError('GUI_TARGET_REQUIRED', 'Text entry requires an explicit input name or automation ID.', 400)
    text = args['text']

    def type_text():
        user32, hwnd = _prepare_target(target)
        with auto.UIAutomationInitializerInThread():
            root = auto.ControlFromHandle(hwnd)
            control = _locate_uia_control(root, name=name, automation_id=automation_id)
            _validate_control(control, target, security, hwnd)
            try:
                value = control.GetValuePattern()
            except Exception:
                value = None
            if value is None or value.IsReadOnly:
                raise SecurityError('UI_TYPE_UNSUPPORTED', 'This input has no writable, verifiable UI Automation value.', 501)
            _confirm_foreground(target, user32)
            value.SetValue(text)
            verified = value.Value == text
            if verified and args.get('pressEnter'):
                control.SetFocus()
                _confirm_foreground(target, user32)
                focused = auto.GetFocusedControl()
                if focused is None or not auto.ControlsAreSame(control, focused):
                    raise SecurityError('UI_CONTROL_CHANGED', 'The intended input did not retain focus. Enter was not sent.', 409)
                auto.SendKeys('{Enter}', waitTime=0.05)
            return {'typed': verified, 'verified': verified, 'method': 'uia_value_pattern', 'charCount': len(text), 'targetWindow': target}

    return await asyncio.to_thread(type_text)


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


def _prepare_target(target: Dict[str, Any]):
    from .apps import ctypes_win32, _validate_app_window
    if sys.platform != 'win32' or auto is None:
        raise SecurityError('UI_AUTOMATION_UNAVAILABLE', 'Windows UI Automation is unavailable.', 501)
    user32 = ctypes_win32()
    hwnd = _validate_app_window(target, user32, None, None)
    if not _verify_foreground(hwnd, user32):
        raise SecurityError('FOREGROUND_CHANGED', 'Windows did not activate the intended target.', 409)
    return user32, hwnd


def _confirm_foreground(target: Dict[str, Any], user32: Any) -> None:
    from .apps import _validate_app_window
    hwnd = _validate_app_window(target, user32, None, None)
    if user32.GetForegroundWindow() != hwnd:
        raise SecurityError('FOREGROUND_CHANGED', 'The foreground changed. The operation was cancelled.', 409)


def _validate_control(control: Any, target: Dict[str, Any], security: SecurityKernel, hwnd: int) -> None:
    if control is None or not _control_belongs_to_window(control, hwnd):
        raise SecurityError('UI_ELEMENT_NOT_FOUND', 'The control could not be verified inside the target window.', 404)
    if _is_uia_password_control(control):
        raise SecurityError('SENSITIVE_FIELD_BLOCKED', 'The control is a protected field.', 403)
    security.check_sensitive_field(label=str(control.Name or ''), automation_id=str(control.AutomationId or ''),
                                   window_title=str(target.get('title') or ''))


async def handle_ui_scroll(args: Dict[str, Any], security: SecurityKernel, audit_db: AuditDatabase) -> Dict[str, Any]:
    policy = _ensure_gui_allowed(security, audit_db)
    target = await _explicit_window(args, security, policy)
    direction, amount = args.get('direction', 'down'), int(args.get('amount', 3))

    def scroll():
        user32, hwnd = _prepare_target(target)
        with auto.UIAutomationInitializerInThread():
            control = auto.GetFocusedControl()
            while control is not None and _control_belongs_to_window(control, hwnd):
                try:
                    pattern = control.GetScrollPattern()
                except Exception:
                    pattern = None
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
                _confirm_foreground(target, user32)
                pattern.Scroll(step if horizontal else none, none if horizontal else step)
            after = getattr(pattern, axis)
            return {'scrolled': before != after, 'verified': before != after, 'direction': direction, 'targetWindow': target}

    return await asyncio.to_thread(scroll)


async def handle_ui_shortcut(args: Dict[str, Any], security: SecurityKernel, audit_db: AuditDatabase) -> Dict[str, Any]:
    policy = _ensure_gui_allowed(security, audit_db)
    combo = str(args['shortcut']).strip().lower()
    if combo not in ALLOWED_SAFE_SHORTCUTS:
        raise SecurityError('SHORTCUT_NOT_ALLOWED', 'Use a supported navigation/editing shortcut.', 403)
    target = await _explicit_window(args, security, policy)

    def keys():
        user32, hwnd = _prepare_target(target)
        with auto.UIAutomationInitializerInThread():
            _validate_control(auto.GetFocusedControl(), target, security, hwnd)
            _confirm_foreground(target, user32)
            auto.SendKeys(ALLOWED_SAFE_SHORTCUTS[combo], waitTime=0.05)
        return {'sent': True, 'verified': user32.GetForegroundWindow() == hwnd, 'shortcut': combo, 'targetWindow': target}

    return await asyncio.to_thread(keys)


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
                    pattern = control.GetSelectionItemPattern()
                    if pattern is not None:
                        tabs.append((control, pattern, str(control.Name)))
                continue
            if depth < 10:
                queue.extend((child, depth + 1) for child in control.GetChildren()[:40])
        except Exception:
            continue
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
        with auto.UIAutomationInitializerInThread():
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
                try:
                    invoke = close.GetInvokePattern() if close else None
                except Exception:
                    invoke = None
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

    return await asyncio.to_thread(run)
