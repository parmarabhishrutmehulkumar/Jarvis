"""Local metadata catalog and bounded directory reconciliation."""

from __future__ import annotations

import fnmatch
import os
import sqlite3
import time
import uuid
from difflib import SequenceMatcher
from pathlib import Path
from threading import Event, RLock, Thread

from ..security import SecurityError, SecurityKernel
from .file_objects import OFFLINE_ATTRIBUTES, FileObject, FileReferences, normalized, path_key, scoped_object


CATEGORIES = {
    "document": {".pdf", ".doc", ".docx", ".odt", ".txt", ".md", ".rtf"},
    "spreadsheet": {".csv", ".tsv", ".xls", ".xlsx", ".ods"},
    "presentation": {".ppt", ".pptx", ".odp"},
    "image": {".png", ".jpg", ".jpeg", ".webp", ".svg", ".gif", ".bmp", ".heic", ".tif"},
    "audio": {".wav", ".mp3", ".flac", ".m4a", ".ogg", ".aac"},
    "video": {".mp4", ".mov", ".mkv", ".webm", ".avi"},
    "archive": {".zip", ".7z", ".rar", ".tgz", ".gz", ".tar"},
    "source": {".py", ".ts", ".tsx", ".js", ".jsx", ".rs", ".c", ".cpp", ".java", ".cs", ".go", ".ps1", ".sh"},
}
PROJECT_MARKERS = {".git", "pyproject.toml", "package.json", "cargo.toml", "go.mod", "pom.xml", "requirements.txt"}


def category_for(item: FileObject) -> str:
    if item.directory:
        return "folder"
    extension = normalized(item.path.suffix)
    return next((category for category, extensions in CATEGORIES.items() if extension in extensions), "other")


def match_rank(query: str, mode: str, name: str, relative: str) -> int:
    if not query:
        return 1
    if mode == "exact":
        return 100 if query == name else 0
    if mode == "glob":
        return 70 if fnmatch.fnmatchcase(name, query) else 0
    if mode == "tokens":
        return 75 if all(token in name for token in query.split()) else 0
    if name == query:
        return 100
    if query in name:
        return 90 if name.startswith(query) else 80
    if mode == "approximate":
        ratio = SequenceMatcher(None, query, name, autojunk=False).ratio()
        return int(ratio * 60) if ratio >= 0.55 else 0
    return 60 if query in relative else 0


