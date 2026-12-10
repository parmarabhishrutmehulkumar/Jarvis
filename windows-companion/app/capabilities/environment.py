from __future__ import annotations

import time

import asyncio
import base64
import ctypes
import io
import os
import subprocess
import sys
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple
from pathlib import Path

from ..audit_db import AuditDatabase
from ..config import CompanionConfig
from ..security import SecurityError, SecurityKernel
from .windows_ui import _ENUM_CALLBACK, _get_process_info, _get_window_title_ctypes, ctypes_win32

try:
    import uiautomation as auto  # type: ignore
except ImportError:  # pragma: no cover
    auto = None  # type: ignore

try:
    import mss  # type: ignore
except ImportError:  # pragma: no cover
    mss = None  # type: ignore

try:
    from PIL import Image, ImageGrab  # type: ignore
except ImportError:  # pragma: no cover
    Image = None  # type: ignore
    ImageGrab = None  # type: ignore

try:
    import pytesseract  # type: ignore
except ImportError:  # pragma: no cover
    pytesseract = None  # type: ignore

INTERACTIVE_CONTROL_TYPES = {
    "ButtonControl",
    "EditControl",
    "DocumentControl",
    "MenuItemControl",
    "MenuBarControl",
    "ComboBoxControl",
    "CheckBoxControl",
    "RadioButtonControl",
    "TabItemControl",
    "ListItemControl",
    "TreeItemControl",
    "HyperlinkControl",
    "TextControl",
}


def _get_window_rect_and_state(user32: Any, hwnd: int) -> Tuple[Optional[Dict[str, int]], str]:
    rect = ctypes.wintypes.RECT()
    bounds = None
    if user32.GetWindowRect(hwnd, ctypes.byref(rect)):
        bounds = {
            "left": int(rect.left),
            "top": int(rect.top),
            "right": int(rect.right),
            "bottom": int(rect.bottom),
            "width": max(0, int(rect.right - rect.left)),
            "height": max(0, int(rect.bottom - rect.top)),
        }
    state = "normal"
    if user32.IsIconic(hwnd):
        state = "minimized"
    elif user32.IsZoomed(hwnd):
        state = "maximized"
    return bounds, state


def _is_uia_password_control(ctrl: Any) -> bool:
    try:
        if getattr(ctrl, "IsPassword", False):
            return True
    except Exception:
        pass
    try:
        name = str(getattr(ctrl, "Name", "") or "")
        auto_id = str(getattr(ctrl, "AutomationId", "") or "")
        combined = f"{name} {auto_id}"
        if SecurityKernel.SENSITIVE_FIELD_RE.search(combined):
            return True
    except Exception:
        pass
    return False


