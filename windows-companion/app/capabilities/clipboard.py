from __future__ import annotations

import asyncio
import re
import sys
import time
from contextlib import contextmanager
from typing import Any

from ..security import SecurityError, SecurityKernel


_CREDENTIAL = re.compile(
    r'\[(?:private|local-only|confidential|secret)\]|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|'
    r'\b(?:Bearer\s+\S{12,}|(?:password|passphrase|secret|api[_ -]?key|access[_ -]?token|auth[_ -]?token)\s*[:=]\s*\S{3,})|'
    r'\b(?:gh[oprsu]_|xox[baprs]-|AKIA)[\w-]{12,}|://[^\s:@/]+:[^\s@/]+@', re.IGNORECASE,
)


def _contains_credential(text: str) -> bool:
    return bool(_CREDENTIAL.search(text) or SecurityKernel.redact_sensitive_text(text) != text)


@contextmanager
def _open_clipboard(owner: int = 0):
    if sys.platform != 'win32':
        raise SecurityError('WINDOWS_REQUIRED', 'Clipboard access requires Windows.', 501)
    import pywintypes
    import win32clipboard as clipboard

    for attempt in range(4):
        try:
            clipboard.OpenClipboard(owner)
            break
        except pywintypes.error as exc:
            if attempt == 3:
                raise SecurityError('CLIPBOARD_BUSY', 'Another application is using the clipboard. Try again.', 409) from exc
            time.sleep(0.025)
    try:
        yield clipboard
    finally:
        clipboard.CloseClipboard()


async def handle_clipboard_read(args: dict[str, Any]) -> dict[str, Any]:
    def read():
        with _open_clipboard() as clipboard:
            types = [label for code, label in ((13, 'text'), (15, 'files'), (8, 'image'), (2, 'image'))
                     if clipboard.IsClipboardFormatAvailable(code)]
            result: dict[str, Any] = {'verified': True, 'types': list(dict.fromkeys(types))}
            if args.get('formatsOnly') or 'text' not in types:
                return result
            text = clipboard.GetClipboardData(13)
            if _contains_credential(text):
                raise SecurityError('CLIPBOARD_SENSITIVE', 'Clipboard text contains detected private information or credentials.', 403)
            return {**result, 'clipboardText': text[:16000], 'truncated': len(text) > 16000}

    return await asyncio.to_thread(read)


async def handle_clipboard_write(args: dict[str, Any]) -> dict[str, Any]:
    text = args['text']
    if '\0' in text or _contains_credential(text):
        raise SecurityError('CLIPBOARD_SENSITIVE', 'This text cannot be written through the assistant clipboard tool.', 403)

    def write():
        import pywintypes
        import win32gui

        owner = win32gui.CreateWindow('Static', '', 0, 0, 0, 0, 0, -3, 0, 0, None)  # HWND_MESSAGE
        try:
            with _open_clipboard(owner) as clipboard:
                clipboard.EmptyClipboard()
                clipboard.SetClipboardText(text, 13)
                verified = clipboard.GetClipboardData(13) == text
            return {'verified': verified, 'characters': len(text), 'types': ['text']}
        except pywintypes.error as exc:
            raise SecurityError('CLIPBOARD_WRITE_FAILED', 'Windows could not verify writing text to the clipboard.', 409) from exc
        finally:
            win32gui.DestroyWindow(owner)

    return await asyncio.to_thread(write)
