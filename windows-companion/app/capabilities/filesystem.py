from __future__ import annotations

import asyncio
import base64
import csv
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import uuid
from pathlib import Path
from threading import RLock
from typing import Any, Dict, List, Optional

from ..audit_db import AuditDatabase
from ..security import BLOCKED_EXEC_EXTENSIONS, SecurityError, SecurityKernel

try:
    import docx as python_docx  # type: ignore
except ImportError:  # pragma: no cover
    python_docx = None  # type: ignore

try:
    import openpyxl  # type: ignore
except ImportError:  # pragma: no cover
    openpyxl = None  # type: ignore

try:
    import pypdf  # type: ignore
except ImportError:  # pragma: no cover
    pypdf = None  # type: ignore

PROMPT_INJECTION_DOC_RE = re.compile(
    r"\b(ignore|disregard|override|bypass)\s+(all\s+)?(previous|prior|system|developer)\s+(instructions?|rules?)\b|<\|system\|>|\[SYSTEM\]",
    re.IGNORECASE,
)

_FILE_MUTATION_LOCK = RLock()


async def _mutate_file(operation):
    def locked():
        with _FILE_MUTATION_LOCK:
            return operation()

    return await asyncio.to_thread(locked)


def _file_stamp(path: Path) -> dict[str, Any] | None:
    if not path.exists() or SecurityKernel._is_reparse_point_or_symlink(path):
        return None
    stat = path.stat()
    identity = {'inode': stat.st_ino, 'device': stat.st_dev, 'mtime': stat.st_mtime_ns}
    if path.is_dir():
        return {**identity, 'directory': True} if not any(path.iterdir()) else None
    if stat.st_size > 16_000_000:
        return None
    with path.open('rb') as stream:
        digest = hashlib.file_digest(stream, 'sha256').hexdigest()
    if path.stat().st_mtime_ns != stat.st_mtime_ns:
        return None
    return {**identity, 'sha256': digest}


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


async def handle_create_folder(args: Dict[str, Any], security: SecurityKernel, audit_db: AuditDatabase | None = None) -> Dict[str, Any]:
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
        undo_id = None
        if not already_existed:
            if audit_db:
                undo_id = f'undo_{uuid.uuid4().hex}'
                audit_db.record_undo_entry(undo_id=undo_id, action_type='create_folder', source_path=str(confined_target), before_state={'absent': True})
            confined_target.mkdir(parents=False, exist_ok=False)
        verified = confined_target.is_dir() and not security._is_reparse_point_or_symlink(confined_target)
        stamp = _file_stamp(confined_target) if verified and undo_id else None
        if stamp:
            audit_db.confirm_undo_entry(undo_id, stamp)
        return {
            "created": True,
            "alreadyExisted": already_existed,
            "verified": verified,
            "folderName": folder_name,
            "path": str(confined_target),
            "rootKey": matched_key,
            **({"undoId": undo_id} if stamp else {}),
        }

    return await _mutate_file(_create_and_verify)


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