def _extract_uia_elements_sync(
    *,
    hwnd: Optional[int] = None,
    max_depth: int = 4,
    limit: int = 50,
    role_filter: str = "",
    query: str = "",
) -> Dict[str, Any]:
    if sys.platform != "win32":
        raise SecurityError(
            "WINDOWS_REQUIRED",
            f"Windows UI Automation is unavailable on non-Windows host ({sys.platform}).",
            501,
        )
    if auto is None:
        return {
            "uiaAvailable": False,
            "reason": "uiautomation Python package is not installed on this Windows host.",
            "elements": [],
        }

    role_q = role_filter.strip().lower()
    text_q = query.strip().lower()

    with auto.UIAutomationInitializerInThread():
        root = None
        if hwnd:
            try:
                root = auto.ControlFromHandle(hwnd)
            except Exception:
                root = None
        if root is None and hwnd is None:
            root = auto.GetForegroundWindowControl()
        if root is None:
            return {"uiaAvailable": True, "elements": [], "windowFound": False}

        elements: List[Dict[str, Any]] = []
        stack: List[Tuple[Any, int]] = [(root, 0)]
        visited = 0
        max_visits = 450

        while stack and len(elements) < limit and visited < max_visits:
            ctrl, depth = stack.pop(0)
            visited += 1
            try:
                ctype = str(getattr(ctrl, "ControlTypeName", "") or "Control")
                name = str(getattr(ctrl, "Name", "") or "").strip()
                auto_id = str(getattr(ctrl, "AutomationId", "") or "").strip()
                class_name = str(getattr(ctrl, "ClassName", "") or "").strip()
                is_enabled = bool(getattr(ctrl, "IsEnabled", True))
                has_focus = bool(getattr(ctrl, "HasKeyboardFocus", False))
                is_password = _is_uia_password_control(ctrl)

                rect_obj = getattr(ctrl, "BoundingRectangle", None)
                bounds = None
                if rect_obj is not None:
                    bounds = {
                        "left": int(rect_obj.left),
                        "top": int(rect_obj.top),
                        "right": int(rect_obj.right),
                        "bottom": int(rect_obj.bottom),
                    }

                include_node = depth == 0 or has_focus or (ctype in INTERACTIVE_CONTROL_TYPES and (name or auto_id))
                if role_q and role_q not in ctype.lower():
                    include_node = False
                if text_q and text_q not in name.lower() and text_q not in auto_id.lower():
                    include_node = False

                if include_node and not is_password:
                    safe_name = SecurityKernel.redact_sensitive_text(name)[:140]
                    elements.append(
                        {
                            "name": safe_name,
                            "role": ctype.replace("Control", ""),
                            "controlType": ctype,
                            "automationId": auto_id[:80],
                            "className": class_name[:60],
                            "isEnabled": is_enabled,
                            "isOffscreen": bool(ctrl.IsOffscreen),
                            "hasFocus": has_focus,
                            "depth": depth,
                            "bounds": bounds,
                        }
                    )

                if depth < max_depth:
                    children = ctrl.GetChildren() or []
                    for child in children[:30]:
                        stack.append((child, depth + 1))
            except Exception:
                continue

        return {
            "uiaAvailable": True,
            "windowFound": True,
            "totalElementsReturned": len(elements),
            "elements": elements,
        }


def _enumerate_windows_enriched_sync(limit: int = 25) -> Dict[str, Any]:
    if sys.platform != "win32":
        raise SecurityError(
            "WINDOWS_REQUIRED",
            f"Windows environment enumeration requires Windows ({sys.platform}).",
            501,
        )

    user32 = ctypes_win32()
    fg_hwnd = user32.GetForegroundWindow()
    windows: List[Dict[str, Any]] = []
    active_window: Optional[Dict[str, Any]] = None

    def _callback(hwnd: int, _lparam: int) -> bool:
        if not user32.IsWindowVisible(hwnd):
            return True
        title = _get_window_title_ctypes(user32, hwnd)
        if not title:
            return True
        pid_c = ctypes.c_ulong(0)
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid_c))
        proc_info = _get_process_info(int(pid_c.value), include_path=False)
        bounds, win_state = _get_window_rect_and_state(user32, hwnd)
        is_fg = hwnd == fg_hwnd
        owner = user32.GetWindow(hwnd, 4)  # GW_OWNER
        item = {
            "hwnd": int(hwnd),
            "handle": int(hwnd),
            "title": SecurityKernel.redact_sensitive_text(title)[:180],
            "isForeground": is_fg,
            "isActive": is_fg,
            "observedAt": int(time.time() * 1000),
            "ownerHwnd": int(owner) if owner else None,
            "modalLikely": bool(owner and not user32.IsWindowEnabled(owner)),
            "state": win_state,
            "bounds": bounds,
            "rect": bounds,
            **proc_info,
        }
        windows.append(item)
        if is_fg:
            nonlocal active_window
            active_window = item
        return True

    cb = _ENUM_CALLBACK(_callback)
    user32.EnumWindows(cb, 0)
    return {
        "activeWindow": active_window,
        "totalWindows": len(windows),
        "openWindows": windows[:limit],
    }


def _infer_workspace_context(
    config: CompanionConfig,
    active_window: Optional[Dict[str, Any]],
) -> Dict[str, Any]:
    discovered_projects: List[Dict[str, str]] = []
    for root_key, root_str in config.authorized_folders.items():
        if not os.path.isdir(root_str):
            continue
        try:
            with os.scandir(root_str) as it:
                for entry in it:
                    if not entry.is_dir(follow_symlinks=False):
                        continue
                    markers = ("package.json", "pyproject.toml", "requirements.txt", ".git")
                    if any(os.path.exists(os.path.join(entry.path, m)) for m in markers):
                        discovered_projects.append(
                            {
                                "name": entry.name,
                                "rootKey": root_key,
                                "path": entry.path,
                            }
                        )
                    if len(discovered_projects) >= 12:
                        break
        except OSError:
            continue

    active_title = (active_window or {}).get("title") or ""
    matched_project = None
    for proj in discovered_projects:
        if proj["name"].lower() in active_title.lower():
            matched_project = proj
            break

    return {
        "authorizedFolders": config.authorized_folders,
        "detectedDevProjects": discovered_projects,
        "activeWorkspaceHint": matched_project,
    }


