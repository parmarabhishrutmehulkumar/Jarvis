import asyncio
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest

from app.capabilities import apps, gui_automation as gui, system_control
from app.security import SecurityError


def test_application_alias_conflict_and_path_rejection():
    entries = [
        {"name": "Example Player", "path": r"C:\Installed\Player.exe"},
        {"name": "Example Player", "path": r"C:\Second\Player.exe"},
    ]
    assert apps._fuzzy_resolve("Example Player", entries)["candidates"] == entries
    assert apps._fuzzy_resolve("magenta", entries)["candidates"] == []
    with pytest.raises(SecurityError, match="instead of a path"):
        apps._resolve_launch_target(r"C:\Untrusted\Player.exe", None)


def test_window_target_requires_all_supplied_identifiers():
    windows = {"openWindows": [
        {"hwnd": 10, "processName": "brave.exe", "title": "ChatGPT", "isForeground": True},
        {"hwnd": 20, "processName": "brave.exe", "title": "Reference"},
    ]}
    assert gui._resolve_target_window({}, windows) is None
    assert gui._resolve_target_window({"hwnd": 10, "windowTitle": "Reference"}, windows) is None
    assert gui._resolve_target_window({"hwnd": 20, "processHint": "brave"}, windows) == windows["openWindows"][1]
    with pytest.raises(SecurityError) as caught:
        gui._resolve_target_window({"processHint": "brave"}, windows)
    assert caught.value.code == "WINDOW_AMBIGUOUS"


def test_foreground_change_aborts_before_raw_input():
    target = {"hwnd": 20, "processName": "brave.exe"}
    user32 = Mock()
    user32.GetForegroundWindow.return_value = 10
    with patch.object(apps, "_validate_app_window", return_value=20):
        with pytest.raises(SecurityError) as caught:
            gui._confirm_foreground(target, user32)
    assert caught.value.code == "FOREGROUND_CHANGED"
    user32.SetForegroundWindow.assert_not_called()


def test_browser_discovery_excludes_managed_sessions_and_page_tabs():
    windows = [
        {"hwnd": 10, "pid": 1, "processName": "brave.exe", "isForeground": True},
        {"hwnd": 20, "pid": 2, "processName": "brave.exe", "isForeground": False},
    ]
    with patch.object(apps.psutil, "Process", side_effect=lambda pid: SimpleNamespace(
        cmdline=lambda: ["--ophion-managed-browser"] if pid == 1 else [])):
        assert gui._find_user_browser_window("", windows) is None
        assert gui._find_user_browser_window("brave", windows) == windows[1]
        assert gui._find_user_browser_window("edge", windows, 20) is None

    root = Mock(ControlTypeName="WindowControl")
    strip = Mock(ControlTypeName="TabControl")
    document = Mock(ControlTypeName="DocumentControl")
    tab = Mock(ControlTypeName="TabItemControl", Name="Reference")
    tab.GetParentControl.return_value = strip
    root.GetChildren.return_value = [strip, document]
    strip.GetChildren.return_value = [tab]
    with patch.object(gui, "auto", Mock(ControlFromHandle=Mock(return_value=root))):
        assert [title for _, _, title in gui._browser_tab_items(20)] == ["Reference"]
    document.GetChildren.assert_not_called()


def test_volume_rejects_missing_set_level():
    with patch.object(system_control, "_require_windows"):
        with pytest.raises(SecurityError) as caught:
            asyncio.run(system_control.handle_volume({"action": "set"}, None))
    assert caught.value.code == "INVALID_LEVEL"


def test_volume_waits_for_endpoint_readback():
    endpoint = Mock()
    endpoint.GetMasterVolumeLevelScalar.return_value = 0.44
    endpoint.GetMute.return_value = True
    with patch.object(system_control, "_require_windows"), patch("pythoncom.CoInitialize"), \
         patch("pythoncom.CoUninitialize"), patch("pycaw.pycaw.AudioUtilities.GetSpeakers") as speakers:
        speakers.return_value.Activate.return_value.QueryInterface.return_value = endpoint
        muted = asyncio.run(system_control.handle_volume({"action": "mute"}, None))
        unchanged = asyncio.run(system_control.handle_volume({"action": "set", "level": 60}, None))
        endpoint.GetMute.return_value = False
        unmuted = asyncio.run(system_control.handle_volume({"action": "unmute"}, None))
    endpoint.SetMasterVolumeLevelScalar.assert_called_once_with(0.60, None)
    assert muted["verified"] and unmuted["verified"]
    assert not unchanged["verified"] and unchanged["volumePercent"] == 44


def test_brightness_ambiguous_devices_are_untouched():
    with patch.object(system_control, "_require_windows"), patch("pythoncom.CoInitialize"), \
         patch("pythoncom.CoUninitialize"), patch("win32com.client.GetObject") as connect, \
         patch.object(system_control, "_brightness_endpoints", return_value={"panel1": 40, "panel2": 55}):
        with pytest.raises(SecurityError) as caught:
            asyncio.run(system_control.handle_brightness({"action": "set", "level": 65}, None))
    assert caught.value.code == "DISPLAY_AMBIGUOUS"
    connect.return_value.ExecQuery.assert_not_called()


def test_brightness_without_com_out_parameters_requires_device_readback():
    monitor = Mock(Active=True, InstanceName="panel")
    monitor.ExecMethod_.return_value = None
    wmi = Mock(ExecQuery=Mock(return_value=[monitor]))
    with patch.object(system_control, "_brightness_endpoints", return_value={"panel": 66}):
        matched = system_control._set_brightness(wmi, "panel", 66)
    with patch.object(system_control, "_brightness_endpoints", return_value={"panel": 44}), \
         patch.object(system_control.time, "monotonic", side_effect=[0, 2]):
        unchanged = system_control._set_brightness(wmi, "panel", 66)
    assert matched["verified"]
    assert not unchanged["verified"] and unchanged["brightnessPercent"] == 44
