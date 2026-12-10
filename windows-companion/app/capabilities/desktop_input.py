import asyncio
import time
from threading import Lock

from ..security import require_active_execution

_desktop_lock = Lock()


async def desktop_to_thread(run, *args):
    def serialized():
        while not _desktop_lock.acquire(timeout=0.05):
            require_active_execution()
        try:
            require_active_execution()
            return run(*args)
        finally:
            _desktop_lock.release()

    return await asyncio.to_thread(serialized)


def cancellable_delay(seconds):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        require_active_execution()
        time.sleep(min(0.01, max(0, deadline - time.monotonic())))
