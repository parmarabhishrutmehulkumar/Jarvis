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
    "ctrl+w": "^w",
    "ctrl+t": "^t",
    "ctrl+tab": "^{Tab}",
    "alt+tab": "%{Tab}",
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
        return exact[0]
    partial = [
        w
        for w in open_windows
        if q in (w.get("title") or "").lower() or q in (w.get("processName") or "").lower()
    ]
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

    # 1. Explicit window handle (strongest, unambiguous identifier).
    raw_hwnd = args.get("hwnd")
    if raw_hwnd is not None:
        try:
            wanted = int(raw_hwnd)
        except (TypeError, ValueError):
            raise SecurityError("INVALID_HWND", "hwnd must be an integer window handle.", 400)
        for win in open_windows:
            if int(win.get("hwnd", -1)) == wanted:
                return win
        return None

    window_title = str(args.get("windowTitle") or "").strip()
    if window_title:
        return _find_matching_window(window_title, open_windows)

    process_hint = str(args.get("processHint") or "").strip().lower()
    if process_hint:
        return _find_matching_window(process_hint, open_windows)

    # No explicit identifier: only the caller that opted in gets the
    # foreground window (click operations); type/shortcut callers must
    # provide an explicit target and never land here.
    if args.get("allowForegroundTarget") is True:
        return win_data.get("activeWindow")
    return None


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
        if int(user32.GetForegroundWindow()) == int(hwnd):
            return True
        user32.SetForegroundWindow(int(hwnd))
        time.sleep(0.15)
    return int(user32.GetForegroundWindow()) == int(hwnd)


def _require_explicit_target(window_title: str, element_name: str, automation_id: str, operation: str) -> None:
    """Refuse keyboard/text operations without an explicitly resolved target.

    Typing into whatever window happens to be focused is the failure mode this
    prevents: the assistant must name the window and the input element first.
    """
    if not window_title and not element_name and not automation_id:
        raise SecurityError(
            "GUI_TARGET_REQUIRED",
            f"{operation} requires an explicit target: provide windowTitle and/or elementName/automationId. "
            "Blind typing into the currently focused window is prohibited.",
            400,
        )


async def handle_focus_window(
    args: Dict[str, Any],
    security: SecurityKernel,
    audit_db: AuditDatabase,
) -> Dict[str, Any]:
    policy = _ensure_gui_allowed(security, audit_db)
    target = str(args["target"])
    action = str(args.get("action", "focus")).lower()

    win_data = await asyncio.to_thread(_enumerate_windows_enriched_sync, 40)
    match = _find_matching_window(target, win_data.get("openWindows", []))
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
        user32 = ctypes.windll.user32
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
            user32.PostMessageW(hwnd, WM_CLOSE, 0, 0)
        else:
            if user32.IsIconic(hwnd):
                user32.ShowWindow(hwnd, SW_RESTORE)
            user32.SetForegroundWindow(hwnd)

        time.sleep(0.25)
        after = _enumerate_windows_enriched_sync(30)
        fg = after.get("activeWindow")
        still_open = any(int(w["hwnd"]) == hwnd for w in after.get("openWindows", []))
        if action == "close":
            verified = not still_open
        elif action == "minimize":
            target_after = next((w for w in after.get("openWindows", []) if int(w["hwnd"]) == hwnd), None)
            verified = bool(target_after and target_after.get("state") == "minimized")
        else:
            verified = bool(fg and int(fg["hwnd"]) == hwnd)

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
    best_match = None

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

            if role_ok and (id_hit or name_exact):
                return ctrl
            if role_ok and name_part and best_match is None:
                best_match = ctrl

            if depth < max_depth:
                for child in (ctrl.GetChildren() or [])[:30]:
                    stack.append((child, depth + 1))
        except Exception:
            continue

    return best_match


