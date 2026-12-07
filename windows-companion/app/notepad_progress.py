from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import os
import subprocess
import sys
import time
from pathlib import Path
from threading import Lock
from uuid import uuid4

from .security import SecurityError, SecurityKernel


class NotepadProgress:
    def __init__(self, directory: Path, security: SecurityKernel) -> None:
        self.directory = directory
        self.security = security
        self._lock = Lock()
        self._opened: dict[str, int] = {}

    def update(self, run_id: str, text: str) -> dict:
        with self._lock:
            if self.security.disabled or self.security.is_emergency_stop_active():
                raise SecurityError("EXECUTION_STOPPED", "OPHION is disabled or emergency stopped.")
            self.directory.mkdir(parents=True, exist_ok=True)
            self.security._validate_path_components(self.directory)
            target = self.directory / f"OPHION-progress-{run_id}.txt"
            self.security._validate_path_components(target, missing_allowed=True)
            previous = target.read_text(encoding="utf-8") if target.exists() else None
            text = self.security.redact_sensitive_text(text).replace("\r", "").strip() + "\n"
            temp = self.directory / (f".progress-{uuid4().hex}.tmp")
            try:
                with temp.open("x", encoding="utf-8") as stream:
                    stream.write(text)
                os.replace(temp, target)
            finally:
                temp.unlink(missing_ok=True)
            if sys.platform != "win32":
                return {"path": str(target), "mode": "file", "reason": "Windows Notepad is unavailable."}
            try:
                verified, restored = self._show(run_id, target, previous, text)
            except OSError:
                verified, restored = False, False
            return {"path": str(target), "mode": "notepad" if verified else "file", "targetRetained": restored}

    def _show(self, run_id: str, path: Path, previous: str | None, text: str) -> tuple[bool, bool]:
        try:
            import win32gui
            import win32process
            import psutil
        except ImportError:
            return False, True
        user32 = ctypes.WinDLL("user32", use_last_error=True)
        show_window = user32.ShowWindowAsync
        show_window.argtypes = [wt.HWND, ctypes.c_int]
        focus_window = user32.SetForegroundWindow
        focus_window.argtypes = [wt.HWND]

        def is_notepad(hwnd: int) -> bool:
            try:
                _, pid = win32process.GetWindowThreadProcessId(hwnd)
                return psutil.Process(pid).name().casefold() == "notepad.exe"
            except (OSError, psutil.Error):
                return False

        def owns_document(hwnd: int) -> bool:
            return (win32gui.IsWindow(hwnd) and is_notepad(hwnd)
                    and path.stem.casefold() in win32gui.GetWindowText(hwnd).casefold())

        def find_document() -> int:
            found: list[int] = []

            def collect(hwnd: int, _unused: object) -> None:
                if owns_document(hwnd):
                    found.append(hwnd)

            win32gui.EnumWindows(collect, None)
            return found[0] if len(found) == 1 else 0

        hwnd = self._opened.get(run_id)
        foreground = win32gui.GetForegroundWindow()
        launched = False
        restored = True
        if hwnd is None:
            hwnd = find_document()
            self._opened[run_id] = hwnd
            if not hwnd and not is_notepad(foreground):
                notepad = Path(os.environ["SystemRoot"]) / "System32" / "notepad.exe"
                startup = subprocess.STARTUPINFO()
                startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
                startup.wShowWindow = 4  # SW_SHOWNOACTIVATE
                subprocess.Popen([str(notepad), str(path)], startupinfo=startup, shell=False)
                launched = True
                deadline = time.monotonic() + 1.8
                while not hwnd and time.monotonic() < deadline and not self.security.disabled:
                    time.sleep(0.08)
                    hwnd = find_document()
                self._opened[run_id] = hwnd
        elif not hwnd:
            hwnd = find_document()
            self._opened[run_id] = hwnd

        if launched and hwnd and foreground:
            # Packaged Notepad can activate after its document window becomes enumerable.
            deadline = time.monotonic() + 0.6
            while time.monotonic() < deadline and not self.security.disabled:
                if win32gui.GetForegroundWindow() == hwnd and owns_document(hwnd):
                    show_window(hwnd, 6)  # SW_MINIMIZE activates the next top-level window.
                    if win32gui.IsWindow(foreground):
                        focus_window(foreground)
                time.sleep(0.06)
            restored = win32gui.GetForegroundWindow() == foreground
        if not hwnd or not owns_document(hwnd) or self.security.disabled:
            return False, restored

        editors: list[int] = []

        def collect_editor(control: int, _unused: object) -> None:
            if (win32gui.IsWindowVisible(control) and win32gui.GetClassName(control) in {"Edit", "RichEditD2DPT"}
                    and win32process.GetWindowThreadProcessId(control)[1] == win32process.GetWindowThreadProcessId(hwnd)[1]):
                editors.append(control)

        win32gui.EnumChildWindows(hwnd, collect_editor, None)
        if len(editors) != 1:
            return False, restored
        control = editors[0]
        send = user32.SendMessageTimeoutW
        send.argtypes = [wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM, wt.UINT, wt.UINT, ctypes.POINTER(ctypes.c_size_t)]
        send.restype = wt.LPARAM
        result = ctypes.c_size_t()

        def read() -> str | None:
            buffer = ctypes.create_unicode_buffer(12_000)
            if not send(control, 0x000D, len(buffer), ctypes.addressof(buffer), 0x0002, 250, ctypes.byref(result)):
                return None
            return buffer.value.replace("\r", "").rstrip("\n")

        current = read()
        if current == text.rstrip("\n"):
            return True, restored
        if (not previous or current != previous.rstrip("\n") or not owns_document(hwnd)
                or not win32gui.IsChild(hwnd, control) or self.security.disabled):
            return False, restored
        value = ctypes.create_unicode_buffer(text.replace("\n", "\r\n"))
        if not send(control, 0x000C, 0, ctypes.addressof(value), 0x0002, 250, ctypes.byref(result)):
            return False, restored
        return bool(result.value) and read() == text.rstrip("\n"), restored
