from __future__ import annotations

import asyncio
import os
import sqlite3
import stat
import sys
import time
from collections import deque
from pathlib import Path
from threading import Event
from typing import Any, Iterator

from ..security import FILE_ATTRIBUTE_REPARSE_POINT, SecurityError, SecurityKernel
from ..windows_storage import volume_id, volume_key
from .file_catalog import FileCatalog, PROJECT_MARKERS, category_for, match_rank
from .file_objects import OFFLINE_ATTRIBUTES, normalized, path_key, scoped_object
from .digup import DigUpProvider, DigUpUnavailable


digup_provider = DigUpProvider()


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


def _walk(root: Path, max_depth: int, issues: dict[str, int],
          security: SecurityKernel) -> Iterator[Path | None]:
    pending = deque([(root, 0)])
    while pending:
        folder, depth = pending.popleft()
        try:
            scoped_object(security, folder, require_local_data=True)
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
                        if getattr(info, "st_file_attributes", 0) & OFFLINE_ATTRIBUTES:
                            issues["offline"] += 1
                        elif depth < max_depth:
                            pending.append((path, depth + 1))
                        else:
                            issues["depthLimited"] += 1
                    yield path
        except SecurityError as exc:
            if exc.code not in {"SENSITIVE_FILE_BLOCKED", "REPARSE_BLOCKED"}:
                issues["skipped"] += 1
            yield None
        except OSError:
            issues["skipped"] += 1
            yield None