async def handle_ui_click(
    args: Dict[str, Any],
    security: SecurityKernel,
    audit_db: AuditDatabase,
) -> Dict[str, Any]:
    policy = _ensure_gui_allowed(security, audit_db)
    element_name = str(args.get("elementName") or "").strip()
    role = str(args.get("role") or "").strip()
    automation_id = str(args.get("automationId") or "").strip()
    window_title = str(args.get("windowTitle") or "").strip()
    process_hint = str(args.get("processHint") or "").strip().lower()
    allow_coord_fallback = bool(args.get("allowCoordinateFallback", False))
    x = args.get("x")
    y = args.get("y")

    security.check_sensitive_field(
        label=element_name,
        role=role,
        automation_id=automation_id,
        window_title=window_title,
    )

    win_data = await asyncio.to_thread(_enumerate_windows_enriched_sync, 30)
    target_win = _resolve_target_window(
        {**args, "allowForegroundTarget": True}, win_data
    )
    if not target_win:
        raise SecurityError("WINDOW_NOT_FOUND", f"Target window '{window_title or process_hint or 'foreground'}' not found.", 404)

    security.check_app_allowed(
        str(target_win.get("processName") or ""),
        str(target_win.get("title") or ""),
        policy=policy,
    )

    def _click_sync() -> Dict[str, Any]:
        if sys.platform != "win32":
            raise SecurityError("WINDOWS_REQUIRED", f"GUI click requires Windows ({sys.platform}).", 501)

        user32 = ctypes.windll.user32
        hwnd = int(target_win["hwnd"])
        user32.SetForegroundWindow(hwnd)
        time.sleep(0.15)
        if not _verify_foreground(hwnd, user32, attempts=2):
            raise SecurityError(
                "FOREGROUND_CHANGED",
                f"Could not bring target window '{target_win.get('title')}' to the foreground; click cancelled.",
                409,
            )

        if auto is not None and (element_name or automation_id):
            with auto.UIAutomationInitializerInThread():
                root = auto.ControlFromHandle(hwnd) or auto.GetForegroundWindowControl()
                ctrl = _locate_uia_control(
                    root,
                    name=element_name,
                    role=role,
                    automation_id=automation_id,
                )
                if ctrl is not None:
                    if _is_uia_password_control(ctrl):
                        raise SecurityError("SENSITIVE_FIELD_BLOCKED", "Blocked UI click on password/sensitive control.", 403)
                    matched_name = str(getattr(ctrl, "Name", "") or element_name)
                    matched_type = str(getattr(ctrl, "ControlTypeName", "") or role)
                    try:
                        invoke_pat = ctrl.GetInvokePattern()
                        if invoke_pat is not None:
                            invoke_pat.Invoke()
                        else:
                            ctrl.Click(simulateMove=False)
                    except Exception:
                        ctrl.Click(simulateMove=False)
                    time.sleep(0.2)
                    after = _enumerate_windows_enriched_sync(15)
                    return {
                        "clicked": True,
                        "verified": True,
                        "method": "windows_uia_semantic",
                        "elementName": matched_name,
                        "controlType": matched_type,
                        "targetWindow": target_win,
                        "foregroundAfter": after.get("activeWindow"),
                    }

        if allow_coord_fallback and isinstance(x, (int, float)) and isinstance(y, (int, float)):
            ix, iy = int(x), int(y)
            # Final foreground gate immediately before physical mouse input.
            if not _verify_foreground(hwnd, user32, attempts=1):
                raise SecurityError("FOREGROUND_CHANGED", "Foreground window changed before coordinate click; cancelled.", 409)
            user32.SetCursorPos(ix, iy)
            MOUSEEVENTF_LEFTDOWN = 0x0002
            MOUSEEVENTF_LEFTUP = 0x0004
            user32.mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
            user32.mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
            time.sleep(0.2)
            return {
                "clicked": True,
                "verified": True,
                "method": "coordinate_fallback",
                "x": ix,
                "y": iy,
                "targetWindow": target_win,
            }

        raise SecurityError(
            "UI_ELEMENT_NOT_FOUND",
            f"Could not locate UI element (name='{element_name}', role='{role}', automationId='{automation_id}') in '{target_win.get('title')}'.",
            404,
        )

    return await asyncio.to_thread(_click_sync)