def _capture_image_bytes_sync(region: Optional[Dict[str, int]] = None) -> Tuple[bytes, int, int, str]:
    if Image is None:
        raise SecurityError(
            "DEPENDENCY_MISSING",
            "Pillow is required for screen capture on Windows Companion.",
            500,
        )

    img = None
    backend = "none"
    if mss is not None:
        with mss.mss() as sct:
            if region and region.get("width", 0) > 20 and region.get("height", 0) > 20:
                monitor = {
                    "left": int(region["left"]),
                    "top": int(region["top"]),
                    "width": int(region["width"]),
                    "height": int(region["height"]),
                }
            else:
                monitor = sct.monitors[0]
            shot = sct.grab(monitor)
            img = Image.frombytes("RGB", shot.size, shot.bgra, "raw", "BGRX")
            backend = "mss"
    elif ImageGrab is not None:
        bbox = None
        if region and region.get("width", 0) > 20 and region.get("height", 0) > 20:
            bbox = (
                int(region["left"]),
                int(region["top"]),
                int(region["right"]),
                int(region["bottom"]),
            )
        img = ImageGrab.grab(bbox=bbox, all_screens=True)
        backend = "pil_imagegrab"
    else:
        raise SecurityError(
            "DEPENDENCY_MISSING",
            "Neither mss nor PIL.ImageGrab is available for screen capture.",
            500,
        )

    # Bound dimensions for efficient, non-excessive multimodal/OCR processing
    max_dim = 1440
    if img.width > max_dim or img.height > max_dim:
        img.thumbnail((max_dim, max_dim))

    buf = io.BytesIO()
    img.save(buf, format="PNG", optimize=True)
    return buf.getvalue(), img.width, img.height, backend


def _run_local_ocr_sync(png_bytes: bytes) -> Dict[str, Any]:
    if sys.platform == "win32":
        try:
            powershell = Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
            result = subprocess.run(
                [str(powershell), "-NoProfile", "-NonInteractive", "-File", str(Path(__file__).with_name("windows_ocr.ps1"))],
                input=base64.b64encode(png_bytes),
                capture_output=True, timeout=5, shell=False, creationflags=subprocess.CREATE_NO_WINDOW,
            )
            if not result.returncode:
                text = SecurityKernel.redact_sensitive_text(result.stdout.decode("utf-8", errors="replace").strip())[:6000]
                return {"ocrAvailable": True, "text": text, "charCount": len(text), "ocrBackend": "windows_ocr"}
        except (OSError, subprocess.TimeoutExpired):
            pass
    if pytesseract is None or Image is None:
        return {
            "ocrAvailable": False,
            "reason": "pytesseract or Tesseract binary is not installed.",
            "text": "",
        }
    try:
        img = Image.open(io.BytesIO(png_bytes))
        raw_text = pytesseract.image_to_string(img) or ""
        redacted = SecurityKernel.redact_sensitive_text(raw_text.strip())[:6000]
        return {
            "ocrAvailable": True,
            "text": redacted,
            "charCount": len(redacted),
        }
    except Exception as exc:
        return {
            "ocrAvailable": False,
            "reason": f"Local OCR unavailable: {exc}",
            "text": "",
        }


