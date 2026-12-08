"""Overlapped Windows directory notifications. No worker is needed per root."""

from pathlib import Path


class DirectoryWatcher:
    def __init__(self, root: Path) -> None:
        import pywintypes
        import win32event
        import win32file

        self.root = root
        self._file = win32file
        self._event = win32event
        self._overlapped = pywintypes.OVERLAPPED()
        self._overlapped.hEvent = win32event.CreateEvent(None, True, False, None)
        self._buffer = win32file.AllocateReadBuffer(32 * 1024)
        self._handle = win32file.CreateFile(str(root), 1, 7, None, 3, 0x42000000, None)
        try:
            self._arm()
        except OSError:
            self.close()
            raise

    def _arm(self) -> None:
        self._event.ResetEvent(self._overlapped.hEvent)
        # File and directory names, attributes, size and last write.
        self._file.ReadDirectoryChangesW(self._handle, self._buffer, True, 0x1F, self._overlapped)

    def poll(self) -> set[Path] | None:
        if self._event.WaitForSingleObject(self._overlapped.hEvent, 0) != 0:
            return set()
        size = self._file.GetOverlappedResult(self._handle, self._overlapped, False)
        events = self._file.FILE_NOTIFY_INFORMATION(self._buffer, size) if size else []
        self._arm()
        if not events or len(events) > 256:
            return None
        return {self.root / name for _, name in events}

    def close(self) -> None:
        try:
            self._file.CancelIo(self._handle)
        finally:
            self._handle.Close()
            self._overlapped.hEvent.Close()