async def handle_search_files(args: dict[str, Any], security: SecurityKernel,
                              catalog: FileCatalog | None = None,
                              provider: DigUpProvider | None = None) -> dict[str, Any]:
    selected = args.get("path")
    selection = None
    if args.get("reference"):
        if catalog is None or selected:
            raise SecurityError("INVALID_ARGUMENTS", "Use a directory reference or a path.", 400)
        selection = catalog.references.resolve(args["reference"], args.get("ordinal"))
        selected = str(selection.path)
    all_roots = security.authorized_roots()
    policy_generation = security.filesystem_policy_generation
    scope = args.get("scope")
    if scope and scope not in all_roots:
        raise SecurityError("UNKNOWN_SCOPE", "The selected scope is not authorized.", 403)
    if selected:
        item = scoped_object(security, selected, require_local_data=True)
        if not item.directory:
            raise SecurityError("NOT_A_FOLDER", "Select a directory to search.", 400)
        roots = [item.path]
    else:
        roots = list(dict.fromkeys([all_roots[scope]] if scope else all_roots.values()))
    if not roots:
        raise SecurityError("PATH_OUTSIDE_SANDBOX", "No local folder is authorized.")

    query = normalized((args.get("query") or "").strip())
    extension = normalized((args.get("extension") or "").strip().lstrip("."))
    extension = "." + extension if extension else ""
    match = args.get("match") or "partial"
    limit = args.get("limit", 40)
    offset = args.get("offset") or 0
    depth = args.get("maxDepth")
    stopped = Event()

    def passes_metadata(obj, facts):
        for field in ("kind", "category", "availability"):
            if args.get(field) and args[field] != facts[field]:
                return False
        for lower, upper, field in (("minSize", "maxSize", "sizeBytes"),
                                    ("createdAfter", "createdBefore", "createdAt"),
                                    ("modifiedAfter", "modifiedBefore", "modifiedAt")):
            value = facts[field]
            if args.get(lower) is not None and (value is None or value < args[lower]):
                return False
            if args.get(upper) is not None and (value is None or value > args[upper]):
                return False
        return (not args.get("attributes") or obj.attributes & args["attributes"] == args["attributes"]) and (
            not args.get("projectMarkers") or normalized(obj.path.name) in PROJECT_MARKERS)

    def allowed_content_file(path):
        if security.filesystem_policy_generation != policy_generation:
            return None
        root = next((root for root in roots if path != root and path.is_relative_to(root)), None)
        if root is None:
            return None
        relative = path.relative_to(root)
        if (depth is not None and len(relative.parts) > depth + 1
                or args.get("directChildren") and len(relative.parts) != 1
                or extension and normalized(path.suffix) != extension):
            return None
        if query and args.get("strategy") != "combined" and not match_rank(
                query, match, normalized(path.name), normalized(relative.as_posix())):
            return None
        try:
            obj = scoped_object(security, path, allow_executable=False, require_local_data=True)
        except (SecurityError, OSError):
            return None
        if obj.directory or scope and obj.scope != scope or args.get("volume") and (
                volume_key(volume_id(obj.path)) != args["volume"]):
            return None
        facts = {**obj.metadata(), "category": category_for(obj)}
        return obj if passes_metadata(obj, facts) else None

    def scan() -> dict[str, Any]:
        matches = {}
        issues = {"skipped": 0, "depthLimited": 0, "offline": 0}
        coverage = {}
        indexed = []
        usable = []
        checked = 0
        directory_groups = {}
        deadline = time.monotonic() + 7
        index_deadline = time.monotonic() + 2
        catalog_limited = False
        catalog_scopes: set[Path] = set()
        requested_volume = args.get("volume")
        seen_candidates = set()

        def collect(root: Path, candidate: Path, provider: str) -> None:
            key = path_key(candidate)
            if key in seen_candidates or not candidate.is_relative_to(root) or candidate == root:
                return
            relative = candidate.relative_to(root)
            if depth is not None and len(relative.parts) > depth + 1:
                return
            if args.get("directChildren") and len(relative.parts) != 1:
                return
            rank = match_rank(query, match, normalized(candidate.name), normalized(relative.as_posix()))
            if not rank or extension and normalized(candidate.suffix) != extension:
                return
            try:
                obj = scoped_object(security, candidate)
            except SecurityError as exc:
                if exc.code not in {"SENSITIVE_FILE_BLOCKED", "REPARSE_BLOCKED"}:
                    issues["skipped"] += 1
                return
            if scope and obj.scope != scope:
                return
            if requested_volume and volume_key(volume_id(obj.path)) != requested_volume:
                return
            seen_candidates.add(key)
            facts = obj.metadata()
            facts["category"] = category_for(obj)
            if not passes_metadata(obj, facts):
                return
            matches[key] = (obj, {**facts, "relativePath": relative.as_posix(), "provider": provider,
                                  "matchRank": rank, "parent": str(obj.path.parent)})

        for root in roots:
            if stopped.is_set():
                break
            try:
                obj = scoped_object(security, root, require_local_data=True)
                if requested_volume and volume_key(volume_id(obj.path)) != requested_volume:
                    continue
                if selection and (obj.identity != selection.identity or obj.scope != selection.scope):
                    raise SecurityError("FILE_REFERENCE_STALE", "The selected search folder changed.", 409)
                if not obj.directory:
                    raise SecurityError("NOT_A_FOLDER", "Search root is not a directory.")
            except SecurityError as exc:
                coverage[str(root)] = {"state": "unavailable", "reason": exc.code}
                continue
            usable.append(root)
            coverage[str(root)] = {"state": "partial", "reason": "traversal_pending"}

        if catalog and usable:
            try:
                catalog_budget = min(max((offset + limit) * 4, 200), 2000)
                paths, catalog_limited = catalog.candidates(usable, args, catalog_budget)
                if not catalog_limited and not args.get("groupBy") and not args.get("projectMarkers"):
                    catalog_scopes = set(usable) & catalog.indexed_roots()
                for path in paths:
                    if stopped.is_set() or time.monotonic() >= deadline:
                        break
                    root = next((root for root in usable if path.is_relative_to(root) and path != root), None)
                    if root:
                        collect(root, path, "catalog")
            except (OSError, sqlite3.Error):
                catalog_limited = True

        if match in {"partial", "exact"}:
            for root in usable:
                if stopped.is_set() or time.monotonic() >= index_deadline:
                    break
                paths = _index_paths(root, query, extension, min(max(limit * 4, 80), 800))
                if paths is not None:
                    indexed.append(str(root))
                    for candidate in paths:
                        collect(root, candidate, "windows_search")

        maximum_depth = 0 if args.get("directChildren") else depth if depth is not None else 32767
        for root in catalog_scopes:
            coverage[str(root)] = {"state": "index_only", "reason": "watched_catalog_snapshot"}
        walkers = deque((root, _walk(root, maximum_depth, issues, security)) for root in usable if root not in catalog_scopes)
        try:
            while walkers and not stopped.is_set() and checked < 40_000 and time.monotonic() < deadline:
                root, walker = walkers.popleft()
                try:
                    candidate = next(walker)
                except StopIteration:
                    coverage[str(root)] = {"state": "searched"}
                    continue
                walkers.append((root, walker))
                checked += 1
                if candidate is not None:
                    collect(root, candidate, "traversal")
        finally:
            reason = "cancelled" if stopped.is_set() else "entry_budget" if checked >= 40_000 else "time_budget"
            for root, walker in walkers:
                coverage[str(root)] = {"state": "partial", "reason": reason}
                walker.close()

        if issues["skipped"] or issues["offline"]:
            for root in usable:
                if coverage[str(root)]["state"] == "searched":
                    coverage[str(root)] = {"state": "partial", "reason": "inaccessible_or_offline_entries"}
        # An explicit depth is part of the requested scope. There are no implicit depth limits.
        if not args.get("directChildren") and depth is None and issues["depthLimited"]:
            for root in usable:
                if coverage[str(root)]["state"] == "searched":
                    coverage[str(root)] = {"state": "partial", "reason": "depth_limit"}
        if requested_volume and not usable:
            coverage["Authorized volume"] = {"state": "unavailable", "reason": "no_matching_authorized_mount"}
        partial = any(value["state"] != "searched" for value in coverage.values()) or stopped.is_set()
        sort = args.get("sort") or "relevance"
        def sort_key(pair):
            obj, facts = pair
            primary = {"relevance": facts["matchRank"], "recent": facts["modifiedAt"],
                       "size": facts["sizeBytes"], "name": 0}[sort]
            return -primary, normalized(obj.path.name), path_key(obj.path)
        ordered = sorted(matches.values(), key=sort_key)
        page = []
        for original, facts in ordered[offset:offset + limit]:
            try:
                current = scoped_object(security, original.path)
            except SecurityError:
                partial = True
                continue
            if current.scope != original.scope or current.identity != original.identity:
                partial = True
                continue
            if catalog:
                facts["reference"] = catalog.references.issue(current)
                try:
                    facts["parentReference"] = catalog.references.issue(scoped_object(security, current.path.parent))
                except SecurityError:
                    pass
            page.append(facts)
        group = args.get("groupBy")
        if group:
            field = {"category": "category", "extension": "extension", "parent": "parent", "scope": "rootKey"}[group]
            for _, facts in ordered:
                name = facts[field]
                directory_groups[name] = directory_groups.get(name, 0) + 1
        # Drop the buffered result set if its authorization was revoked while we were collecting it.
        if security.authorized_roots() != all_roots or security.filesystem_policy_generation != policy_generation:
            raise SecurityError("SEARCH_SCOPE_CHANGED", "Folder access changed during search. Search again.", 409)
        return {
            "verified": bool(usable), "outcome": "partial" if partial else "observed",
            "searchRoot": str(roots[0]) if selected else "Authorized folders and drives",
            "rootKey": scope or "all", "searchedRoots": [str(root) for root in usable],
            "indexedRoots": indexed, "fallbackEntriesChecked": checked, "skippedEntries": issues["skipped"],
            "partial": partial, "coverage": [{"scopePath": path, **info} for path, info in coverage.items()],
            "catalogLimited": catalog_limited, "totalMatches": len(page), "observedMatchCount": len(ordered),
            "resultOffset": offset,
            "completeMatchCount": None if partial else len(ordered),
            "nextOffset": offset + limit if offset + limit < len(ordered) and offset + limit <= 10000 else None,
            "collection": catalog.references.collection([entry.get("reference") for entry in page]) if catalog else None,
            "groups": [{"label": key, "observedCount": count} for key, count in
                       sorted(directory_groups.items(), key=lambda item: (-item[1], normalized(item[0])))[:limit]],
            "matches": page,
        }

    try:
        strategy = args.get("strategy") or "metadata"
        if strategy == "metadata":
            return await asyncio.to_thread(scan)
        if selection and not allowed_search_selection(security, selection):
            raise SecurityError("FILE_REFERENCE_STALE", "The selected search folder changed.", 409)
        try:
            hits, coverage = await (provider or digup_provider).search(args, roots, allowed_content_file)
        except DigUpUnavailable as exc:
            hits, coverage = [], {"provider": "digup", "state": "unavailable", "reason": str(exc)}
        if strategy == "combined" or coverage["state"] == "unavailable":
            # Fall back to names, never present native filename matches as content matches.
            native_args = {**args, "strategy": "metadata", "query": args.get("query") or args["contentQuery"],
                           **({"match": "tokens"} if not args.get("query") else {}),
                           "offset": 0, "limit": min(200, limit + offset)}
            native = await handle_search_files(native_args, security, catalog)
        else:
            native = {"verified": True, "coverage": [], "matches": [], "groups": []}

        def finish_content():
            content = []
            for hit in hits:
                obj = allowed_content_file(Path(hit["path"]))
                if not obj:
                    continue
                if (obj.identity != hit.get("_verifiedIdentity") or obj.info.st_size != hit.get("size")
                        or obj.info.st_mtime_ns != hit.get("_verifiedMtime")):
                    continue
                item = {**obj.metadata(), "category": category_for(obj), "provider": "digup",
                        "parent": str(obj.path.parent)}
                evidence = {"mediaKind": hit.get("kind"), "segmentKind": hit.get("segment")}
                for source, target in (("score", "score"), ("z", "semanticZ"), ("cosine", "cosine"), ("keyword_rank", "keywordRank"),
                                       ("loc", "location"), ("loc_end", "locationEnd"), ("focus", "focusLine")):
                    if isinstance(hit.get(source), (int, float)):
                        evidence[target] = hit[source]
                if args.get("includePassages") and isinstance(hit.get("excerpt"), str):
                    evidence["passage"] = security.redact_sensitive_text(hit["excerpt"])[:1600]
                item["retrievalEvidence"] = evidence
                if catalog:
                    item["reference"] = catalog.references.issue(obj)
                content.append(item)
            # Keep DigUp's relevance order, with native-only matches following it.
            merged = {path_key(Path(item["path"])): item for item in content}
            for item in native["matches"]:
                merged.setdefault(path_key(Path(item["path"])), item)
            ordered = list(merged.values())
            sort = args.get("sort")
            if sort and sort != "relevance":
                field = {"name": "name", "recent": "modifiedAt", "size": "sizeBytes"}[sort]
                ordered.sort(key=lambda item: normalized(item[field]) if field == "name" else -item[field])
            page = ordered[offset:offset + limit]
            groups = {}
            if args.get("groupBy"):
                field = {"category": "category", "extension": "extension", "parent": "parent",
                         "scope": "rootKey"}[args["groupBy"]]
                for item in ordered:
                    label = item[field]
                    groups[label] = groups.get(label, 0) + 1
            if security.authorized_roots() != all_roots or security.filesystem_policy_generation != policy_generation:
                raise SecurityError("SEARCH_SCOPE_CHANGED", "Folder access changed during search. Search again.", 409)
            return {**native, "outcome": "partial", "partial": True, "strategy": strategy, "retrieval": coverage,
                    "coverage": [*native.get("coverage", []), coverage], "matches": page, "totalMatches": len(page),
                    "observedMatchCount": len(ordered), "resultOffset": offset, "completeMatchCount": None,
                    "nextOffset": offset + limit if offset + limit < len(ordered) else None,
                    "groups": [{"label": label, "observedCount": count} for label, count in sorted(
                        groups.items(), key=lambda group: (-group[1], normalized(group[0])))[:limit]],
                    "collection": catalog.references.collection([item.get("reference") for item in page]) if catalog else None}

        return await asyncio.to_thread(finish_content)
    finally:
        stopped.set()


def allowed_search_selection(security: SecurityKernel, selection) -> bool:
    current = scoped_object(security, selection.path, require_local_data=True)
    return current.directory and current.identity == selection.identity and current.scope == selection.scope
