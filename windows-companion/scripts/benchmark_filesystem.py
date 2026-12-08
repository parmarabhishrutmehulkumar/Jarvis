"""Measure the F1 worker against a temporary, generated Windows filesystem fixture."""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import platform
import sys
import tempfile
import time
from pathlib import Path

import psutil

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app.capabilities.file_catalog import FileCatalog
from app.capabilities.file_objects import file_session, scoped_object
from app.capabilities.search import handle_search_files
from app.config import CompanionConfig
from app.security import SecurityKernel


def main(count: int) -> None:
    with tempfile.TemporaryDirectory(prefix="ophion-f1-benchmark-") as path:
        base = Path(path).resolve()
        root = base / "catalog-source"
        root.mkdir()
        for index in range(count):
            folder = root / f"group-{index // 125:04d}"
            folder.mkdir(exist_ok=True)
            (folder / f"record-{index:07d}.fixture").touch()
        cfg = CompanionConfig("127.0.0.1", 8765, "isolated-benchmark", 60, [],
                              {"desktop": str(root)}, [], False, ":memory:", 120, 20)
        security = SecurityKernel(cfg)
        catalog = FileCatalog(security, str(base / "fixture.db"))
        process = psutil.Process()
        baseline = process.memory_info().rss
        peak = baseline
        started = time.perf_counter()
        cpu_before = sum(process.cpu_times()[:2])
        catalog.start()

        def until(predicate, seconds=90):
            nonlocal peak
            deadline = time.monotonic() + seconds
            while not predicate():
                peak = max(peak, process.memory_info().rss)
                if time.monotonic() >= deadline:
                    state = catalog.status()
                    raise RuntimeError(f"Fixture timed out in {state['scopes'][0]['state']}; worker={state['workerError']}.")
                time.sleep(0.025)

        marker = file_session.set("benchmark")
        try:
            until(lambda: catalog.status()["scopes"][0]["state"] == "indexed")
            discovery = time.perf_counter() - started
            cpu_seconds = sum(process.cpu_times()[:2]) - cpu_before
            query_times = []
            picked = None
            for index in range(10):
                started = time.perf_counter()
                query = asyncio.run(handle_search_files({"query": f"record-{index:07d}.fixture", "match": "exact",
                                                          "kind": "file", "maxSize": 10}, security, catalog))
                query_times.append((time.perf_counter() - started) * 1000)
                picked = query["matches"][0]["reference"]
            start = time.perf_counter()
            target = catalog.references.resolve(picked)
            resolve_ms = (time.perf_counter() - start) * 1000
            start = time.perf_counter()
            scoped_object(security, target.path)
            revalidate_ms = (time.perf_counter() - start) * 1000
            start = time.perf_counter()
            new_file = root / "notification.fixture"
            new_file.touch()
            until(lambda: new_file in catalog.candidates([root], {"match": "exact", "query": new_file.name}, 5)[0], 8)
            update_ms = (time.perf_counter() - start) * 1000
            catalog.control("desktop", "refresh")
            start = time.perf_counter()
            catalog.control("desktop", "cancel")
            cancel_ms = (time.perf_counter() - start) * 1000
            status = catalog.status()
            print(json.dumps({
                "platform": platform.platform(), "logicalCpus": os.cpu_count(),
                "machineRamGiB": round(psutil.virtual_memory().total / 1024**3, 2), "files": count,
                "initialDiscoverySeconds": round(discovery, 3), "indexCpuSeconds": round(cpu_seconds, 3),
                "indexPeakRssIncreaseMiB": round((peak - baseline) / 1024**2, 2),
                "processRssIncreaseMiB": round((process.memory_info().rss - baseline) / 1024**2, 2),
                "searchMs": [round(value, 2) for value in query_times],
                "resolveMs": round(resolve_ms, 2), "revalidateMs": round(revalidate_ms, 2),
                "incrementalUpdateMs": round(update_ms, 2), "cancelCallMs": round(cancel_ms, 2),
                "cancelState": status["scopes"][0]["state"], "catalogBytes": status["catalogBytes"],
                "nativeWatcher": status["scopes"][0]["watching"],
            }, indent=2))
        finally:
            file_session.reset(marker)
            catalog.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--files", type=int, default=1000)
    args = parser.parse_args()
    if not 10 <= args.files <= 20_000:
        parser.error("--files must be between 10 and 20000")
    main(args.files)