async def handle_observe_environment(
    args: Dict[str, Any],
    config: CompanionConfig,
    security: SecurityKernel,
    audit_db: AuditDatabase,
) -> Dict[str, Any]:
    policy = security.get_effective_policy(audit_db.get_policy_map())
    include_ui_tree = bool(args.get("includeUiTree", True))
    include_ocr = bool(args.get("includeOcr", False))
    max_elements = int(args.get("maxElements", 35))

    win_data = await asyncio.to_thread(_enumerate_windows_enriched_sync, 25)
    active = win_data.get("activeWindow")

    if active:
        security.check_app_allowed(
            str(active.get("processName") or ""),
            str(active.get("title") or ""),
            policy=policy,
        )

    interactive_elements: List[Dict[str, Any]] = []
    uia_available = False
    if include_ui_tree and active and active.get("hwnd"):
        try:
            uia_res = await asyncio.to_thread(
                _extract_uia_elements_sync,
                hwnd=int(active["hwnd"]),
                max_depth=4,
                limit=max_elements,
            )
            uia_available = bool(uia_res.get("uiaAvailable"))
            interactive_elements = uia_res.get("elements", [])
        except SecurityError:
            interactive_elements = []

    ocr_snippet = ""
    ocr_status = "not_requested"
    if include_ocr:
        if not policy.get("allowScreenCapture"):
            ocr_status = "blocked_by_screen_capture_policy"
        elif not active or not active.get("bounds"):
            ocr_status = "foreground_window_unavailable"
        else:
            bounds = active.get("bounds") if active else None
            png_bytes, _w, _h, _backend = await asyncio.to_thread(_capture_image_bytes_sync, bounds)
            ocr_res = await asyncio.to_thread(_run_local_ocr_sync, png_bytes)
            ocr_snippet = str(ocr_res.get("text") or "")
            ocr_status = "captured" if ocr_res.get("ocrAvailable") else str(ocr_res.get("reason") or "unavailable")

    workspace_ctx = await asyncio.to_thread(_infer_workspace_context, config, active)
    workspace_ctx["authorizedFolders"] = {key: str(path) for key, path in security.authorized_roots().items()}

    return {
        "verified": True,
        "observedAt": datetime.now(timezone.utc).isoformat(),
        "platform": sys.platform,
        "windowsHost": sys.platform == "win32",
        "activeWindow": active,
        "totalWindows": win_data.get("totalWindows", 0),
        "openWindows": win_data.get("openWindows", []),
        "uiaAvailable": uia_available,
        "interactiveElements": interactive_elements,
        "focusedElement": next((element for element in interactive_elements if element.get("hasFocus")), None),
        "ocrStatus": ocr_status,
        "ocrSnippet": ocr_snippet,
        **workspace_ctx,
    }


async def handle_inspect_ui_tree(
    args: Dict[str, Any],
    security: SecurityKernel,
    audit_db: AuditDatabase,
) -> Dict[str, Any]:
    policy = security.get_effective_policy(audit_db.get_policy_map())
    win_data = await asyncio.to_thread(_enumerate_windows_enriched_sync, 200)
    target_title = (args.get("windowTitle") or "").strip().lower()
    chosen = win_data.get("activeWindow")

    if args.get("hwnd") is not None or target_title:
        candidates = [window for window in win_data.get("openWindows", [])
                      if (args.get("hwnd") is None or args["hwnd"] == window["hwnd"])
                      and (not target_title or target_title in (window.get("title") or "").lower()
                           or target_title in (window.get("processName") or "").lower())]
        exact = [window for window in candidates if (window.get("title") or "").lower() == target_title]
        candidates = exact or candidates
        if not candidates:
            raise SecurityError("WINDOW_NOT_FOUND", "The requested UI Automation target is missing.", 404)
        if len(candidates) != 1:
            raise SecurityError("WINDOW_AMBIGUOUS", "Multiple windows match the requested UI Automation target.", 409)
        chosen = candidates[0]

    if chosen:
        security.check_app_allowed(
            str(chosen.get("processName") or ""),
            str(chosen.get("title") or ""),
            policy=policy,
        )

    hwnd = int(chosen["hwnd"]) if chosen and chosen.get("hwnd") else None
    uia_res = await asyncio.to_thread(
        _extract_uia_elements_sync,
        hwnd=hwnd,
        max_depth=int(args.get("maxDepth", 4)),
        limit=int(args.get("limit", 50)),
        role_filter=str(args.get("role") or ""),
        query=str(args.get("query") or ""),
    )

    return {
        "verified": bool(uia_res.get("uiaAvailable") and uia_res.get("windowFound")),
        "targetWindow": chosen,
        **uia_res,
    }


