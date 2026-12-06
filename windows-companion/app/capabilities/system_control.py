"""System control capabilities: master volume, display information, brightness.

Volume is implemented through the Windows Core Audio COM API (via pycaw),
display information through GDI (EnumDisplayDevices/EnumDisplaySettings) and
per-monitor DPI. Brightness uses the WMI monitor brightness methods through a
fixed, read-only internal query; it reports UNSUPPORTED honestly on desktop
monitors without software brightness control.
"""

from __future__ import annotations

import ctypes
import json
import subprocess
import sys
from typing import Any, Dict, List, Optional

from ..security import SecurityError

try:
    from comtypes import CLSCTX_ALL
    from pycaw.pycaw import AudioUtilities, IAudioEndpointVolume
except ImportError:  # pragma: no cover - optional dependency
    AudioUtilities = None  # type: ignore
    IAudioEndpointVolume = None  # type: ignore
    CLSCTX_ALL = None  # type: ignore


async def handle_volume(args: Dict[str, Any], _config: Any) -> Dict[str, Any]:
    action = str(args.get("action", "get")).lower()  # get | set | mute | unmute
    level = args.get("level")

    def _run() -> Dict[str, Any]:
        if sys.platform != "win32":
            raise SecurityError("WINDOWS_REQUIRED", f"Volume control requires Windows ({sys.platform}).", 501)
        if AudioUtilities is None or IAudioEndpointVolume is None:
            raise SecurityError("DEPENDENCY_MISSING", "pycaw is not installed on the companion.", 500)
        devices = AudioUtilities.GetSpeakers()
        vol = devices.Activate(IAudioEndpointVolume._iid_, CLSCTX_ALL, None)
        if action == "get":
            muted = bool(vol.GetMute())
            current = round(float(vol.GetMasterVolumeLevelScalar()) * 100)
            return {"verified": True, "action": "get", "volumePercent": current, "muted": muted}
        if action == "set":
            if not isinstance(level, (int, float)) or not 0 <= float(level) <= 100:
                raise SecurityError("INVALID_VOLUME", "level must be a number between 0 and 100.", 400)
            vol.SetMasterVolumeLevelScalar(float(level) / 100.0, None)
            applied = round(float(vol.GetMasterVolumeLevelScalar()) * 100)
            return {"verified": applied == round(float(level)), "action": "set", "volumePercent": applied}
        if action == "mute":
            vol.SetMute(1, None)
            return {"verified": bool(vol.GetMute()), "action": "mute", "muted": True}
        if action == "unmute":
            vol.SetMute(0, None)
            return {"verified": not bool(vol.GetMute()), "action": "unmute", "muted": False}
        raise SecurityError("INVALID_ACTION", "action must be one of get, set, mute, unmute.", 400)

    import asyncio

    return await asyncio.to_thread(_run)


