from __future__ import annotations

import sys
import urllib.parse
from typing import Any, Dict

from ..security import SecurityError, SecurityKernel
from .desktop_input import desktop_to_thread


async def handle_open_website(args: Dict[str, Any], security: SecurityKernel) -> Dict[str, Any]:
    safe_url = security.validate_website_url(args["url"])
    domain = urllib.parse.urlparse(safe_url).hostname or ""

    if sys.platform != "win32":
        raise SecurityError(
            "WINDOWS_REQUIRED",
            f"Browser launch is disabled on non-Windows host ({sys.platform}); validated URL: {safe_url}",
            501,
        )

    from .shell_launch import open_shell_target
    outcome = await desktop_to_thread(open_shell_target, safe_url, args.get("mode", "foreground"))
    return {
        **outcome,
        "opened": outcome["dispatched"],
        "url": safe_url,
        "domain": domain,
    }