class FileCatalog:
    def __init__(self, security: SecurityKernel, database: str, max_mib: int = 256) -> None:
        self.security = security
        self.references = FileReferences(security)
        self.database = database
        self.max_mib = max_mib
        self._lock = RLock()
        self._db: sqlite3.Connection | None = None
        self._stop = Event()
        self._thread: Thread | None = None
        self._scan = None
        self._watchers = {}
        self._watch_identities = {}
        self._last_reconcile = time.monotonic()
        self._last_watch = time.monotonic()
        self._last_volume_check = 0.0
        self._error: str | None = None

    def _connection(self) -> sqlite3.Connection:
        if self._db is None:
            db = sqlite3.connect(self.database, check_same_thread=False)
            db.row_factory = sqlite3.Row
            db.create_function("match_rank", 4, match_rank, deterministic=True)
            db.execute("PRAGMA secure_delete=ON")
            pages = self.max_mib * 1024 * 1024 // db.execute("PRAGMA page_size").fetchone()[0]
            db.execute(f"PRAGMA max_page_count={pages}")
            version = db.execute("PRAGMA user_version").fetchone()[0]
            if version not in (0, 1):
                db.close()
                raise sqlite3.DatabaseError("Unsupported filesystem catalog schema.")
            db.executescript("""
                CREATE TABLE IF NOT EXISTS scopes(
                    id TEXT PRIMARY KEY, path TEXT NOT NULL, state TEXT NOT NULL, updated INTEGER NOT NULL,
                    omitted INTEGER NOT NULL DEFAULT 0, volume TEXT);
                CREATE TABLE IF NOT EXISTS directories(
                    scope TEXT NOT NULL, path TEXT NOT NULL, recursive INTEGER NOT NULL,
                    PRIMARY KEY(scope,path));
                CREATE TABLE IF NOT EXISTS objects(
                    key TEXT PRIMARY KEY, path TEXT NOT NULL, parent TEXT NOT NULL, scope TEXT NOT NULL,
                    name TEXT NOT NULL, normalized TEXT NOT NULL, extension TEXT NOT NULL, kind TEXT NOT NULL,
                    category TEXT NOT NULL, size INTEGER NOT NULL, created INTEGER, modified INTEGER NOT NULL,
                    attributes INTEGER NOT NULL, availability TEXT NOT NULL, device TEXT, inode TEXT,
                    identity_created TEXT, observed INTEGER NOT NULL, seen TEXT NOT NULL);
                CREATE INDEX IF NOT EXISTS objects_name ON objects(scope, normalized, key);
                CREATE INDEX IF NOT EXISTS objects_parent ON objects(parent);
                CREATE INDEX IF NOT EXISTS objects_extension ON objects(extension, kind);
                CREATE INDEX IF NOT EXISTS objects_modified ON objects(modified, key);
                PRAGMA user_version=1;
            """)
            self._db = db
        return self._db

    def start(self) -> None:
        if self._thread is None:
            self._thread = Thread(target=self._run, name="filesystem-catalog", daemon=True)
            self._thread.start()

    def close(self) -> None:
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=5)
            if self._thread.is_alive():
                return
        with self._lock:
            self._close_scan()
            if self._db:
                self._db.close()
                self._db = None

    @staticmethod
    def _now() -> int:
        return int(time.time() * 1000)

    @staticmethod
    def _queue(db, scope: str, path: Path, recursive: bool) -> None:
        db.execute("""INSERT INTO directories VALUES(?,?,?)
                   ON CONFLICT(scope,path) DO UPDATE SET recursive=max(recursive,excluded.recursive)""",
                   (scope, str(path), int(recursive)))

    def _close_scan(self) -> None:
        if self._scan is not None:
            self._scan[4].close()
            self._scan = None

    def synchronize(self) -> None:
        roots = self.security.authorized_roots()
        with self._lock:
            db = self._connection()
            with db:
                for row in db.execute("SELECT * FROM scopes").fetchall():
                    if row["id"] not in roots or str(roots[row["id"]]) != row["path"]:
                        self._purge(db, row["id"])
                        db.execute("DELETE FROM scopes WHERE id=?", (row["id"],))
                known = {row["id"] for row in db.execute("SELECT id FROM scopes")}
                for key, root in roots.items():
                    if key not in known:
                        db.execute("INSERT INTO scopes VALUES(?,?,?,?,0,NULL)",
                                   (key, str(root), "not_started", self._now()))
                        self._queue(db, key, root, True)

    def _purge(self, db, key: str) -> None:
        if self._scan and self._scan[0] == key:
            self._close_scan()
        db.execute("DELETE FROM objects WHERE scope=?", (key,))
        db.execute("DELETE FROM directories WHERE scope=?", (key,))

    def control(self, scope: str, action: str) -> None:
        self.synchronize()
        with self._lock:
            db = self._connection()
            root = self.security.authorized_roots().get(scope)
            if not root:
                raise SecurityError("UNKNOWN_SCOPE", "Select an authorized storage location.", 404)
            with db:
                if self._scan and self._scan[0] == scope:
                    self._close_scan()
                if action == "clear":
                    self._purge(db, scope)
                if action in {"resume", "refresh"}:
                    if action == "refresh" or not db.execute(
                        "SELECT 1 FROM directories WHERE scope=? LIMIT 1", (scope,)
                    ).fetchone():
                        self._queue(db, scope, root, True)
                state = {"pause": "paused", "cancel": "cancelled", "clear": "paused",
                         "resume": "updating", "refresh": "reconciliation_required"}[action]
                db.execute("UPDATE scopes SET state=?,updated=?,omitted=0 WHERE id=?", (state, self._now(), scope))

    def status(self) -> dict:
        self.synchronize()
        with self._lock:
            db = self._connection()
            sources = [{**dict(row), "watching": row["id"] in self._watchers}
                       for row in db.execute("SELECT id,path,state,updated,omitted FROM scopes ORDER BY id")]
            page_count = db.execute("PRAGMA page_count").fetchone()[0]
            page_size = db.execute("PRAGMA page_size").fetchone()[0]
            return {"scopes": sources, "catalogBytes": page_count * page_size,
                    "budgetBytes": self.max_mib * 1024 * 1024, "workerError": self._error}

    def _write_object(self, db, item: FileObject, seen: str) -> None:
        facts = item.metadata()
        identity = item.identity or (None, None, None)
        db.execute("""INSERT OR REPLACE INTO objects VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                   (path_key(item.path), str(item.path), path_key(item.path.parent), item.scope,
                    item.path.name, normalized(item.path.name), normalized(facts["extension"]),
                    facts["kind"], category_for(item), facts["sizeBytes"], facts["createdAt"], facts["modifiedAt"],
                    facts["attributes"], facts["availability"], *(str(value) if value is not None else None for value in identity),
                    facts["observedAt"], seen))

    @staticmethod
    def _remove_tree(db, key: str) -> None:
        prefix = key.rstrip("/\\") + os.sep
        end = prefix[:-1] + chr(ord(prefix[-1]) + 1)
        db.execute("DELETE FROM objects WHERE key=? OR (key>=? AND key<?)", (key, prefix, end))

    def purge_tree(self, path: Path) -> None:
        with self._lock:
            db = self._connection()
            with db:
                if self._scan and self._scan[1].is_relative_to(path):
                    self._close_scan()
                self._remove_tree(db, path_key(path))

    def indexed_roots(self) -> set[Path]:
        with self._lock:
            return {Path(row["path"]) for row in self._connection().execute(
                "SELECT id,path FROM scopes WHERE state='indexed'") if row["id"] in self._watchers}

    def _restore_after_restart(self) -> None:
        with self._lock:
            db = self._connection()
            if db.execute("PRAGMA quick_check(1)").fetchone()[0] != "ok":
                raise sqlite3.DatabaseError("Filesystem catalog integrity check failed.")
            completed = [row["id"] for row in db.execute(
                """SELECT id FROM scopes s WHERE state IN ('indexed','partially_indexed','unavailable')
                   AND NOT EXISTS (SELECT 1 FROM directories WHERE scope=s.id)""")]
        for key in completed:
            self.changes(key, None)

    def tick(self, batch: int = 64) -> bool:
        """Commit a small batch. A restart resumes queued directories, including the current one."""
        with self._lock:
            db = self._connection()
            with db:
                if self._scan is None:
                    job = db.execute("""SELECT d.* FROM directories d JOIN scopes s ON s.id=d.scope
                                        WHERE s.state NOT IN ('paused','cancelled','failed','unavailable')
                                        ORDER BY s.updated,d.rowid LIMIT 1""").fetchone()
                    if job is None:
                        return False
                    key, path, recursive = job["scope"], Path(job["path"]), job["recursive"]
                    try:
                        item = scoped_object(self.security, path, require_local_data=True)
                        entries = os.scandir(item.path)
                    except (OSError, SecurityError):
                        self._remove_tree(db, path_key(path))
                        db.execute("DELETE FROM directories WHERE scope=? AND path=?", (key, str(path)))
                        state = "unavailable" if path == self.security.authorized_roots().get(key) else "partially_indexed"
                        db.execute("UPDATE scopes SET state=?,omitted=omitted+1,updated=? WHERE id=?",
                                   (state, self._now(), key))
                        return True
                    self._scan = (key, path, recursive, uuid.uuid4().hex, entries)
                    db.execute("UPDATE scopes SET state='discovering',updated=? WHERE id=?", (self._now(), key))

                key, path, recursive, seen, entries = self._scan
                complete = False
                failed = False
                started = time.monotonic()
                for _ in range(batch):
                    if self._stop.is_set() or time.monotonic() - started > 0.03:
                        break
                    try:
                        entry = next(entries, None)
                    except OSError:
                        failed = complete = True
                        break
                    if entry is None:
                        complete = True
                        break
                    try:
                        item = scoped_object(self.security, entry.path)
                    except SecurityError as exc:
                        if exc.code not in {"REPARSE_BLOCKED", "SENSITIVE_FILE_BLOCKED", "UNSUPPORTED_OBJECT"}:
                            db.execute("UPDATE scopes SET omitted=omitted+1 WHERE id=?", (key,))
                        continue
                    if item.scope != key:
                        # The most specific authorized root owns its own index lifecycle.
                        continue
                    existing = db.execute("SELECT 1 FROM objects WHERE key=?", (path_key(item.path),)).fetchone()
                    self._write_object(db, item, seen)
                    if item.directory and (recursive or not existing) and not item.attributes & OFFLINE_ATTRIBUTES:
                        self._queue(db, key, item.path, bool(recursive))
                if complete:
                    if not failed:
                        children = db.execute("SELECT key FROM objects WHERE parent=? AND scope=? AND seen!=? LIMIT 257",
                                              (path_key(path), key, seen)).fetchall()
                        for child in children[:256]:
                            self._remove_tree(db, child["key"])
                        if len(children) > 256:
                            return True
                    self._close_scan()
                    db.execute("DELETE FROM directories WHERE scope=? AND path=?", (key, str(path)))
                    pending = db.execute("SELECT 1 FROM directories WHERE scope=? LIMIT 1", (key,)).fetchone()
                    state = "updating" if pending else "indexed"
                    db.execute("""UPDATE scopes SET state=CASE WHEN ? OR omitted>0 THEN 'partially_indexed' ELSE ? END,
                               updated=?,omitted=omitted+? WHERE id=?""",
                               (failed, state, self._now(), int(failed), key))
            return True

    def changes(self, key: str, directories: set[Path] | None) -> None:
        """None signals a lost stream or overflow and forces reconciliation."""
        root = self.security.authorized_roots().get(key)
        if root is None:
            return
        with self._lock:
            db = self._connection()
            with db:
                state = db.execute("SELECT state FROM scopes WHERE id=?", (key,)).fetchone()
                if not state or state[0] in {"paused", "cancelled", "failed"}:
                    return
                if self._scan and self._scan[0] == key and (
                        directories is None or self._scan[1] in directories):
                    self._close_scan()
                if directories is None:
                    self._queue(db, key, root, True)
                else:
                    for path in directories:
                        if path.is_relative_to(root):
                            self._queue(db, key, path, False)
                db.execute("UPDATE scopes SET state=?,updated=? WHERE id=?",
                           ("reconciliation_required" if directories is None else "updating", self._now(), key))

    def candidates(self, roots: list[Path], args: dict, limit: int) -> tuple[list[Path], bool]:
        if not roots:
            return [], False
        with self._lock:
            db = self._connection()
            conditions, parameters = [], []
            for root in roots:
                prefix = path_key(root).rstrip("/\\") + os.sep
                conditions.append("(key>=? AND key<?)")
                parameters.extend((prefix, prefix[:-1] + chr(ord(prefix[-1]) + 1)))
            where = ["(" + " OR ".join(conditions) + ")"]
            for field, column in (("kind", "kind"), ("category", "category"), ("availability", "availability"),
                                  ("scope", "scope")):
                if args.get(field):
                    where.append(f"{column}=?")
                    parameters.append(args[field])
            for field, predicate in (("minSize", "size>=?"), ("maxSize", "size<=?"),
                                     ("createdAfter", "created>=?"), ("createdBefore", "created<=?"),
                                     ("modifiedAfter", "modified>=?"), ("modifiedBefore", "modified<=?")):
                if args.get(field) is not None:
                    where.append(predicate)
                    parameters.append(args[field])
            if args.get("extension"):
                where.append("extension=?")
                parameters.append("." + normalized(args["extension"]).lstrip("."))
            if args.get("directChildren"):
                where.append("parent IN (" + ",".join("?" for _ in roots) + ")")
                parameters.extend(path_key(root) for root in roots)
            if args.get("attributes"):
                where.append("(attributes & ?) = ?")
                parameters.extend((args["attributes"], args["attributes"]))
            if args.get("projectMarkers"):
                where.append("normalized IN (" + ",".join("?" for _ in PROJECT_MARKERS) + ")")
                parameters.extend(sorted(PROJECT_MARKERS))
            sorting = {"name": "normalized,key", "recent": "modified DESC,key", "size": "size DESC,key"}.get(
                args.get("sort"), "rank DESC,normalized,key")
            query = normalized(args.get("query") or "")
            skew = time.monotonic() + 0.4
            db.set_progress_handler(lambda: int(time.monotonic() >= skew), 1000)
            try:
                rows = db.execute(
                    f"""SELECT path,match_rank(?,?,normalized,key) AS rank FROM objects
                        WHERE {' AND '.join(where)} AND rank>0 ORDER BY {sorting} LIMIT ?""",
                    (query, args.get("match") or "partial", *parameters, limit + 1)).fetchall()
                return [Path(row["path"]) for row in rows[:limit]], len(rows) > limit
            except sqlite3.OperationalError as exc:
                if getattr(exc, "sqlite_errorcode", None) != sqlite3.SQLITE_INTERRUPT:
                    raise
                return [], True
            finally:
                db.set_progress_handler(None, 0)

    def _run(self) -> None:
        try:
            try:
                self.synchronize()
                self._restore_after_restart()
            except (OSError, sqlite3.Error, SecurityError) as exc:
                self._error = type(exc).__name__
            next_watch = 0.0
            while not self._stop.is_set():
                try:
                    now = time.monotonic()
                    if now >= next_watch:
                        self.synchronize()
                        self._poll_watchers()
                        next_watch = now + 0.5
                    did_work = False if self.security.disabled or self.security.is_emergency_stop_active() else self.tick()
                    self._error = None
                except (OSError, sqlite3.Error, SecurityError) as exc:
                    self._error = type(exc).__name__
                    with self._lock:
                        self._close_scan()
                    self._stop.wait(2)
                    continue
                self._stop.wait(0.04 if did_work else 0.25)
        finally:
            for watcher in self._watchers.values():
                watcher.close()
            with self._lock:
                self._close_scan()

    def _poll_watchers(self) -> None:
        from .file_watch import DirectoryWatcher

        roots = self.security.authorized_roots() if not self.security.disabled and not self.security.is_emergency_stop_active() else {}
        now = time.monotonic()
        if now - self._last_watch > 15:
            for key in roots:
                self.changes(key, None)
        self._last_watch = now
        if now - self._last_reconcile >= 900:
            self._last_reconcile = now
            for key in roots:
                if key not in self._watchers:
                    self.changes(key, None)
        check_volumes = now - self._last_volume_check >= 10
        if check_volumes:
            self._last_volume_check = now
        for key, watcher in list(self._watchers.items()):
            if roots.get(key) != watcher.root:
                watcher.close()
                self._watchers.pop(key, None)
                self._watch_identities.pop(key, None)
                continue
            try:
                if check_volumes:
                    current = scoped_object(self.security, watcher.root, require_local_data=True)
                    if current.identity != self._watch_identities.get(key):
                        raise SecurityError("WATCH_ROOT_CHANGED", "The watched root was replaced.")
                changes = watcher.poll()
                if changes is None:
                    self.changes(key, None)
                elif changes:
                    parents = set()
                    for path in changes:
                        try:
                            self.security.validate_filesystem_target(path)
                        except SecurityError:
                            continue
                        parents.add(path.parent)
                    if parents:
                        self.changes(key, parents)
            except (OSError, SecurityError):
                watcher.close()
                self._watchers.pop(key, None)
                self._watch_identities.pop(key, None)
                self.changes(key, None)
        for key, path in roots.items():
            if key not in self._watchers and len(self._watchers) < 24:
                try:
                    item = scoped_object(self.security, path, require_local_data=True)
                    self._watchers[key] = DirectoryWatcher(path)
                    self._watch_identities[key] = item.identity
                    with self._lock:
                        state = self._connection().execute("SELECT state FROM scopes WHERE id=?", (key,)).fetchone()
                    if state and state[0] in {"unavailable", "indexed", "partially_indexed"}:
                        self.changes(key, None)
                except (ImportError, OSError, SecurityError):
                    continue
