from __future__ import annotations

import asyncio
import sys
import urllib.parse
import webbrowser
from typing import Any, Dict

from ..security import SecurityError, SecurityKernel


async def handle_open_website(args: Dict[str, Any], security: SecurityKernel) -> Dict[str, Any]:
    safe_url = security.validate_website_url(args["url"])
    domain = urllib.parse.urlparse(safe_url).hostname or ""

    if sys.platform != "win32":
        raise SecurityError(
            "WINDOWS_REQUIRED",
            f"Browser launch is disabled on non-Windows host ({sys.platform}); validated URL: {safe_url}",
            501,
        )

    opened = await asyncio.to_thread(webbrowser.open, safe_url, 2)
    return {
        "opened": bool(opened),
        "verified": bool(opened),
        "url": safe_url,
        "domain": domain,
    }
