from __future__ import annotations

import asyncio
import os
import platform
import time
from typing import Any, Dict, List

from ..security import SecurityError

try:
    import psutil  # type: ignore
except ImportError:  # pragma: no cover
    psutil = None  # type: ignore


async def handle_system_metrics(args: Dict[str, Any]) -> Dict[str, Any]:
    if psutil is None:
        raise SecurityError("DEPENDENCY_MISSING", "psutil is required for system metrics.", 500)

    include_disks = bool(args.get("includeDisks", True))
    include_battery = bool(args.get("includeBattery", True))

    def _collect() -> Dict[str, Any]:
        cpu_percent = psutil.cpu_percent(interval=0.15)
        cpu_count_logical = psutil.cpu_count(logical=True) or 0
        cpu_count_physical = psutil.cpu_count(logical=False) or 0
        mem = psutil.virtual_memory()

        battery_info = None
        if include_battery and hasattr(psutil, "sensors_battery"):
            batt = psutil.sensors_battery()
            if batt is not None:
                battery_info = {
                    "percent": round(float(batt.percent), 1),
                    "powerPlugged": bool(batt.power_plugged),
                    "secsLeft": int(batt.secsleft) if batt.secsleft not in (-1, -2) else None,
                }

        disks: List[Dict[str, Any]] = []
        if include_disks:
            for part in psutil.disk_partitions(all=False):
                try:
                    usage = psutil.disk_usage(part.mountpoint)
                    disks.append(
                        {
                            "device": part.device,
                            "mountpoint": part.mountpoint,
                            "fsType": part.fstype,
                            "totalGb": round(usage.total / (1024**3), 2),
                            "usedGb": round(usage.used / (1024**3), 2),
                            "freeGb": round(usage.free / (1024**3), 2),
                            "percent": round(float(usage.percent), 1),
                        }
                    )
                except OSError:
                    continue

        uptime_seconds = max(0, int(time.time() - psutil.boot_time()))
        return {
            "verified": True,
            "platform": platform.system(),
            "release": platform.release(),
            "hostname": platform.node(),
            "cpu": {
                "percent": round(float(cpu_percent), 1),
                "logicalCores": cpu_count_logical,
                "physicalCores": cpu_count_physical,
            },
            "memory": {
                "totalGb": round(mem.total / (1024**3), 2),
                "usedGb": round(mem.used / (1024**3), 2),
                "availableGb": round(mem.available / (1024**3), 2),
                "percent": round(float(mem.percent), 1),
            },
            "battery": battery_info,
            "disks": disks[:12],
            "uptimeSeconds": uptime_seconds,
        }

    return await asyncio.to_thread(_collect)