async def handle_ui_type(
    args: Dict[str, Any],
    security: SecurityKernel,
    audit_db: AuditDatabase,
) -> Dict[str, Any]:
    policy = _ensure_gui_allowed(security, audit_db)
    text = str(args["text"])
    element_name = str(args.get("elementName") or "").strip()
    automation_id = str(args.get("automationId") or "").strip()
    window_title = str(args.get("windowTitle") or "").strip()
    process_hint = str(args.get("processHint") or "").strip().lower()
    press_enter = bool(args.get("pressEnter", False))

    _require_explicit_target(window_title, element_name, automation_id, "Text entry")

    security.check_sensitive_field(
        label=element_name,
        automation_id=automation_id,
        window_title=window_title,
    )

    win_data = await asyncio.to_thread(_enumerate_windows_enriched_sync, 30)
    target_win = _resolve_target_window(args, win_data)
    if not target_win:
        raise SecurityError("WINDOW_NOT_FOUND", f"Target window '{window_title or process_hint}' not found.", 404)

    security.check_app_allowed(
        str(target_win.get("processName") or ""),
        str(target_win.get("title") or ""),
        policy=policy,
    )

    def _type_sync() -> Dict[str, Any]:
        if sys.platform != "win32":
            raise SecurityError("WINDOWS_REQUIRED", f"GUI typing requires Windows ({sys.platform}).", 501)
        if auto is None:
            raise SecurityError("DEPENDENCY_MISSING", "uiautomation package is required for controlled text entry.", 500)

        hwnd = int(target_win["hwnd"])
        user32 = ctypes.windll.user32
        # Absolute precondition: the intended window is foreground right now.
        if not _verify_foreground(hwnd, user32):
            raise SecurityError(
                "FOREGROUND_CHANGED",
                f"Could not bring the target window '{target_win.get('title')}' to the foreground; typing was cancelled to protect the focused window.",
                409,
            )

        with auto.UIAutomationInitializerInThread():
            root = auto.ControlFromHandle(hwnd) or auto.GetForegroundWindowControl()
            if root is None or not _control_belongs_to_window(root, hwnd):
                raise SecurityError("FOREGROUND_CHANGED", "The foreground UI element no longer belongs to the target window.", 409)
            ctrl = None
            if element_name or automation_id:
                ctrl = _locate_uia_control(root, name=element_name, automation_id=automation_id)
                if ctrl is None:
                    raise SecurityError("UI_ELEMENT_NOT_FOUND", f"Input element '{element_name or automation_id}' not found.", 404)
            else:
                ctrl = auto.GetFocusedControl()
                if ctrl is None or not _control_belongs_to_window(ctrl, hwnd):
                    raise SecurityError("FOREGROUND_CHANGED", "The focused control does not belong to the target window.", 409)

            if ctrl is not None and _is_uia_password_control(ctrl):
                raise SecurityError("SENSITIVE_FIELD_BLOCKED", "Refusing to enter text into a password or sensitive field.", 403)

            # Re-validate foreground immediately before the first keystroke.
            if not _verify_foreground(hwnd, user32, attempts=1):
                raise SecurityError("FOREGROUND_CHANGED", "Foreground window changed while preparing text entry; cancelled.", 409)

            method = "uia_send_keys"
            if ctrl is not None:
                try:
                    val_pat = ctrl.GetValuePattern()
                    if val_pat is not None and not getattr(val_pat, "IsReadOnly", False):
                        val_pat.SetValue(text)
                        method = "uia_value_pattern"
                    else:
                        ctrl.Click(simulateMove=False)
                        if not _verify_foreground(hwnd, user32, attempts=1):
                            raise SecurityError("FOREGROUND_CHANGED", "Foreground window changed during click-to-focus; cancelled.", 409)
                        auto.SendKeys(text, waitTime=0.05)
                except SecurityError:
                    raise
                except Exception:
                    ctrl.Click(simulateMove=False)
                    if not _verify_foreground(hwnd, user32, attempts=1):
                        raise SecurityError("FOREGROUND_CHANGED", "Foreground window changed during click-to-focus; cancelled.", 409)
                    auto.SendKeys(text, waitTime=0.05)
            else:
                auto.SendKeys(text, waitTime=0.05)

            if press_enter:
                if not _verify_foreground(hwnd, user32, attempts=1):
                    raise SecurityError("FOREGROUND_CHANGED", "Foreground window changed before Enter; cancelled.", 409)
                auto.SendKeys("{Enter}", waitTime=0.05)

        after = _enumerate_windows_enriched_sync(15)
        return {
            "typed": True,
            "verified": bool(
                after.get("activeWindow") and int(after["activeWindow"].get("hwnd", -1)) == hwnd
            ),
            "method": method,
            "charCount": len(text),
            "targetWindow": target_win,
            "foregroundAfter": after.get("activeWindow"),
        }

    return await asyncio.to_thread(_type_sync)