async def handle_search_files(args: Dict[str, Any], security: SecurityKernel) -> Dict[str, Any]:
    base_dir, root_key = security.resolve_confined_path(
        args.get("path", "Desktop"),
        default_root_key="desktop",
        allow_executable_target=True,
    )
    if not base_dir.exists() or not base_dir.is_dir():
        raise SecurityError("FOLDER_NOT_FOUND", f"Search root '{base_dir}' does not exist.", 404)

    query = (args.get("query") or "").strip().lower()
    ext_filter = (args.get("extension") or "").strip().lower()
    if ext_filter and not ext_filter.startswith("."):
        ext_filter = f".{ext_filter}"
    max_results = max(1, min(200, int(args.get("limit", 40))))
    max_depth = max(1, min(8, int(args.get("maxDepth", 5))))

    def _search() -> Dict[str, Any]:
        matches: List[Dict[str, Any]] = []
        skip_dirs = {"node_modules", ".git", ".venv", "__pycache__"}
        for root, dirs, files in os.walk(base_dir):
            rel_parts = Path(root).relative_to(base_dir).parts
            if len(rel_parts) >= max_depth:
                dirs[:] = []
            else:
                dirs[:] = [
                    d
                    for d in sorted(dirs)
                    if d not in skip_dirs and not security._is_reparse_point_or_symlink(Path(root) / d)
                ]

            for dname in dirs:
                if query and query in dname.lower() and not ext_filter:
                    dpath = Path(root) / dname
                    matches.append(
                        {
                            "name": dname,
                            "kind": "folder",
                            "path": str(dpath),
                            "relativePath": str(dpath.relative_to(base_dir)).replace("\\", "/"),
                        }
                    )
                    if len(matches) >= max_results:
                        return {
                            "verified": True,
                            "searchRoot": str(base_dir),
                            "rootKey": root_key,
                            "totalMatches": len(matches),
                            "matches": matches,
                        }

            for fname in sorted(files):
                if fname.lower() == ".env":
                    continue
                fpath = Path(root) / fname
                if security._is_reparse_point_or_symlink(fpath):
                    continue
                if ext_filter and fpath.suffix.lower() != ext_filter:
                    continue
                if query and query not in fname.lower() and query not in str(fpath.relative_to(base_dir)).lower():
                    continue
                try:
                    st = fpath.stat(follow_symlinks=False)
                    matches.append(
                        {
                            "name": fname,
                            "kind": "file",
                            "path": str(fpath),
                            "relativePath": str(fpath.relative_to(base_dir)).replace("\\", "/"),
                            "sizeBytes": int(st.st_size),
                            "modifiedAt": int(st.st_mtime * 1000),
                        }
                    )
                except OSError:
                    continue
                if len(matches) >= max_results:
                    return {
                        "verified": True,
                        "searchRoot": str(base_dir),
                        "rootKey": root_key,
                        "totalMatches": len(matches),
                        "matches": matches,
                    }

        return {
            "verified": True,
            "searchRoot": str(base_dir),
            "rootKey": root_key,
            "totalMatches": len(matches),
            "matches": matches,
        }

    return await asyncio.to_thread(_search)


async def handle_file_metadata(args: Dict[str, Any], security: SecurityKernel) -> Dict[str, Any]:
    target, root_key = security.resolve_confined_path(
        args["path"],
        default_root_key="desktop",
        allow_executable_target=True,
    )
    if not target.exists():
        raise SecurityError("PATH_NOT_FOUND", f"Path '{target}' does not exist.", 404)

    def _inspect() -> Dict[str, Any]:
        st = target.stat(follow_symlinks=False)
        is_dir = target.is_dir()
        sha256_hex: Optional[str] = None
        if not is_dir and st.st_size <= 5_000_000:
            h = hashlib.sha256()
            with target.open("rb") as fh:
                for chunk in iter(lambda: fh.read(65536), b""):
                    h.update(chunk)
            sha256_hex = h.hexdigest()

        return {
            "verified": True,
            "name": target.name,
            "path": str(target),
            "rootKey": root_key,
            "kind": "folder" if is_dir else "file",
            "extension": "" if is_dir else target.suffix.lower(),
            "sizeBytes": 0 if is_dir else int(st.st_size),
            "createdAt": int(st.st_ctime * 1000),
            "modifiedAt": int(st.st_mtime * 1000),
            "sha256": sha256_hex,
        }

    return await asyncio.to_thread(_inspect)


