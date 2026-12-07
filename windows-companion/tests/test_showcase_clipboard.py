import asyncio
from contextlib import nullcontext
from unittest.mock import Mock, patch

import pytest

from app.capabilities import clipboard
from app.security import SecurityError


def test_format_inspection_does_not_read_clipboard_contents():
    provider = Mock(IsClipboardFormatAvailable=lambda code: code in (13, 2, 8))
    with patch.object(clipboard, '_open_clipboard', return_value=nullcontext(provider)):
        result = asyncio.run(clipboard.handle_clipboard_read({'formatsOnly': True}))
    assert result == {'verified': True, 'types': ['text', 'image']}
    provider.GetClipboardData.assert_not_called()


def test_credential_fixture_is_not_returned_or_written():
    text = 'token output: Bearer ' + 'x' * 24
    provider = Mock(IsClipboardFormatAvailable=lambda code: code == 13, GetClipboardData=Mock(return_value=text))
    with patch.object(clipboard, '_open_clipboard', return_value=nullcontext(provider)):
        with pytest.raises(SecurityError, match='credentials'):
            asyncio.run(clipboard.handle_clipboard_read({}))
        with pytest.raises(SecurityError):
            asyncio.run(clipboard.handle_clipboard_write({'text': text}))
    provider.EmptyClipboard.assert_not_called()
