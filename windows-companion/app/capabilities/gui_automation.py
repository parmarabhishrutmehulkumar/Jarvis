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
    target_win = _find_matching_window(window_title, win_data.get("openWindows", [])) if window_title else win_data.get("activeWindow")
    if not target_win:
        raise SecurityError("WINDOW_NOT_FOUND", f"Target window '{window_title or 'foreground'}' not found.", 404)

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
    press_enter = bool(args.get("pressEnter", False))

    security.check_sensitive_field(
        label=element_name,
        automation_id=automation_id,
        window_title=window_title,
    )

    win_data = await asyncio.to_thread(_enumerate_windows_enriched_sync, 30)
    target_win = _find_matching_window(window_title, win_data.get("openWindows", [])) if window_title else win_data.get("activeWindow")
    if not target_win:
        raise SecurityError("WINDOW_NOT_FOUND", f"Target window '{window_title or 'foreground'}' not found.", 404)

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
        ctypes.windll.user32.SetForegroundWindow(hwnd)
        time.sleep(0.15)

        with auto.UIAutomationInitializerInThread():
            root = auto.ControlFromHandle(hwnd) or auto.GetForegroundWindowControl()
            ctrl = None
            if element_name or automation_id:
                ctrl = _locate_uia_control(root, name=element_name, automation_id=automation_id)
                if ctrl is None:
                    raise SecurityError("UI_ELEMENT_NOT_FOUND", f"Input element '{element_name or automation_id}' not found.", 404)
            else:
                ctrl = auto.GetFocusedControl()

            if ctrl is not None and _is_uia_password_control(ctrl):
                raise SecurityError("SENSITIVE_FIELD_BLOCKED", "Refusing to enter text into a password or sensitive field.", 403)

            method = "uia_send_keys"
            if ctrl is not None:
                try:
                    val_pat = ctrl.GetValuePattern()
                    if val_pat is not None and not getattr(val_pat, "IsReadOnly", False):
                        val_pat.SetValue(text)
                        method = "uia_value_pattern"
                    else:
                        ctrl.Click(simulateMove=False)
                        auto.SendKeys(text, waitTime=0.05)
                except Exception:
                    ctrl.Click(simulateMove=False)
                    auto.SendKeys(text, waitTime=0.05)
            else:
                auto.SendKeys(text, waitTime=0.05)

            if press_enter:
                auto.SendKeys("{Enter}", waitTime=0.05)

        return {
            "typed": True,
            "verified": True,
            "method": method,
            "charCount": len(text),
            "targetWindow": target_win,
        }

    return await asyncio.to_thread(_type_sync)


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
    target_win = _find_matching_window(window_title, win_data.get("openWindows", [])) if window_title else win_data.get("activeWindow")
    if not target_win:
        raise SecurityError("WINDOW_NOT_FOUND", "No target window found to scroll.", 404)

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
    win_data = await asyncio.to_thread(_enumerate_windows_enriched_sync, 25)
    target_win = _find_matching_window(window_title, win_data.get("openWindows", [])) if window_title else win_data.get("activeWindow")
    if target_win:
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
        if target_win:
            ctypes.windll.user32.SetForegroundWindow(int(target_win["hwnd"]))
            time.sleep(0.1)
        with auto.UIAutomationInitializerInThread():
            auto.SendKeys(ALLOWED_SAFE_SHORTCUTS[raw_combo], waitTime=0.05)
        return {
            "sent": True,
            "verified": True,
            "shortcut": raw_combo,
            "targetWindow": target_win,
        }

    return await asyncio.to_thread(_keys_sync)
