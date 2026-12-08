"""Scoped metadata and expiring references. Metadata inspection never opens file data."""

from __future__ import annotations

import os
import secrets
import stat
import time
import unicodedata
from collections import OrderedDict
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path
from threading import Lock

from ..security import FILE_ATTRIBUTE_REPARSE_POINT, SecurityError, SecurityKernel


file_session: ContextVar[str | None] = ContextVar("file_session", default=None)
# OFFLINE, RECALL_ON_OPEN, RECALL_ON_DATA_ACCESS
OFFLINE_ATTRIBUTES = 0x1000 | 0x40000 | 0x400000


def normalized(value: str) -> str:
    return unicodedata.normalize("NFKC", value).casefold()


def path_key(path: Path) -> str:
    return os.path.normcase(str(path))


@dataclass(frozen=True)
class FileObject:
    path: Path
    scope: str
    info: os.stat_result

    @property
    def attributes(self) -> int:
        return getattr(self.info, "st_file_attributes", 0)

    @property
    def directory(self) -> bool:
        return stat.S_ISDIR(self.info.st_mode)

    @property
    def identity(self) -> tuple[int, int, int] | None:
        if not self.info.st_ino:
            return None
        created = getattr(self.info, "st_birthtime_ns", 0)
        if not created and os.name == "nt":
            created = self.info.st_ctime_ns
        return self.info.st_dev, self.info.st_ino, created

    def metadata(self) -> dict:
        extension = "" if self.directory else self.path.suffix
        return {
            "name": self.path.name, "path": str(self.path), "rootKey": self.scope,
            "kind": "folder" if self.directory else "file", "extension": extension,
            "sizeBytes": 0 if self.directory else self.info.st_size,
            "modifiedAt": self.info.st_mtime_ns // 1_000_000,
            "createdAt": self.identity[2] // 1_000_000 if self.identity and self.identity[2] else None,
            "attributes": self.attributes,
            "availability": "offline" if self.attributes & OFFLINE_ATTRIBUTES else "available",
            "identityConfidence": "native" if self.identity else "unavailable",
            "observedAt": int(time.time() * 1000),
        }


def scoped_object(security: SecurityKernel, path: str | Path, *, default_root: str = "desktop",
                  allow_executable: bool = True, require_local_data: bool = False) -> FileObject:
    resolved, key = security.resolve_confined_path(str(path), default_root_key=default_root,
                                                   allow_executable_target=allow_executable)
    try:
        info = resolved.stat(follow_symlinks=False)
    except FileNotFoundError as exc:
        raise SecurityError("PATH_NOT_FOUND", "The selected filesystem object no longer exists.", 404) from exc
    except OSError as exc:
        raise SecurityError("WINDOWS_ACCESS_DENIED", "The selected filesystem object is unavailable.") from exc
    item = FileObject(resolved, key, info)
    if stat.S_ISLNK(info.st_mode) or item.attributes & FILE_ATTRIBUTE_REPARSE_POINT:
        raise SecurityError("REPARSE_BLOCKED", "The selected filesystem object is a link or reparse point.")
    if not (item.directory or stat.S_ISREG(info.st_mode)):
        raise SecurityError("UNSUPPORTED_OBJECT", "The target is not an ordinary file or folder.")
    if require_local_data and item.attributes & OFFLINE_ATTRIBUTES:
        raise SecurityError("FILE_OFFLINE", "The object requires retrieval by its storage provider.")
    return item


class FileReferences:
    """Opaque in-memory references scoped to a conversation and the current grant."""

    def __init__(self, security: SecurityKernel) -> None:
        self.security = security
        self._lock = Lock()
        self._entries: OrderedDict[str, tuple[str, float, FileObject, int]] = OrderedDict()
        self._collections: OrderedDict[str, tuple[str, float, tuple[str | None, ...]]] = OrderedDict()

    def issue(self, item: FileObject) -> str | None:
        owner = file_session.get()
        if not owner or not item.identity:
            return None
        handle = "file_" + secrets.token_urlsafe(24)
        with self._lock:
            self._entries[handle] = (owner, time.monotonic() + 900, item, self.security.filesystem_policy_generation)
            if len(self._entries) > 8192:
                self._entries.popitem(last=False)
        return handle

    def collection(self, handles: list[str | None]) -> str | None:
        owner = file_session.get()
        if not owner or not any(handles):
            return None
        handle = "files_" + secrets.token_urlsafe(24)
        with self._lock:
            self._collections[handle] = (owner, time.monotonic() + 900, tuple(handles))
            if len(self._collections) > 256:
                self._collections.popitem(last=False)
        return handle

    def resolve(self, token: str, ordinal: int | None = None, *, unchanged: bool = False) -> FileObject:
        now = time.monotonic()
        owner = file_session.get()
        with self._lock:
            if token.startswith("files_"):
                collection = self._collections.get(token)
                if (not collection or collection[0] != owner or collection[1] <= now
                        or ordinal is None or not 1 <= ordinal <= len(collection[2])):
                    raise SecurityError("FILE_SELECTION_REQUIRED", "Select a result from the current search.", 409)
                token = collection[2][ordinal - 1] or ""
            entry = self._entries.get(token)
        if not entry or entry[0] != owner or entry[1] <= now or entry[3] != self.security.filesystem_policy_generation:
            raise SecurityError("FILE_REFERENCE_EXPIRED", "Search again to refresh the file selection.", 409)
        original = entry[2]
        try:
            current = scoped_object(self.security, original.path)
        except SecurityError as exc:
            raise SecurityError("FILE_REFERENCE_STALE", "The file changed or is no longer authorized.", 409) from exc
        if current.identity != original.identity or current.scope != original.scope:
            raise SecurityError("FILE_REFERENCE_STALE", "The file was replaced or its authorization changed.", 409)
        if unchanged and (current.info.st_size, current.info.st_mtime_ns) != (original.info.st_size, original.info.st_mtime_ns):
            raise SecurityError("FILE_REFERENCE_STALE", "The selected document changed. Search again before sharing it.", 409)
        return current
