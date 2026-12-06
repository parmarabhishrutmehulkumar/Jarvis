from __future__ import annotations

import asyncio
import ctypes
import sys
import time
from ctypes import wintypes
from typing import Any

from ..security import SecurityError


def _require_windows() -> None:
    if sys.platform != "win32":
        raise SecurityError("WINDOWS_REQUIRED", "This system control requires Windows.", 501)


def _level(args: dict[str, Any]) -> float:
    value = args.get("level")
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not 0 <= value <= 100:
        raise SecurityError("INVALID_LEVEL", "Set requires a level from 0 to 100.", 400)
    return float(value)


async def handle_volume(args: dict[str, Any], _config: Any) -> dict[str, Any]:
    _require_windows()
    action = args.get("action", "get")
    level = _level(args) if action == "set" else None

    def run() -> dict[str, Any]:
        try:
            import pythoncom
            from comtypes import CLSCTX_ALL, COMError
            from pycaw.pycaw import AudioUtilities, IAudioEndpointVolume
        except ImportError as exc:
            raise SecurityError("DEPENDENCY_MISSING", "Core Audio bindings are unavailable.", 501) from exc

        pythoncom.CoInitialize()
        try:
            device = AudioUtilities.GetSpeakers()
            endpoint = device.Activate(IAudioEndpointVolume._iid_, CLSCTX_ALL, None).QueryInterface(IAudioEndpointVolume)
            if action == "set":
                endpoint.SetMasterVolumeLevelScalar(level / 100, None)
            elif action in ("mute", "unmute"):
                endpoint.SetMute(action == "mute", None)
            current = round(endpoint.GetMasterVolumeLevelScalar() * 100, 2)
            muted = bool(endpoint.GetMute())
            verified = (action == "get" or
                        (action == "set" and abs(current - level) <= 1) or
                        (action in ("mute", "unmute") and muted == (action == "mute")))
            return {"verified": verified, "action": action, "volumePercent": current, "muted": muted}
        except (OSError, AttributeError, COMError) as exc:
            raise SecurityError("VOLUME_UNSUPPORTED", "The Windows default audio output is unavailable.", 501) from exc
        finally:
            pythoncom.CoUninitialize()

    return await asyncio.to_thread(run)


async def handle_display_info(_args: dict[str, Any], _config: Any) -> dict[str, Any]:
    _require_windows()

    def run() -> dict[str, Any]:
        import win32api

        try:
            dpi_api = ctypes.windll.shcore.GetDpiForMonitor
            dpi_api.argtypes = (wintypes.HANDLE, ctypes.c_int, ctypes.POINTER(ctypes.c_uint), ctypes.POINTER(ctypes.c_uint))
        except AttributeError:
            dpi_api = None

        displays = []
        for monitor, _dc, _rect in win32api.EnumDisplayMonitors():
            info = win32api.GetMonitorInfo(monitor)
            mode = win32api.EnumDisplaySettings(info["Device"], -1)
            x, y = ctypes.c_uint(), ctypes.c_uint()
            dpi = x.value if dpi_api and dpi_api(int(monitor), 0, ctypes.byref(x), ctypes.byref(y)) == 0 else None
            displays.append({"device": info["Device"], "width": mode.PelsWidth, "height": mode.PelsHeight,
                             "bounds": list(info["Monitor"]), "primary": bool(info["Flags"] & 1),
                             "dpi": dpi, "scalingPercent": round(dpi / 96 * 100) if dpi else None})
        return {"verified": bool(displays), "displayCount": len(displays), "displays": displays}

    return await asyncio.to_thread(run)


def _brightness_endpoints(wmi: Any) -> dict[str, int]:
    return {entry.InstanceName: int(entry.CurrentBrightness)
            for entry in wmi.ExecQuery("SELECT * FROM WmiMonitorBrightness") if entry.Active}


def _set_brightness(wmi: Any, name: str, target: int) -> dict[str, Any]:
    methods = [entry for entry in wmi.ExecQuery("SELECT * FROM WmiMonitorBrightnessMethods")
               if entry.Active and entry.InstanceName == name]
    if len(methods) != 1:
        raise SecurityError("BRIGHTNESS_UNSUPPORTED", "The active display exposes no brightness setting method.", 501)
    method = methods[0]
    parameters = method.Methods_.Item("WmiSetBrightness").InParameters.SpawnInstance_()
    parameters.Properties_.Item("Timeout").Value = 0
    parameters.Properties_.Item("Brightness").Value = target
    result = method.ExecMethod_("WmiSetBrightness", parameters)
    accepted = result is None or getattr(result, "ReturnValue", None) == 0
    applied = _brightness_endpoints(wmi).get(name)
    deadline = time.monotonic() + 1
    while accepted and applied != target and time.monotonic() < deadline:
        time.sleep(0.1)
        applied = _brightness_endpoints(wmi).get(name)
    return {"verified": accepted and applied == target, "action": "set", "device": name, "brightnessPercent": applied}


async def handle_brightness(args: dict[str, Any], _config: Any) -> dict[str, Any]:
    _require_windows()
    action = args.get("action", "get")
    target = round(_level(args)) if action == "set" else None

    def run() -> dict[str, Any]:
        import pythoncom
        from pywintypes import com_error
        from win32com.client import GetObject

        pythoncom.CoInitialize()
        wmi = None
        try:
            wmi = GetObject(r"winmgmts:!\\.\root\WMI")
            displays = _brightness_endpoints(wmi)
            if not displays:
                raise SecurityError("BRIGHTNESS_UNSUPPORTED", "No active display exposes WMI brightness control.", 501)
            if action == "get":
                return {"verified": True, "action": action, "displays": [
                    {"device": name, "brightnessPercent": value} for name, value in displays.items()
                ]}
            if len(displays) != 1:
                raise SecurityError("DISPLAY_AMBIGUOUS", "Multiple displays expose brightness control. No setting was changed.", 409)
            return _set_brightness(wmi, next(iter(displays)), target)
        except com_error as exc:
            raise SecurityError("BRIGHTNESS_UNSUPPORTED", "This device does not expose supported WMI brightness control.", 501) from exc
        finally:
            del wmi
            pythoncom.CoUninitialize()

    return await asyncio.to_thread(run)