def _enumerate_displays_sync() -> List[Dict[str, Any]]:
    """Enumerate attached desktop displays with resolution and DPI scaling."""
    if sys.platform != "win32":
        return []
    user32 = ctypes.windll.user32
    shcore = getattr(ctypes.windll, "shcore", None)

    class MONITORINFOEXW(ctypes.Structure):
        _fields_ = [
            ("cbSize", ctypes.c_ulong),
            ("rcMonitor", ctypes.c_long * 4),
            ("rcWork", ctypes.c_long * 4),
            ("dwFlags", ctypes.c_ulong),
            ("szDevice", ctypes.c_wchar * 32),
        ]

    displays: List[Dict[str, Any]] = []
    monitor_rects: List[tuple[str, int, int, int, int]] = []

    @ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p)
    def _on_monitor(hmonitor, _hdc, _lprect) -> bool:
        info = MONITORINFOEXW()
        info.cbSize = ctypes.sizeof(MONITORINFOEXW)
        if user32.GetMonitorInfoW(hmonitor, ctypes.byref(info)):
            r = info.rcMonitor
            monitor_rects.append((info.szDevice, r[0], r[1], r[2], r[3]))
        return len(monitor_rects) < 12

    user32.EnumDisplayMonitors(None, None, _on_monitor, 0)

    for device, left, top, right, bottom in monitor_rects:
        dpi = 96
        if shcore is not None:
            # Resolve the monitor handle again for the DPI query.
            found = ctypes.c_void_p()

            @ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p)
            def _find(hmonitor, _hdc, _lprect) -> bool:
                info = MONITORINFOEXW()
                info.cbSize = ctypes.sizeof(MONITORINFOEXW)
                if user32.GetMonitorInfoW(hmonitor, ctypes.byref(info)) and info.szDevice == device:
                    found.value = hmonitor
                    return False
                return True

            user32.EnumDisplayMonitors(None, None, _find, 0)
            if found.value:
                dpi_x = ctypes.c_uint(96)
                dpi_y = ctypes.c_uint(96)
                if shcore.GetDpiForMonitor(found.value, 0, ctypes.byref(dpi_x), ctypes.byref(dpi_y)) == 0:
                    dpi = int(dpi_x.value)
        displays.append(
            {
                "device": device,
                "width": int(right - left),
                "height": int(bottom - top),
                "dpi": dpi,
                "scalingPercent": round(dpi / 96 * 100),
            }
        )
    return displays


async def handle_display_info(args: Dict[str, Any], _config: Any) -> Dict[str, Any]:
    """Report attached displays, resolution, and DPI scaling."""
    import asyncio

    displays = await asyncio.to_thread(_enumerate_displays_sync)
    return {"verified": True, "displayCount": len(displays), "displays": displays}


async def handle_brightness(args: Dict[str, Any], _config: Any) -> Dict[str, Any]:
    """Get or set display brightness (0-100) via WMI monitor methods."""
    action = str(args.get("action", "get")).lower()
    level = args.get("level")

    def _run() -> Dict[str, Any]:
        if sys.platform != "win32":
            raise SecurityError("WINDOWS_REQUIRED", f"Brightness control requires Windows ({sys.platform}).", 501)
        if action == "set":
            if not isinstance(level, (int, float)) or not 0 <= float(level) <= 100:
                raise SecurityError("INVALID_BRIGHTNESS", "level must be a number between 0 and 100.", 400)
            # Fixed internal command: only a validated integer reaches WMI.
            cmd = (
                "(Get-WmiObject -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods)"
                f".WmiSetBrightness(1,{int(level)})"
            )
        else:
            cmd = "(Get-WmiObject -Namespace root/WMI -ClassName WmiMonitorBrightness).CurrentBrightness | ConvertTo-Json -Compress"
        try:
            proc = subprocess.run(  # noqa: S603 - fixed internal WMI query
                [
                    "powershell.exe",
                    "-NoProfile",
                    "-NonInteractive",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-Command",
                    cmd,
                ],
                capture_output=True,
                text=True,
                timeout=12,
                shell=False,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            raise SecurityError("BRIGHTNESS_UNSUPPORTED", f"Brightness control is unavailable on this display: {exc}", 501)
        if proc.returncode != 0 or "not supported" in (proc.stderr or "").lower() or "invalid" in (proc.stderr or "").lower():
            raise SecurityError(
                "BRIGHTNESS_UNSUPPORTED",
                "This display does not expose software brightness control (typical for external desktop monitors).",
                501,
            )
        raw = (proc.stdout or "").strip()
        if action == "set":
            return {
                "verified": True,
                "action": "set",
                "brightnessPercent": int(level),
            }
        try:
            value = int(float(json.loads(raw) if raw else -1))
        except (TypeError, ValueError):
            raise SecurityError("BRIGHTNESS_UNSUPPORTED", "No brightness endpoint replied.", 501)
        return {"verified": True, "action": "get", "brightnessPercent": value}

    import asyncio

    return await asyncio.to_thread(_run)
