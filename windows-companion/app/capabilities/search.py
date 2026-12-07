from __future__ import annotations

import asyncio
import os
import stat
import sys
import time
from collections import deque
from pathlib import Path
from threading import Event
from typing import Any, Iterator

from ..security import FILE_ATTRIBUTE_REPARSE_POINT, SecurityError, SecurityKernel


def _index_paths(root: Path, query: str, extension: str, limit: int) -> list[Path] | None:
    if sys.platform != "win32":
        return None
    try:
        import pythoncom
        from win32com.client import Dispatch
    except ImportError:
        return None

    def literal(value: str) -> str:
        return "'" + value.replace("'", "''") + "'"

    scope = literal("file:" + root.as_posix())
    conditions = [f"SCOPE={scope}"]
    if query and not any(char in query for char in "%_[]"):
        conditions.append("System.FileName LIKE " + literal(f"%{query}%"))
    if extension:
        conditions.append("System.FileExtension=" + literal(extension))
    sql = f"SELECT TOP {limit} System.ItemPathDisplay FROM SystemIndex WHERE " + " AND ".join(conditions)
    pythoncom.CoInitialize()
    connection = rows = None
    try:
        connection = Dispatch("ADODB.Connection")
        connection.ConnectionTimeout = 2
        connection.CommandTimeout = 2
        connection.Open("Provider=Search.CollatorDSO.1;Extended Properties='Application=Windows';")
        rows, _ = connection.Execute(sql)
        paths = []
        while not rows.EOF and len(paths) < limit:
            value = rows.Fields.Item(0).Value
            if value:
                paths.append(Path(value))
            rows.MoveNext()
        return paths
    except pythoncom.com_error:
        return None
    finally:
        if rows is not None and rows.State:
            rows.Close()
        if connection is not None and connection.State:
            connection.Close()
        pythoncom.CoUninitialize()


def _walk(root: Path, max_depth: int, issues: dict[str, int]) -> Iterator[Path | None]:
    pending = deque([(root, 0)])
    while pending:
        folder, depth = pending.popleft()
        try:
            SecurityKernel._validate_path_components(folder)
            with os.scandir(folder) as entries:
                for entry in entries:
                    path = Path(entry.path)
                    try:
                        info = entry.stat(follow_symlinks=False)
                    except OSError:
                        issues["skipped"] += 1
                        yield None
                        continue
                    if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & FILE_ATTRIBUTE_REPARSE_POINT:
                        yield None
                        continue
                    if stat.S_ISDIR(info.st_mode):
                        if depth < max_depth:
                            pending.append((path, depth + 1))
                        else:
                            issues["depthLimited"] += 1
                    yield path
        except (OSError, SecurityError):
            issues["skipped"] += 1
            yield None


async def handle_search_files(args: dict[str, Any], security: SecurityKernel) -> dict[str, Any]:
    selected = args.get("path")
    if selected:
        roots = [security.resolve_confined_path(selected, allow_executable_target=True)]
        if not roots[0][0].is_dir():
            raise SecurityError("FOLDER_NOT_FOUND", "The requested search root does not exist.", 404)
    else:
        by_path = {path: key for key, path in security.authorized_roots().items()}
        roots = list(by_path.items())
    if not roots:
        raise SecurityError("PATH_OUTSIDE_SANDBOX", "No local folder is authorized.")

    query = (args.get("query") or "").strip().casefold()
    extension = (args.get("extension") or "").strip().casefold()
    if extension and not extension.startswith("."):
        extension = "." + extension
    limit = args.get("limit", 40)
    depth = args.get("maxDepth") or 5
    stopped = Event()

    def scan() -> dict[str, Any]:
        matches: dict[Path, dict[str, Any]] = {}
        issues = {"skipped": 0, "depthLimited": 0}
        indexed = []
        deadline = time.monotonic() + 7
        index_deadline = time.monotonic() + 2
        checked = 0
        usable = []

        def collect(root: Path, candidate: Path, *, indexed_result: bool = False) -> None:
            if candidate in matches or not candidate.is_relative_to(root) or candidate == root:
                return
            relative = candidate.relative_to(root)
            if indexed_result and args.get("maxDepth") is not None and len(relative.parts) > depth + 1:
                return
            if query and query not in str(relative).casefold():
                return
            if extension and candidate.suffix.casefold() != extension:
                return
            try:
                resolved, key = security.resolve_confined_path(str(candidate), allow_executable_target=True)
                info = resolved.stat()
            except (OSError, SecurityError):
                issues["skipped"] += 1
                return
            folder = stat.S_ISDIR(info.st_mode)
            if folder and extension:
                return
            matches[resolved] = {
                "name": resolved.name, "kind": "folder" if folder else "file",
                "path": str(resolved), "rootKey": key, "relativePath": relative.as_posix(),
                **({} if folder else {"sizeBytes": info.st_size, "modifiedAt": int(info.st_mtime * 1000)}),
            }

        for root, key in roots:
            if stopped.is_set():
                break
            try:
                security.resolve_confined_path(str(root), allow_executable_target=True)
                security._validate_path_components(root)
                if not root.is_dir():
                    issues["skipped"] += 1
                    continue
            except (OSError, SecurityError):
                issues["skipped"] += 1
                continue
            usable.append((root, key))
            if len(matches) >= limit or time.monotonic() >= index_deadline:
                continue
            paths = _index_paths(root, query, extension, min(limit * 4, 800))
            if paths is None:
                continue
            indexed.append(str(root))
            for candidate in paths:
                collect(root, candidate, indexed_result=True)
                if len(matches) >= limit or stopped.is_set():
                    break

        walkers = deque((root, _walk(root, depth, issues)) for root, _ in usable)
        try:
            while (walkers and not stopped.is_set() and len(matches) < limit
                   and checked < 40_000 and time.monotonic() < deadline):
                root, walker = walkers.popleft()
                try:
                    candidate = next(walker)
                except StopIteration:
                    continue
                walkers.append((root, walker))
                checked += 1
                if candidate is not None:
                    collect(root, candidate)
        finally:
            incomplete = bool(walkers) or bool(issues["depthLimited"]) or bool(issues["skipped"])
            for _, walker in walkers:
                walker.close()

        # A revoked scope cannot contribute results collected earlier in the same search.
        for candidate in list(matches):
            try:
                security.resolve_confined_path(str(candidate), allow_executable_target=True)
            except SecurityError:
                del matches[candidate]
                incomplete = True
        return {
            "verified": bool(usable),
            "searchRoot": str(roots[0][0]) if selected else "Authorized folders and drives",
            "rootKey": roots[0][1] if selected else "all",
            "searchedRoots": [str(root) for root, _ in usable],
            "indexedRoots": indexed,
            "fallbackEntriesChecked": checked,
            "skippedEntries": issues["skipped"],
            "partial": incomplete,
            "totalMatches": len(matches),
            "matches": list(matches.values()),
        }

    try:
        return await asyncio.to_thread(scan)
    finally:
        stopped.set()