def _control_belongs_to_window(ctrl: Any, hwnd: int, max_walk: int = 30) -> bool:
    """Walk ancestors to confirm the control lives inside the target window."""
    try:
        node = ctrl
        for _ in range(max_walk):
            if node is None:
                return False
            current = getattr(node, "NativeWindowHandle", None)
            if current is not None and int(current) == int(hwnd):
                return True
            node = node.GetParentControl()
        return False
    except Exception:
        return False


async def handle_ui_scroll(
    args: Dict[str, Any],
    security: SecurityKernel,
    audit_db: AuditDatabase,
) -> Dict[str, Any]:
    policy = _ensure_gui_allowed(security, audit_db)
    direction = str(args.get("direction", "down")).lower()
    clicks = max(1, min(12, int(args.get("amount", 3))))
    window_title = str(args.get("windowTitle") or "").strip()

    win_data = await asyncio.to_thread(_enumerate_windows_enriched_sync, 25)
    target_win = _resolve_target_window(args, win_data)
    if not target_win:
        raise SecurityError("WINDOW_NOT_FOUND", "No target window found to scroll. Provide windowTitle, processHint or hwnd.", 404)

    security.check_app_allowed(
        str(target_win.get("processName") or ""),
        str(target_win.get("title") or ""),
        policy=policy,
    )

    def _scroll_sync() -> Dict[str, Any]:
        if sys.platform != "win32":
            raise SecurityError("WINDOWS_REQUIRED", f"GUI scrolling requires Windows ({sys.platform}).", 501)
        user32 = ctypes.windll.user32
        hwnd = int(target_win["hwnd"])
        user32.SetForegroundWindow(hwnd)
        time.sleep(0.1)
        if not _verify_foreground(hwnd, user32, attempts=1):
            raise SecurityError("FOREGROUND_CHANGED", "Foreground window changed before scrolling; cancelled.", 409)
        MOUSEEVENTF_WHEEL = 0x0800
        MOUSEEVENTF_HWHEEL = 0x1000
        delta = 120 * clicks
        if direction == "down":
            user32.mouse_event(MOUSEEVENTF_WHEEL, 0, 0, -delta, 0)
        elif direction == "up":
            user32.mouse_event(MOUSEEVENTF_WHEEL, 0, 0, delta, 0)
        elif direction == "right":
            user32.mouse_event(MOUSEEVENTF_HWHEEL, 0, 0, delta, 0)
        else:
            user32.mouse_event(MOUSEEVENTF_HWHEEL, 0, 0, -delta, 0)
        return {
            "scrolled": True,
            "verified": True,
            "direction": direction,
            "amount": clicks,
            "targetWindow": target_win,
        }

    return await asyncio.to_thread(_scroll_sync)


