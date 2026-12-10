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
import zipfile
import sys
import uuid
from pathlib import Path
from threading import RLock
from typing import Any, Dict, List, Optional

from ..audit_db import AuditDatabase
from ..security import SAFE_SHELL_OPEN_EXTENSIONS, SecurityError, SecurityKernel, require_active_execution
from .search import handle_search_files
from .file_objects import scoped_object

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
            require_active_execution()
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


def _checked_item(args, security, path, **options):
    item = scoped_object(security, path, **options)
    if args.get("_expected_identity") and (item.identity != args["_expected_identity"]
                                           or item.scope != args["_expected_scope"]):
        raise SecurityError("FILE_REFERENCE_STALE", "The selected file changed. Search again before acting.", 409)
    if args.get("_expected_content") and (item.info.st_size, item.info.st_mtime_ns) != args["_expected_content"]:
        raise SecurityError("FILE_REFERENCE_STALE", "The selected document content changed.", 409)
    return item


def _check_opened_item(item, stream):
    opened = os.fstat(stream.fileno())
    if item.identity is None or (opened.st_dev, opened.st_ino) != item.identity[:2]:
        raise SecurityError("FILE_IDENTITY_UNVERIFIED", "The opened file could not be matched to the selected object.", 409)


async def handle_list_folder(args: Dict[str, Any], security: SecurityKernel) -> Dict[str, Any]:
    resolved_dir, root_key = security.resolve_confined_path(
        args.get("path") or "Desktop",
        default_root_key="desktop",
        allow_executable_target=True,
    )
    limit = int(args.get("limit", 100))

    if not resolved_dir.exists():
        raise SecurityError("FOLDER_NOT_FOUND", f"Folder '{resolved_dir}' does not exist.", 404)
    if not resolved_dir.is_dir():
        raise SecurityError("NOT_A_FOLDER", f"Path '{resolved_dir}' is not a directory.", 400)

    def _scan() -> Dict[str, Any]:
        _checked_item(args, security, resolved_dir, require_local_data=True)
        entries: List[Dict[str, Any]] = []
        visited = 0
        partial = False
        with os.scandir(resolved_dir) as it:
            for item in it:
                require_active_execution()
                visited += 1
                if visited > 20_000:
                    partial = True
                    break
                try:
                    child = scoped_object(security, item.path)
                    entries.append(
                        {
                            "name": child.path.name,
                            "kind": "folder" if child.directory else "file",
                            "sizeBytes": 0 if child.directory else child.info.st_size,
                            "modifiedAt": int(child.info.st_mtime * 1000),
                        }
                    )
                except SecurityError as exc:
                    if exc.code not in {"SENSITIVE_FILE_BLOCKED", "REPARSE_BLOCKED"}:
                        partial = True
                    continue
        entries.sort(key=lambda e: (0 if e["kind"] == "folder" else 1, e["name"].lower()))
        return {
            "verified": True,
            "path": str(resolved_dir),
            "rootKey": root_key,
            "totalEntries": len(entries),
            "partial": partial,
            "truncated": len(entries) > limit,
            "entries": entries[:limit],
        }

    return await asyncio.to_thread(_scan)


async def handle_create_folder(args: Dict[str, Any], security: SecurityKernel, audit_db: AuditDatabase | None = None) -> Dict[str, Any]:
    folder_name = security.validate_folder_name(args["folderName"])
    parent_path, root_key = security.resolve_confined_path(
        args.get("parentPath", "Desktop"),
        default_root_key="desktop",
        allow_executable_target=True,
        write=True,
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
        write=True,
    )

    def _create_and_verify() -> Dict[str, Any]:
        security.resolve_confined_path(str(confined_target), allow_executable_target=True, write=True)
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
    if not is_dir and resolved_target.suffix.lower() not in SAFE_SHELL_OPEN_EXTENSIONS:
        raise SecurityError("FILE_TYPE_OPEN_BLOCKED", "This file type is not approved for opening through Windows Shell.", 403)

    if sys.platform != "win32":
        raise SecurityError(
            "WINDOWS_REQUIRED",
            f"Opening local file/folder in Windows Explorer is disabled on non-Windows host ({sys.platform}).",
            501,
        )

    def _open() -> Dict[str, Any]:
        require_active_execution()
        current = _checked_item(args, security, resolved_target, allow_executable=False, require_local_data=True)
        if current.directory != is_dir:
            raise SecurityError("FILE_REFERENCE_STALE", "The type of the selected object changed.", 409)
        from .shell_launch import open_shell_target
        mode = args.get("mode", "foreground")
        if is_dir:
            import pythoncom
            from win32com.client import Dispatch

            pythoncom.CoInitialize()
            try:
                shell = Dispatch("Shell.Application")

                def observe_folder():
                    matches = set()
                    for window in shell.Windows():
                        try:
                            folder = window.Document.Folder.Self.Path
                            if Path(folder) == resolved_target:
                                matches.add(int(window.HWND))
                        except (AttributeError, OSError, TypeError, pythoncom.com_error):
                            continue
                    return next(iter(matches)) if len(matches) == 1 else None

                result = open_shell_target(resolved_target, mode, observe_folder)
            finally:
                pythoncom.CoUninitialize()
        else:
            result = open_shell_target(resolved_target, mode)
        return {
            **result,
            "kind": "folder" if is_dir else "file",
            "path": str(resolved_target),
            "rootKey": root_key,
        }

    from .desktop_input import desktop_to_thread
    return await desktop_to_thread(_open)


