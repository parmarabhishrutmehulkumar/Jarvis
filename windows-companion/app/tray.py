from __future__ import annotations

import asyncio
import importlib.util
import threading
import time
import webbrowser
from typing import Any, Callable, Optional

from .lifecycle import CompanionLifecycleService


def _create_monochrome_orb_icon() -> Any:
    from PIL import Image, ImageDraw  # type: ignore

    size = 64
    img = Image.new("RGBA", (size, size), (0, 0, 0, 255))
    draw = ImageDraw.Draw(img)
    # Minimal silver monochrome rings reflecting PROJECT X orb aesthetic
    draw.ellipse((6, 6, size - 6, size - 6), outline=(225, 225, 232, 255), width=3)
    draw.ellipse((18, 18, size - 18, size - 18), outline=(170, 170, 182, 255), width=2)
    draw.ellipse((28, 28, size - 28, size - 28), fill=(255, 255, 255, 255))
    return img


class CompanionSystemTray:
    """Lightweight Windows System Tray integration (activate, standby, mute, pause, settings, restart, exit)."""

    def __init__(
        self,
        *,
        lifecycle: CompanionLifecycleService,
        app_url: str = "http://127.0.0.1:3000",
        loop: Optional[asyncio.AbstractEventLoop] = None,
        on_restart: Optional[Callable[[], None]] = None,
        on_exit: Optional[Callable[[], None]] = None,
    ) -> None:
        self.lifecycle = lifecycle
        self.app_url = app_url.rstrip("/")
        self.loop = loop
        self.on_restart = on_restart
        self.on_exit = on_exit
        self._icon: Any = None
        self._thread: Optional[threading.Thread] = None
        self._available = (
            importlib.util.find_spec("pystray") is not None
            and importlib.util.find_spec("PIL") is not None
        )

    @property
    def available(self) -> bool:
        return self._available

    def _run_action(self, action: str, payload: Optional[dict[str, Any]] = None) -> None:
        if self.loop and self.loop.is_running():
            asyncio.run_coroutine_threadsafe(
                self.lifecycle.handle_command(action, payload or {}),
                self.loop,
            )

    def start(self) -> bool:
        if not self._available:
            return False
        if self._thread and self._thread.is_alive():
            return True

        try:
            import pystray  # type: ignore

            image = _create_monochrome_orb_icon()

            def on_activate(_icon: Any, _item: Any) -> None:
                self._run_action("activate", {"source": "tray"})
                try:
                    webbrowser.open(self.app_url)
                except Exception:
                    pass

            def on_standby(_icon: Any, _item: Any) -> None:
                self._run_action("standby", {"reason": "manual", "handBackMic": True})

            def on_toggle_mute(_icon: Any, _item: Any) -> None:
                muted = bool(self.lifecycle.get_status().get("muted", False))
                self._run_action("unmute" if muted else "mute")

            def on_toggle_pause(_icon: Any, _item: Any) -> None:
                paused = bool(self.lifecycle.get_status().get("paused", False))
                self._run_action("resume" if paused else "pause")

            def on_open_settings(_icon: Any, _item: Any) -> None:
                try:
                    webbrowser.open(f"{self.app_url}/#settings")
                except Exception:
                    pass

            def on_restart_click(_icon: Any, _item: Any) -> None:
                self._run_action("restart")
                if self.on_restart:
                    self.on_restart()

            def on_exit_click(icon: Any, _item: Any) -> None:
                try:
                    icon.stop()
                except Exception:
                    pass
                if self.on_exit:
                    self.on_exit()

            menu = pystray.Menu(
                pystray.MenuItem('Activate ("Hey Jarvis")', on_activate, default=True),
                pystray.MenuItem("Return to Standby", on_standby),
                pystray.MenuItem(
                    "Mute Microphone",
                    on_toggle_mute,
                    checked=lambda _item: bool(self.lifecycle.get_status().get("muted", False)),
                ),
                pystray.MenuItem(
                    "Pause Wake-Word",
                    on_toggle_pause,
                    checked=lambda _item: bool(self.lifecycle.get_status().get("paused", False)),
                ),
                pystray.Menu.SEPARATOR,
                pystray.MenuItem("Open Settings", on_open_settings),
                pystray.MenuItem("Restart Companion", on_restart_click),
                pystray.MenuItem("Exit PROJECT X Companion", on_exit_click),
            )

            self._icon = pystray.Icon(
                "project_x_companion",
                image,
                "PROJECT X — Always-Available Assistant",
                menu,
            )

            self._thread = threading.Thread(
                target=self._icon.run,
                name="projectx-system-tray",
                daemon=True,
            )
            self._thread.start()
            # Brief yield so immediate startup failures don't mask return value
            time.sleep(0.05)
            return True
        except Exception:
            self._icon = None
            return False

    def stop(self) -> None:
        if self._icon is not None:
            try:
                self._icon.stop()
            except Exception:
                pass
            self._icon = None