async def handle_ui_shortcut(
    args: Dict[str, Any],
    security: SecurityKernel,
    audit_db: AuditDatabase,
) -> Dict[str, Any]:
    policy = _ensure_gui_allowed(security, audit_db)
    raw_combo = str(args["shortcut"]).strip().lower()
    if raw_combo not in ALLOWED_SAFE_SHORTCUTS:
        raise SecurityError(
            "SHORTCUT_NOT_ALLOWED",
            f"Shortcut '{raw_combo}' is not in the safe navigation allowlist ({', '.join(sorted(ALLOWED_SAFE_SHORTCUTS))}).",
            403,
        )

    window_title = str(args.get("windowTitle") or "").strip()
    process_hint = str(args.get("processHint") or "").strip().lower()
    if not window_title and not process_hint:
        raise SecurityError(
            "GUI_TARGET_REQUIRED",
            "Keyboard shortcuts require an explicit target window (windowTitle or processHint); "
            "sending keys to whatever is currently focused is prohibited.",
            400,
        )

    win_data = await asyncio.to_thread(_enumerate_windows_enriched_sync, 25)
    target_win = _resolve_target_window(args, win_data)
    if not target_win:
        raise SecurityError("WINDOW_NOT_FOUND", f"Target window '{window_title or process_hint}' not found.", 404)

    security.check_app_allowed(
        str(target_win.get("processName") or ""),
        str(target_win.get("title") or ""),
        policy=policy,
    )

    def _keys_sync() -> Dict[str, Any]:
        if sys.platform != "win32":
            raise SecurityError("WINDOWS_REQUIRED", f"Keyboard shortcuts require Windows ({sys.platform}).", 501)
        if auto is None:
            raise SecurityError("DEPENDENCY_MISSING", "uiautomation package is required for keyboard navigation.", 500)
        user32 = ctypes.windll.user32
        hwnd = int(target_win["hwnd"])
        if not _verify_foreground(hwnd, user32, attempts=2):
            raise SecurityError(
                "FOREGROUND_CHANGED",
                f"Could not bring target window '{target_win.get('title')}' to the foreground; shortcut cancelled.",
                409,
            )
        with auto.UIAutomationInitializerInThread():
            auto.SendKeys(ALLOWED_SAFE_SHORTCUTS[raw_combo], waitTime=0.05)
        return {
            "sent": True,
            "verified": True,
            "shortcut": raw_combo,
            "targetWindow": target_win,
        }

    return await asyncio.to_thread(_keys_sync)


# ---------------------------------------------------------------------------
# User browser tab management (UIA TabItem selection, no page-input typing)
# ---------------------------------------------------------------------------

USER_BROWSER_PROCESSES = {
    "chrome.exe": "Google Chrome",
    "msedge.exe": "Microsoft Edge",
    "brave.exe": "Brave",
    "firefox.exe": "Mozilla Firefox",
    "opera.exe": "Opera",
    "vivaldi.exe": "Vivaldi",
}


def _find_user_browser_window(
    browser: str,
    open_windows: List[Dict[str, Any]],
) -> Optional[Dict[str, Any]]:
    """Locate the user's real browser window (never the isolated Playwright session)."""
    wanted = browser.strip().lower()
    candidates = []
    for win in open_windows:
        process_name = (win.get("processName") or "").lower()
        if process_name not in USER_BROWSER_PROCESSES:
            continue
        browser_label = USER_BROWSER_PROCESSES[process_name]
        if wanted in ("", "default") or wanted in browser_label.lower() or wanted in process_name:
            candidates.append(win)
    if not candidates:
        return None
    # Prefer the currently focused browser window, else the one with the
    # largest area (main window over popups).
    for win in candidates:
        if win.get("isForeground"):
            return win
    return max(
        candidates,
        key=lambda w: (w.get("bounds") or {}).get("width", 0) * (w.get("bounds") or {}).get("height", 0),
    )