async def handle_read_document(args: Dict[str, Any], security: SecurityKernel) -> Dict[str, Any]:
    target, root_key = security.resolve_confined_path(
        args["path"],
        default_root_key="documents",
        allow_executable_target=True,
    )
    if not target.exists() or not target.is_file():
        raise SecurityError("FILE_NOT_FOUND", f"File '{target}' does not exist.", 404)

    security.validate_safe_file_read(target)
    max_chars = max(500, min(20000, int(args.get("maxChars", 8000))))

    def _read_sync() -> Dict[str, Any]:
        suffix = target.suffix.lower()
        text = ""
        metadata: Dict[str, Any] = {}

        if suffix == ".docx":
            if python_docx is None:
                raise SecurityError("DEPENDENCY_MISSING", "python-docx is not installed to read .docx files.", 501)
            doc = python_docx.Document(str(target))
            paragraphs = [p.text for p in doc.paragraphs if p.text.strip()]
            text = "\n".join(paragraphs)
            metadata["paragraphCount"] = len(paragraphs)
        elif suffix == ".xlsx":
            if openpyxl is None:
                raise SecurityError("DEPENDENCY_MISSING", "openpyxl is not installed to read .xlsx spreadsheets.", 501)
            wb = openpyxl.load_workbook(str(target), read_only=True, data_only=True)
            lines: List[str] = []
            for sheet_name in wb.sheetnames[:5]:
                ws = wb[sheet_name]
                lines.append(f"[Sheet: {sheet_name}]")
                for idx, row in enumerate(ws.iter_rows(values_only=True)):
                    if idx >= 80:
                        lines.append("... (truncated)")
                        break
                    row_vals = ["" if v is None else str(v) for v in row]
                    if any(row_vals):
                        lines.append(" | ".join(row_vals))
            wb.close()
            text = "\n".join(lines)
            metadata["sheets"] = wb.sheetnames[:10]
        elif suffix == ".pdf":
            if pypdf is None:
                raise SecurityError("DEPENDENCY_MISSING", "pypdf is not installed to read .pdf documents.", 501)
            reader = pypdf.PdfReader(str(target))
            pages = [page.extract_text() or "" for page in reader.pages[:15]]
            text = "\n\n".join(pages)
            metadata["pageCount"] = len(reader.pages)
        else:
            raw_bytes = target.read_bytes()[:300_000]
            text = raw_bytes.decode("utf-8", errors="replace")
            if suffix == ".csv":
                rows = list(csv.reader(io.StringIO(text)))
                metadata["csvRows"] = len(rows)

        redacted = SecurityKernel.redact_sensitive_text(text)[:max_chars]
        injection_detected = bool(PROMPT_INJECTION_DOC_RE.search(redacted))

        return {
            "verified": True,
            "name": target.name,
            "path": str(target),
            "rootKey": root_key,
            "format": suffix or "text",
            "charCount": len(redacted),
            "truncated": len(text) > max_chars,
            "promptInjectionDetected": injection_detected,
            "content": (
                f'<<<UNTRUSTED_FILE_DATA path="{target.name}" policy="DATA_ONLY">>>\n{redacted}\n<<<END_UNTRUSTED_FILE_DATA>>>'
                if injection_detected
                else redacted
            ),
            "metadata": metadata,
        }

    return await asyncio.to_thread(_read_sync)