async def handle_file_metadata(args: Dict[str, Any], security: SecurityKernel) -> Dict[str, Any]:
    target, root_key = security.resolve_confined_path(
        args["path"],
        default_root_key="desktop",
        allow_executable_target=True,
    )
    if not target.exists():
        raise SecurityError("PATH_NOT_FOUND", f"Path '{target}' does not exist.", 404)

    def _inspect() -> Dict[str, Any]:
        item = _checked_item(args, security, target)
        st = item.info
        is_dir = item.directory
        sha256_hex: Optional[str] = None
        if not is_dir and item.metadata()["availability"] == "available" and item.identity and st.st_size <= 5_000_000:
            h = hashlib.sha256()
            with target.open("rb") as fh:
                _check_opened_item(item, fh)
                for chunk in iter(lambda: fh.read(65536), b""):
                    require_active_execution()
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
            "createdAt": item.metadata()["createdAt"],
            "availability": item.metadata()["availability"],
            "identityConfidence": item.metadata()["identityConfidence"],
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
    char_offset = args.get("charOffset") or 0
    if target.suffix.lower() != ".pdf" and (args.get("startPage") or args.get("pageLimit")):
        raise SecurityError("INVALID_ARGUMENTS", "Page ranges apply only to PDFs.", 400)

    def extract(stream) -> Dict[str, Any]:
        suffix = target.suffix.lower()
        text = ""
        metadata: Dict[str, Any] = {}
        partial = False

        if suffix == ".docx":
            if python_docx is None:
                raise SecurityError("DEPENDENCY_MISSING", "python-docx is not installed to read .docx files.", 501)
            doc = python_docx.Document(stream)
            paragraphs = [p.text for p in doc.paragraphs if p.text.strip()]
            text = "\n".join(paragraphs)
            metadata["paragraphCount"] = len(paragraphs)
            partial = bool(doc.tables)
        elif suffix == ".xlsx":
            if openpyxl is None:
                raise SecurityError("DEPENDENCY_MISSING", "openpyxl is not installed to read .xlsx spreadsheets.", 501)
            wb = openpyxl.load_workbook(stream, read_only=True, data_only=True)
            partial = len(wb.sheetnames) > 5
            lines: List[str] = []
            for sheet_name in wb.sheetnames[:5]:
                ws = wb[sheet_name]
                lines.append(f"[Sheet: {sheet_name}]")
                for idx, row in enumerate(ws.iter_rows(values_only=True)):
                    if idx >= 80:
                        partial = True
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
            reader = pypdf.PdfReader(stream)
            if reader.is_encrypted and not reader.decrypt(""):
                raise SecurityError("DOCUMENT_ENCRYPTED", "The document is encrypted.", 400)
            start_page = args.get("startPage") or 1
            page_count = len(reader.pages)
            if start_page > page_count:
                raise SecurityError("INVALID_ARGUMENTS", "The starting page is outside the PDF.", 400)
            end_page = min(page_count, start_page - 1 + (args.get("pageLimit") or 15))
            pages = []
            for index in range(start_page - 1, end_page):
                require_active_execution()
                pages.append(reader.pages[index].extract_text() or "")
            text = "\n\n".join(pages)
            metadata.update(pageCount=page_count, startPage=start_page, endPage=end_page)
            partial = end_page < page_count
            if partial:
                metadata["nextPage"] = end_page + 1
        else:
            raw_bytes = stream.read(300_001)
            partial = len(raw_bytes) > 300_000
            text = raw_bytes[:300_000].decode("utf-8", errors="replace")
            if suffix == ".csv":
                rows = list(csv.reader(io.StringIO(text)))
                metadata["csvRows"] = len(rows)

        clean = SecurityKernel.redact_sensitive_text(text)
        if char_offset and char_offset >= len(clean):
            raise SecurityError("INVALID_ARGUMENTS", "The requested text offset is outside the extraction.", 400)
        redacted = clean[char_offset:char_offset + max_chars]
        next_offset = char_offset + len(redacted)
        truncated = next_offset < len(clean) or partial
        injection_detected = bool(PROMPT_INJECTION_DOC_RE.search(redacted))

        return {
            "verified": True,
            "name": target.name,
            "path": str(target),
            "rootKey": root_key,
            "format": suffix or "text",
            "charCount": len(redacted),
            "charOffset": char_offset,
            **({"nextCharOffset": next_offset} if next_offset < len(clean) else {}),
            **{key: metadata[key] for key in ("pageCount", "startPage", "endPage", "nextPage") if key in metadata},
            "truncated": truncated,
            "extractionStatus": (
                "no_text_layer" if suffix == ".pdf" and not text.strip()
                else "empty" if not text.strip()
                else "partial" if truncated
                else "extracted"
            ),
            "promptInjectionDetected": injection_detected,
            "content": (
                f'<<<UNTRUSTED_FILE_DATA path="{target.name}" policy="DATA_ONLY">>>\n{redacted}\n<<<END_UNTRUSTED_FILE_DATA>>>'
                if injection_detected
                else redacted
            ),
            "metadata": metadata,
        }

    def _read_sync() -> Dict[str, Any]:
        item = _checked_item(args, security, target, require_local_data=True)
        if item.info.st_size > 32 * 1024 * 1024:
            raise SecurityError("DOCUMENT_TOO_LARGE", "The document exceeds the inspection size budget.", 413)
        if not item.identity:
            raise SecurityError("FILE_IDENTITY_UNVERIFIED", "The document's identity could not be established.", 409)
        try:
            with target.open("rb") as stream:
                _check_opened_item(item, stream)
                _checked_item(args, security, target, require_local_data=True)
                if target.suffix.lower() in {".docx", ".xlsx"}:
                    with zipfile.ZipFile(stream) as archive:
                        entries = archive.infolist()
                        if len(entries) > 3000 or sum(entry.file_size for entry in entries) > 128 * 1024 * 1024:
                            raise SecurityError("DOCUMENT_TOO_LARGE", "The expanded document exceeds the inspection budget.", 413)
                        if any(entry.flag_bits & 1 for entry in entries):
                            raise SecurityError("DOCUMENT_ENCRYPTED", "The document is encrypted.", 400)
                    stream.seek(0)
                return extract(stream)
        except (SecurityError, PermissionError):
            raise
        except Exception as exc:
            raise SecurityError("DOCUMENT_PARSE_FAILED", "The selected file could not be parsed as this document type.", 422) from exc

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
        write=True,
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
        security.resolve_confined_path(str(target), write=True)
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
        write=action != "copy",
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
        write=True,
    )
    if dst.exists():
        raise SecurityError(
            "OVERWRITE_PROTECTED",
            f"Destination '{dst}' already exists. Overwriting during {action} is blocked.",
            409,
        )
    if not dst.parent.exists():
        raise SecurityError("PARENT_FOLDER_NOT_FOUND", f"Destination parent folder '{dst.parent}' does not exist.", 404)

    if src.is_dir() and not approval_granted:
        raise SecurityError(
            "APPROVAL_REQUIRED",
            f"Applying {action} to directory '{src.name}' requires explicit user confirmation.",
            403,
        )

    def _apply_sync() -> Dict[str, Any]:
        security.resolve_confined_path(str(src), allow_executable_target=True, write=action != "copy")
        security.resolve_confined_path(str(dst), write=True)
        if src.is_dir():
            pending = [src]
            checked = 0
            while pending:
                with os.scandir(pending.pop()) as entries:
                    for entry in entries:
                        require_active_execution()
                        checked += 1
                        if checked > 10_000:
                            raise SecurityError("TREE_LIMIT", "The directory exceeded the operation's validation limit.", 400)
                        child, _ = security.resolve_confined_path(entry.path, allow_executable_target=True, write=action != "copy")
                        if entry.is_dir(follow_symlinks=False):
                            pending.append(child)
        if dst.exists():
            raise SecurityError('OVERWRITE_PROTECTED', 'The destination is already occupied.', 409)
        undo_id = None
        before = _file_stamp(src)
        if before:
            undo_id = f'undo_{uuid.uuid4().hex}'
            audit_db.record_undo_entry(undo_id=undo_id, action_type=action, source_path=str(src),
                                       target_path=str(dst), before_state=before)
        require_active_execution()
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
        source, _ = security.resolve_confined_path(entry['sourcePath'], allow_executable_target=True, write=action != 'copy')
        target = (security.resolve_confined_path(entry['targetPath'], allow_executable_target=True, write=True)[0]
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