async def handle_capture_screen(
    args: Dict[str, Any],
    security: SecurityKernel,
    audit_db: AuditDatabase,
) -> Dict[str, Any]:
    policy = security.get_effective_policy(audit_db.get_policy_map())
    if not policy.get("allowScreenCapture"):
        raise SecurityError(
            "SCREEN_CAPTURE_DISABLED",
            "Screen capture is disabled in Windows Companion privacy policy. Enable 'Allow Screen Capture' first.",
            403,
        )

    scope = str(args.get("scope", "active_window"))
    include_ocr = bool(args.get("includeOcr", True))

    def grab():
        import win32api

        dpi_context = ctypes.windll.user32.SetThreadDpiAwarenessContext
        dpi_context.argtypes = (ctypes.c_void_p,)
        dpi_context.restype = ctypes.c_void_p
        previous_dpi = dpi_context(ctypes.c_void_p(-4))  # PER_MONITOR_AWARE_V2
        try:
            user32 = ctypes_win32()
            active = _enumerate_windows_enriched_sync(15).get('activeWindow')
            if active:
                security.check_app_allowed(str(active.get('processName') or ''), str(active.get('title') or ''), policy=policy)
            if args.get('hwnd') is not None and (scope != 'active_window' or not active or args['hwnd'] != active['hwnd']):
                raise SecurityError('WINDOW_TARGET_CHANGED', 'The requested capture window is no longer in the foreground.', 409)
            if scope == 'active_window':
                if not active or not active.get('bounds'):
                    raise SecurityError('WINDOW_NOT_FOUND', 'A visible foreground window is required.', 404)
                region = active['bounds']
            elif scope == 'full_screen':
                displays = [display[2] for display in win32api.EnumDisplayMonitors()]
                if not displays:
                    raise SecurityError('DISPLAY_NOT_FOUND', 'Windows reported no active displays.', 409)
                left, top = min(rect[0] for rect in displays), min(rect[1] for rect in displays)
                right, bottom = max(rect[2] for rect in displays), max(rect[3] for rect in displays)
                region = dict(left=left, top=top, right=right, bottom=bottom, width=right-left, height=bottom-top)
            else:
                monitor = (win32api.MonitorFromWindow(active['hwnd'], 2) if scope == 'active_monitor' and active
                           else win32api.MonitorFromPoint((0, 0), 1))
                left, top, right, bottom = win32api.GetMonitorInfo(monitor)['Monitor']
                region = dict(left=left, top=top, right=right, bottom=bottom, width=right-left, height=bottom-top)
            if min(region['width'], region['height']) <= 20:
                raise SecurityError('SCREEN_CAPTURE_EMPTY', 'The capture area is too small.', 409)
            result = _capture_image_bytes_sync(region)
            if active and user32.GetForegroundWindow() != active['hwnd']:
                raise SecurityError('WINDOW_TARGET_CHANGED', 'The foreground changed during capture. The image was discarded.', 409)
            return (*result, active, datetime.now(timezone.utc).isoformat())
        finally:
            if previous_dpi:
                dpi_context(previous_dpi)

    png_bytes, width, height, backend, active, captured_at = await asyncio.to_thread(grab)
    ocr_res = (
        await asyncio.to_thread(_run_local_ocr_sync, png_bytes)
        if include_ocr
        else {"ocrAvailable": False, "text": ""}
    )

    return {
        "verified": True,
        "captured": True,
        "scope": scope,
        "captureBackend": backend,
        "width": width,
        "height": height,
        "mimeType": "image/png",
        "imageBase64": base64.b64encode(png_bytes).decode("ascii"),
        "activeWindow": active,
        "capturedAt": captured_at,
        "ocr": ocr_res,
    }


async def handle_ocr_screen(
    args: Dict[str, Any],
    security: SecurityKernel,
    audit_db: AuditDatabase,
) -> Dict[str, Any]:
    capture = await handle_capture_screen({**args, "includeOcr": True}, security, audit_db)
    ocr_res = capture["ocr"]

    return {
        "verified": bool(ocr_res.get("ocrAvailable")),
        **{key: capture[key] for key in ("scope", "captureBackend", "width", "height", "activeWindow")},
        **ocr_res,
    }