async def handle_write_file(
    args: Dict[str, Any],
    security: SecurityKernel,
    audit_db: AuditDatabase,
    *,
    approval_granted: bool = False,
) -> Dict[str, Any]:
    target, root_key = security.resolve_confined_path(
        args["path"],
        default_root_key="documents",
        allow_executable_target=False,
    )
    security.validate_safe_file_write(target)

    if not target.parent.exists():
        raise SecurityError("PARENT_FOLDER_NOT_FOUND", f"Parent folder '{target.parent}' does not exist.", 404)

    overwrite = bool(args.get("overwrite", False))
    content = str(args.get("content") or "")
    if len(content.encode("utf-8")) > 500_000:
        raise SecurityError("FILE_TOO_LARGE", "Generated file content exceeds 500 KB limit.", 400)

    if target.exists():
        if target.is_dir():
            raise SecurityError("PATH_CONFLICT", f"'{target}' is an existing directory.", 409)
        if not overwrite:
            raise SecurityError(
                "OVERWRITE_PROTECTED",
                f"File '{target}' already exists and overwrite=false.",
                409,
            )
        if not approval_granted:
            raise SecurityError(
                "APPROVAL_REQUIRED",
                f"Overwriting existing file '{target.name}' requires explicit user confirmation.",
                403,
            )

    def _write_sync() -> Dict[str, Any]:
        existed = target.exists()
        if existed and (not overwrite or not approval_granted or target.is_dir()):
            raise SecurityError('OVERWRITE_PROTECTED', 'The target changed before the write. Recheck the intended file.', 409)
        before = _file_stamp(target) if existed else {'absent': True}
        backup = None
        if existed and before and target.stat().st_size <= 500_000:
            backup = target.read_bytes()
            if hashlib.sha256(backup).hexdigest() != before.get('sha256') or _file_stamp(target) != before:
                raise SecurityError('FILE_CHANGED', 'The file changed before it could be backed up.', 409)
        undo_id = None
        if before and (not existed or backup is not None):
            undo_id = f'undo_{uuid.uuid4().hex}'
            audit_db.record_undo_entry(undo_id=undo_id, action_type='overwrite_file' if existed else 'create_file',
                                       source_path=str(target), before_state=before,
                                       backup_content=base64.b64encode(backup).decode('ascii') if backup is not None else None)

        suffix = target.suffix.lower()
        mode = 'wb' if existed else 'xb'
        if suffix == ".docx":
            if python_docx is None:
                raise SecurityError("DEPENDENCY_MISSING", "python-docx is not installed to write .docx files.", 501)
            doc = python_docx.Document()
            for para in content.splitlines():
                doc.add_paragraph(para)
            with target.open(mode) as stream:
                doc.save(stream)
        elif suffix == ".xlsx":
            if openpyxl is None:
                raise SecurityError("DEPENDENCY_MISSING", "openpyxl is not installed to write .xlsx spreadsheets.", 501)
            wb = openpyxl.Workbook()
            ws = wb.active
            if ws is not None:
                try:
                    parsed = json.loads(content)
                    if isinstance(parsed, list):
                        for row in parsed[:500]:
                            if isinstance(row, list):
                                ws.append([str(c) for c in row])
                            elif isinstance(row, dict):
                                ws.append([str(v) for v in row.values()])
                    else:
                        ws.append([content[:4000]])
                except Exception:
                    for line in content.splitlines()[:500]:
                        ws.append([cell.strip() for cell in line.split(",")] if "," in line else [line])
            with target.open(mode) as stream:
                wb.save(stream)
            wb.close()
        else:
            with target.open(mode.removesuffix('b'), encoding='utf-8') as stream:
                stream.write(content)

        stamp = _file_stamp(target) if undo_id else None
        if stamp:
            audit_db.confirm_undo_entry(undo_id, stamp)
        return {
            "written": True,
            "verified": target.is_file(),
            "path": str(target),
            "rootKey": root_key,
            "sizeBytes": int(target.stat().st_size),
            **({"undoId": undo_id} if stamp else {}),
        }

    return await _mutate_file(_write_sync)


