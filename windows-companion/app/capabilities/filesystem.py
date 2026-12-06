from __future__ import annotations

import asyncio
import os
import subprocess
import sys
from pathlib import Path
from typing import Any, Dict, List

from ..security import BLOCKED_EXEC_EXTENSIONS, SecurityError, SecurityKernel


async def handle_list_folder(args: Dict[str, Any], security: SecurityKernel) -> Dict[str, Any]:
    resolved_dir, root_key = security.resolve_confined_path(
        args.get("path", "Desktop"),
        default_root_key="desktop",
        allow_executable_target=True,
    )
    limit = int(args.get("limit", 100))

    if not resolved_dir.exists():
        raise SecurityError("FOLDER_NOT_FOUND", f"Folder '{resolved_dir}' does not exist.", 404)
    if not resolved_dir.is_dir():
        raise SecurityError("NOT_A_FOLDER", f"Path '{resolved_dir}' is not a directory.", 400)

    def _scan() -> Dict[str, Any]:
        entries: List[Dict[str, Any]] = []
        with os.scandir(resolved_dir) as it:
            for item in it:
                item_path = Path(item.path)
                if security._is_reparse_point_or_symlink(item_path):
                    continue
                try:
                    stat_res = item.stat(follow_symlinks=False)
                    entries.append(
                        {
                            "name": item.name,
                            "kind": "folder" if item.is_dir(follow_symlinks=False) else "file",
                            "sizeBytes": 0 if item.is_dir(follow_symlinks=False) else int(stat_res.st_size),
                            "modifiedAt": int(stat_res.st_mtime * 1000),
                        }
                    )
                except OSError:
                    continue
        entries.sort(key=lambda e: (0 if e["kind"] == "folder" else 1, e["name"].lower()))
        return {
            "verified": True,
            "path": str(resolved_dir),
            "rootKey": root_key,
            "totalEntries": len(entries),
            "entries": entries[:limit],
        }

    return await asyncio.to_thread(_scan)


async def handle_create_folder(args: Dict[str, Any], security: SecurityKernel) -> Dict[str, Any]:
    folder_name = security.validate_folder_name(args["folderName"])
    parent_path, root_key = security.resolve_confined_path(
        args.get("parentPath", "Desktop"),
        default_root_key="desktop",
        allow_executable_target=True,
    )

    if not parent_path.exists():
        raise SecurityError("PARENT_FOLDER_NOT_FOUND", f"Parent folder '{parent_path}' does not exist.", 404)
    if not parent_path.is_dir():
        raise SecurityError("NOT_A_FOLDER", f"Parent path '{parent_path}' is not a directory.", 400)

    target_dir = parent_path / folder_name
    # Double-check resolved destination confinement
    confined_target, matched_key = security.resolve_confined_path(
        str(target_dir),
        default_root_key=root_key,
        allow_executable_target=True,
    )

    def _create_and_verify() -> Dict[str, Any]:
        already_existed = confined_target.exists()
        if already_existed and not confined_target.is_dir():
            raise SecurityError(
                "PATH_CONFLICT",
                f"A non-folder file already exists at '{confined_target}'.",
                409,
            )
        confined_target.mkdir(parents=False, exist_ok=True)
        verified = confined_target.is_dir() and not security._is_reparse_point_or_symlink(confined_target)
        return {
            "created": True,
            "alreadyExisted": already_existed,
            "verified": verified,
            "folderName": folder_name,
            "path": str(confined_target),
            "rootKey": matched_key,
        }

    return await asyncio.to_thread(_create_and_verify)


async def handle_open_path(args: Dict[str, Any], security: SecurityKernel) -> Dict[str, Any]:
    resolved_target, root_key = security.resolve_confined_path(
        args["path"],
        default_root_key="desktop",
        allow_executable_target=False,
    )

    if not resolved_target.exists():
        raise SecurityError("PATH_NOT_FOUND", f"Target path '{resolved_target}' does not exist.", 404)

    is_dir = resolved_target.is_dir()
    if not is_dir and resolved_target.suffix.lower() in BLOCKED_EXEC_EXTENSIONS:
        raise SecurityError("EXECUTABLE_PATH_BLOCKED", "Opening executables or scripts directly is blocked.", 403)

    if sys.platform != "win32":
        raise SecurityError(
            "WINDOWS_REQUIRED",
            f"Opening local file/folder in Windows Explorer is disabled on non-Windows host ({sys.platform}).",
            501,
        )

    def _open() -> Dict[str, Any]:
        pid = None
        if is_dir:
            proc = subprocess.Popen(["explorer.exe", str(resolved_target)], shell=False)
            pid = proc.pid
        else:
            os.startfile(str(resolved_target))  # noqa: S606 - strictly confined & non-executable
        return {
            "opened": True,
            "verified": resolved_target.exists(),
            "kind": "folder" if is_dir else "file",
            "path": str(resolved_target),
            "rootKey": root_key,
            "pid": pid,
        }

    return await asyncio.to_thread(_open)