def _enumerate_browser_tabs(hwnd: int) -> List[Dict[str, Any]]:
    """Enumerate the tab strip of a Chromium/Firefox window via UIA."""
    if auto is None:
        raise SecurityError("DEPENDENCY_MISSING", "uiautomation package is required for browser tab control.", 500)
    tabs: List[Dict[str, Any]] = []
    with auto.UIAutomationInitializerInThread():
        root = auto.ControlFromHandle(hwnd)
        if root is None:
            return tabs
        # The tab strip is a TabControl; walk the whole window but only keep
        # TabItem descendants (bounded to keep traversal cheap).
        stack: List[tuple[Any, int]] = [(root, 0)]
        visited = 0
        while stack and visited < 900:
            ctrl, depth = stack.pop(0)
            visited += 1
            try:
                ctype = str(getattr(ctrl, "ControlTypeName", "") or "")
                name = str(getattr(ctrl, "Name", "") or "").strip()
                if ctype == "TabItemControl" and name:
                    selected = False
                    try:
                        sel_pat = ctrl.GetSelectionItemPattern()
                        selected = bool(getattr(sel_pat, "IsSelected", False))
                    except Exception:
                        pass
                    tabs.append(
                        {
                            "title": name[:180],
                            "selected": selected,
                            "automationId": str(getattr(ctrl, "AutomationId", "") or ""),
                        }
                    )
                if depth < 12:
                    for child in (ctrl.GetChildren() or [])[:40]:
                        stack.append((child, depth + 1))
            except Exception:
                continue
    return tabs


def _select_browser_tab(hwnd: int, tab_title: str) -> Dict[str, Any]:
    """Activate a browser tab by title using SelectionItemPattern (no keystrokes)."""
    if auto is None:
        raise SecurityError("DEPENDENCY_MISSING", "uiautomation package is required for browser tab control.", 500)
    lowered = tab_title.strip().lower()
    with auto.UIAutomationInitializerInThread():
        root = auto.ControlFromHandle(hwnd)
        if root is None:
            raise SecurityError("WINDOW_NOT_FOUND", "Browser window disappeared before tab selection.", 404)
        stack: List[tuple[Any, int]] = [(root, 0)]
        visited = 0
        best = None
        best_score = 0.0
        while stack and visited < 900:
            ctrl, depth = stack.pop(0)
            visited += 1
            try:
                ctype = str(getattr(ctrl, "ControlTypeName", "") or "")
                name = str(getattr(ctrl, "Name", "") or "").strip()
                if ctype == "TabItemControl" and name:
                    name_l = name.lower()
                    if lowered and (lowered in name_l or name_l in lowered):
                        score = len(lowered) / max(1, len(name_l))
                    else:
                        import difflib

                        score = difflib.SequenceMatcher(None, lowered, name_l).ratio()
                    if score > best_score:
                        best_score = score
                        best = (ctrl, name)
                if depth < 12:
                    for child in (ctrl.GetChildren() or [])[:40]:
                        stack.append((child, depth + 1))
            except Exception:
                continue

        if best is None or best_score < 0.35:
            raise SecurityError(
                "BROWSER_TAB_NOT_FOUND",
                f"No open browser tab matched '{tab_title}'.",
                404,
            )
        ctrl, name = best
        sel_pat = None
        try:
            sel_pat = ctrl.GetSelectionItemPattern()
        except Exception:
            sel_pat = None
        if sel_pat is None:
            raise SecurityError("BROWSER_TAB_UNSUPPORTED", "Browser tab does not support programmatic selection.", 501)
        sel_pat.Select()
        return {"selectedTab": name[:180], "matchedScore": round(best_score, 3)}