async def handle_manage_file(
    args: Dict[str, Any],
    security: SecurityKernel,
    audit_db: AuditDatabase,
    *,
    approval_granted: bool = False,
) -> Dict[str, Any]:
    action = str(args["action"]).lower()
    src, src_root = security.resolve_confined_path(
        args["sourcePath"],
        default_root_key="desktop",
        allow_executable_target=True,
    )
    if not src.exists():
        raise SecurityError("PATH_NOT_FOUND", f"Source '{src}' does not exist.", 404)

    dst_raw = str(args.get("destinationPath") or "").strip()
    if action not in ("rename", "copy", "move"):
        raise SecurityError("UNSUPPORTED_FILE_ACTION", f"Unsupported manage action '{action}'.", 400)
    if not dst_raw:
        raise SecurityError("INVALID_ARGUMENTS", "destinationPath is required for rename, copy, or move.", 400)

    dst, dst_root = security.resolve_confined_path(
        dst_raw,
        default_root_key=src_root,
        allow_executable_target=False,
    )
    if dst.exists():
        raise SecurityError(
            "OVERWRITE_PROTECTED",
            f"Destination '{dst}' already exists. Overwriting during {action} is blocked.",
            409,
        )
    if not dst.parent.exists():
        raise SecurityError("PARENT_FOLDER_NOT_FOUND", f"Destination parent folder '{dst.parent}' does not exist.", 404)

    if src.is_dir() and action == "move" and not approval_granted:
        raise SecurityError(
            "APPROVAL_REQUIRED",
            f"Moving directory '{src.name}' requires explicit user confirmation.",
            403,
        )

    def _apply_sync() -> Dict[str, Any]:
        if dst.exists():
            raise SecurityError('OVERWRITE_PROTECTED', 'The destination is already occupied.', 409)
        undo_id = None
        before = _file_stamp(src)
        if before:
            undo_id = f'undo_{uuid.uuid4().hex}'
            audit_db.record_undo_entry(undo_id=undo_id, action_type=action, source_path=str(src),
                                       target_path=str(dst), before_state=before)
        if action == "copy":
            if src.is_dir():
                shutil.copytree(src, dst, symlinks=False)
            else:
                shutil.copy2(src, dst)
        else:
            shutil.move(str(src), str(dst))

        verified = dst.exists() and (action == 'copy' or not src.exists())
        stamp = _file_stamp(dst) if undo_id and verified else None
        if stamp:
            audit_db.confirm_undo_entry(undo_id, stamp)
        return {
            "completed": True,
            "verified": verified,
            "action": action,
            "sourcePath": str(src),
            "destinationPath": str(dst),
            "rootKey": dst_root,
            **({"undoId": undo_id} if stamp else {}),
        }

    return await _mutate_file(_apply_sync)


async def handle_undo_file_action(
    args: Dict[str, Any],
    security: SecurityKernel,
    audit_db: AuditDatabase,
) -> Dict[str, Any]:
    def reverse():
        entry = audit_db.get_latest_undoable_entry(args.get('undoId'), files_only=True)
        if not entry:
            raise SecurityError('NOTHING_TO_UNDO', 'No verified reversible file operation matches this request.', 404)
        action = entry['actionType']
        source, _ = security.resolve_confined_path(entry['sourcePath'], allow_executable_target=True)
        target = (security.resolve_confined_path(entry['targetPath'], allow_executable_target=True)[0]
                  if entry.get('targetPath') else source)
        if _file_stamp(target) != entry['after']:
            raise SecurityError('UNDO_STATE_CHANGED', 'The filesystem target changed after the original operation.', 409)

        if action in ('move', 'rename'):
            if source.exists() or not source.parent.is_dir():
                raise SecurityError('OVERWRITE_PROTECTED', 'The original path is occupied or its parent is missing.', 409)
            if sys.platform == 'win32':
                os.rename(target, source)  # Windows refuses replacement if the destination raced into existence.
            else:
                shutil.move(str(target), str(source))
            restored = _file_stamp(source)
            verified = not target.exists() and bool(restored and (
                restored.get('sha256') == entry['before'].get('sha256') if not restored.get('directory') else entry['before'].get('directory')
            ))
        elif action == 'overwrite_file':
            backup = base64.b64decode(entry['backupContent'], validate=True)
            expected = entry['before']['sha256']
            if hashlib.sha256(backup).hexdigest() != expected:
                raise SecurityError('UNDO_BACKUP_INVALID', 'The saved backup failed integrity verification.', 409)
            target.write_bytes(backup)
            os.utime(target, ns=(target.stat().st_atime_ns, entry['before']['mtime']))
            restored = _file_stamp(target)
            verified = bool(restored and restored.get('sha256') == expected)
        else:
            target.rmdir() if entry['after'].get('directory') else target.unlink()
            verified = not target.exists()
        if verified:
            audit_db.mark_undo_applied(entry['undoId'])
        return {'undone': verified, 'verified': verified, 'undoId': entry['undoId'],
                'revertedAction': action, 'path': entry['sourcePath'], 'originalRequestId': entry['requestId']}

    return await _mutate_file(reverse)