async def handle_user_browser_tabs(
    args: Dict[str, Any],
    security: SecurityKernel,
    audit_db: AuditDatabase,
) -> Dict[str, Any]:
    """Manage tabs in the user's existing browser session (Chrome/Edge/Brave/Firefox).

    This is strictly separate from the isolated Playwright session used by
    win_browser_* tools: it operates on the real browser window the user has
    open, using UIA tab selection instead of typing into page inputs.
    """
    policy = _ensure_gui_allowed(security, audit_db)
    action = str(args.get("action", "list")).lower()  # list | select | close
    browser = str(args.get("browser") or "").strip().lower()
    tab_title = str(args.get("tabTitle") or "").strip()

    if action not in ("list", "select", "close"):
        raise SecurityError("INVALID_ACTION", "action must be one of list, select, close.", 400)
    if action in ("select", "close") and not tab_title:
        raise SecurityError("TAB_TITLE_REQUIRED", f"action '{action}' requires tabTitle.", 400)

    win_data = await asyncio.to_thread(_enumerate_windows_enriched_sync, 40)
    browser_win = _find_user_browser_window(browser, win_data.get("openWindows", []))
    if not browser_win:
        available = sorted(
            {
                USER_BROWSER_PROCESSES[(w.get("processName") or "").lower()]
                for w in win_data.get("openWindows", [])
                if (w.get("processName") or "").lower() in USER_BROWSER_PROCESSES
            }
        )
        raise SecurityError(
            "BROWSER_WINDOW_NOT_FOUND",
            "No user browser window is open"
            + (f" for '{browser}'" if browser else "")
            + (f". Open browsers: {', '.join(available)}" if available else "."),
            404,
        )

    security.check_app_allowed(
        str(browser_win.get("processName") or ""),
        str(browser_win.get("title") or ""),
        policy=policy,
    )

    hwnd = int(browser_win["hwnd"])
    user32 = ctypes.windll.user32

    def _run() -> Dict[str, Any]:
        if sys.platform != "win32":
            raise SecurityError("WINDOWS_REQUIRED", f"Browser tab control requires Windows ({sys.platform}).", 501)

        if not _verify_foreground(hwnd, user32, attempts=2):
            raise SecurityError(
                "FOREGROUND_CHANGED",
                "Could not bring the browser window to the foreground; tab operation cancelled.",
                409,
            )

        tabs = _enumerate_browser_tabs(hwnd)
        if action == "list":
            return {
                "verified": True,
                "browser": browser_win.get("processName"),
                "window": browser_win,
                "tabCount": len(tabs),
                "tabs": tabs,
            }

        result = _select_browser_tab(hwnd, tab_title)
        time.sleep(0.3)

        if action == "close":
            # Foreground re-validated immediately before the single keystroke.
            if not _verify_foreground(hwnd, user32, attempts=1):
                raise SecurityError("FOREGROUND_CHANGED", "Foreground changed before closing the tab; cancelled.", 409)
            if auto is None:
                raise SecurityError("DEPENDENCY_MISSING", "uiautomation package is required.", 500)
            with auto.UIAutomationInitializerInThread():
                auto.SendKeys("^{w}", waitTime=0.05)
            time.sleep(0.3)
            after_tabs = _enumerate_browser_tabs(hwnd)
            selected = result["selectedTab"]
            closed = all(
                not (t["selected"] and t["title"].lower().startswith(selected.lower()[:40]))
                for t in after_tabs
            )
            return {
                "verified": closed,
                "action": "close",
                "browser": browser_win.get("processName"),
                "selectedTab": selected,
                "remainingTabs": len(after_tabs),
            }

        # action == "select": verify the window title now carries the tab.
        after = _enumerate_windows_enriched_sync(30)
        window_after = next((w for w in after.get("openWindows", []) if int(w["hwnd"]) == hwnd), None)
        title_now = (window_after or {}).get("title") or ""
        verified = (
            int((after.get("activeWindow") or {}).get("hwnd", -1)) == hwnd
            and result["selectedTab"].split(" - ")[0].lower() in title_now.lower()
        )
        return {
            "verified": verified,
            "action": "select",
            "browser": browser_win.get("processName"),
            "selectedTab": result["selectedTab"],
            "matchedScore": result.get("matchedScore"),
            "windowTitleAfter": title_now,
            "foregroundAfter": after.get("activeWindow"),
        }

    return await asyncio.to_thread(_run)
