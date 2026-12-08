"""Use the installed DigUp helper against a temporary, authorized projection of its index."""

from __future__ import annotations

import asyncio
import json
import math
import os
import sqlite3
import subprocess
import tempfile
import time
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path
from threading import Event
from typing import Callable

from ..security import FILE_ATTRIBUTE_REPARSE_POINT
from .file_objects import FileObject, path_key


VERSION = "0.7.0-beta.3"
SCHEMA = """
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE files(id INTEGER PRIMARY KEY,path TEXT NOT NULL UNIQUE,kind TEXT NOT NULL,
    size INTEGER NOT NULL,mtime REAL NOT NULL,inode INTEGER NOT NULL,device INTEGER NOT NULL,
    state TEXT NOT NULL,detail TEXT,info TEXT,indexed_at REAL);
CREATE TABLE segments(id INTEGER PRIMARY KEY,file INTEGER NOT NULL REFERENCES files(id),
    kind TEXT NOT NULL,modality TEXT NOT NULL,loc REAL,loc_end REAL,excerpt TEXT,vec BLOB);
CREATE INDEX segments_file ON segments(file);
CREATE VIRTUAL TABLE fts USING fts5(name,body,original UNINDEXED,
    tokenize = "porter unicode61 remove_diacritics 2 categories 'L* N* Co M*'");
CREATE TEMP TABLE allowed(id INTEGER PRIMARY KEY);
PRAGMA user_version=5;
"""
FILE_COLUMNS = "id,path,kind,size,mtime,inode,device,state,detail,info,indexed_at"
SEGMENT_COLUMNS = "id,file,kind,modality,loc,loc_end,excerpt,vec"
KINDS = {"audio", "doc", "image", "pdf", "screenshot", "video"}
INDEX_FILES = ("index.sqlite", "code.sqlite")
MAX_PROJECTED_FILES = 400
MAX_PROJECTED_SEGMENTS = 8000


class DigUpUnavailable(Exception):
    """Stable, non-sensitive explanation for incomplete coverage."""


@dataclass(frozen=True)
class DigUpInstallation:
    helper: Path
    index: Path
    models: Path
    roots: tuple[Path, ...]
    skipped: tuple[Path, ...]
    excluded_types: frozenset[str]
    code_roots: tuple[Path, ...]
    code_skipped: tuple[Path, ...]
    cpu_only: bool

    @classmethod
    def detect(cls) -> DigUpInstallation:
        if os.name != "nt":
            raise DigUpUnavailable("digup_unavailable")
        import winreg

        try:
            local = Path(os.environ["LOCALAPPDATA"])
            roaming = Path(os.environ["APPDATA"])
            base = local / "DigUp"
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Uninstall\DigUp") as key:
                version = winreg.QueryValueEx(key, "DisplayVersion")[0]
                location = Path(winreg.QueryValueEx(key, "InstallLocation")[0].strip('"'))
            if version != VERSION or location != base:
                raise DigUpUnavailable("digup_version_unsupported")
            helper = base / "helper" / "digup.exe"
            index = base / "index"
            models = base / "Models"
            settings = roaming / "com.abdurrahim.DigUp" / "settings.json"
            for path in (helper, index / INDEX_FILES[0], settings):
                _ordinary_file(path)
            with settings.open(encoding="utf-8") as stream:
                data = json.loads(stream.read(65_537))

            def paths(key: str) -> tuple[Path, ...]:
                values = data[key]
                if not isinstance(values, list) or len(values) > 256:
                    raise ValueError(key)
                if not all(isinstance(value, str) and Path(value).is_absolute() for value in values):
                    raise ValueError(key)
                return tuple(Path(value) for value in values)

            types = data["skipTypes"]
            if not isinstance(types, list) or not all(isinstance(value, str) for value in types):
                raise ValueError("skipTypes")
            return cls(helper, index, models, paths("folders"), paths("skipped"),
                       frozenset(value.lower().lstrip(".") for value in types),
                       paths("codeFolders"), paths("codeSkipped"), data.get("processorOnly") is True)
        except (OSError, KeyError, ValueError, TypeError) as exc:
            raise DigUpUnavailable("digup_unavailable") from exc


def _ordinary_file(path: Path) -> None:
    # The service can write only in its own temporary directory. Reject redirected installation assets.
    for part in (path, *path.parents):
        info = part.lstat()
        if part.is_symlink() or getattr(info, "st_file_attributes", 0) & FILE_ATTRIBUTE_REPARSE_POINT:
            raise DigUpUnavailable("digup_installation_redirected")
    if not path.is_file():
        raise DigUpUnavailable("digup_unavailable")


CandidateCheck = Callable[[Path], FileObject | None]


def _same_indexed_file(obj: FileObject | None, size: int, mtime: float, inode: int, device: int) -> bool:
    return bool(obj and not obj.directory and obj.identity and obj.info.st_size == size
                and isinstance(mtime, (int, float)) and math.isfinite(mtime)
                and abs(obj.info.st_mtime - mtime) < 0.001 and obj.info.st_ino == inode
                # DigUp records the Windows volume serial's low 32 bits. Python exposes a wider value.
                and (obj.info.st_dev & 0xffff_ffff) == (device & 0xffff_ffff))


def _project(source: Path, dest: Path, roots: tuple[Path, ...], skipped: tuple[Path, ...],
             excluded_types: frozenset[str], check: CandidateCheck, stopped: Event,
             deadline: float, kind: str | None = None) -> tuple[dict[str, tuple[int, float, int, int]], bool]:
    _ordinary_file(source)
    # SQLite reads snapshot-consistent rows, including committed WAL contents. It never opens original file data.
    with closing(sqlite3.connect(dest, uri=True, timeout=0.3)) as db, db:
        db.set_progress_handler(lambda: int(stopped.is_set() or time.monotonic() > deadline), 1000)
        db.executescript(SCHEMA)
        db.execute("PRAGMA max_page_count=16384")
        db.execute("ATTACH DATABASE ? AS original", (source.as_uri() + "?mode=ro",))
        if db.execute("PRAGMA original.user_version").fetchone()[0] != 5:
            raise DigUpUnavailable("digup_index_schema_unsupported")
        db.execute("BEGIN")
        allowed = []
        identities = {}
        limited = False
        where = "state IN ('done','partial')" + (" AND kind = ?" if kind else "")
        with closing(db.execute(f"SELECT {FILE_COLUMNS} FROM original.files WHERE {where} ORDER BY mtime DESC,id",
                                (kind,) if kind else ())) as rows:
            for file_id, raw_path, _, size, mtime, inode, device, *_ in rows:
                if stopped.is_set():
                    raise DigUpUnavailable("digup_projection_cancelled")
                if time.monotonic() > deadline - 6 or len(allowed) >= MAX_PROJECTED_FILES:
                    limited = True
                    break
                path = Path(raw_path)
                if (not any(path.is_relative_to(root) and path != root for root in roots)
                        or any(path.is_relative_to(root) for root in skipped)
                        or path.suffix.lower().lstrip(".") in excluded_types):
                    continue
                obj = check(path)
                if _same_indexed_file(obj, size, mtime, inode, device):
                    allowed.append((file_id,))
                    identities[path_key(path)] = (size, mtime, inode, device)
        if not allowed:
            return identities, limited
        db.executemany("INSERT INTO allowed VALUES (?)", allowed)
        db.execute("INSERT INTO main.meta SELECT key,value FROM original.meta WHERE key IN ('fingerprint','vector_source')")
        db.execute(f"INSERT INTO main.files SELECT {FILE_COLUMNS} FROM original.files WHERE id IN (SELECT id FROM allowed)")
        db.execute(f"""INSERT INTO main.segments SELECT {SEGMENT_COLUMNS} FROM original.segments
            WHERE file IN (SELECT id FROM allowed) ORDER BY id LIMIT ?""", (MAX_PROJECTED_SEGMENTS,))
        limited = limited or db.execute("SELECT count(*) FROM main.segments").fetchone()[0] == MAX_PROJECTED_SEGMENTS
        db.execute("""INSERT INTO main.fts(rowid,name,body,original)
            SELECT rowid,name,body,original FROM original.fts WHERE rowid IN (SELECT id FROM main.segments)""")
        return identities, limited


class DigUpProvider:
    def __init__(self, detect: Callable[[], DigUpInstallation] = DigUpInstallation.detect):
        self.detect = detect
        self._lock = asyncio.Lock()

    async def search(self, args: dict, roots: list[Path], check: CandidateCheck) -> tuple[list[dict], dict]:
        if self._lock.locked():
            raise DigUpUnavailable("digup_busy")
        async with self._lock:
            installation = self.detect()
            code = args.get("contentKind") == "code"
            index_file = INDEX_FILES[int(code)]
            if code and (not installation.code_roots or not (installation.index / index_file).is_file()):
                raise DigUpUnavailable("digup_code_index_unavailable")
            digup_roots = installation.code_roots if code else installation.roots
            overlap = tuple(dict.fromkeys(
                root if root.is_relative_to(indexed) else indexed
                for root in roots for indexed in digup_roots
                if root.is_relative_to(indexed) or indexed.is_relative_to(root)
            ))
            if not overlap:
                raise DigUpUnavailable("digup_no_indexed_scope")
            with tempfile.TemporaryDirectory(prefix="ophion-digup-") as folder:
                temp = Path(folder)
                stopped = Event()
                start = time.monotonic()
                kind = args.get("contentKind")
                projected = asyncio.create_task(asyncio.to_thread(
                    _project, installation.index / index_file, temp / index_file, overlap,
                    installation.code_skipped if code else installation.skipped,
                    frozenset() if code else installation.excluded_types, check, stopped, start + 10,
                    kind if kind in KINDS else None))
                try:
                    identities, limited = await asyncio.shield(projected)
                except asyncio.CancelledError:
                    stopped.set()
                    await asyncio.gather(projected, return_exceptions=True)
                    raise
                except (sqlite3.Error, OSError, ValueError, TypeError) as exc:
                    raise DigUpUnavailable("digup_projection_unavailable") from exc
                projected_ms = round((time.monotonic() - start) * 1000)
                if not identities:
                    return [], {"provider": "digup", "state": "index_only", "reason": "digup_no_current_index_records",
                                "projectionMs": projected_ms, "projectionLimited": limited}
                hits, detail = await self._service(installation, temp, overlap, args, code, start + 21)
                if self.detect() != installation:
                    raise DigUpUnavailable("digup_settings_changed")
                # The isolated index still contains historical data. Recheck the exact identity and policy now.
                results = []
                for hit in hits[:200]:
                    raw_path = hit.get("path")
                    if not isinstance(raw_path, str):
                        continue
                    key = path_key(Path(raw_path))
                    snapshot = identities.get(key)
                    if not snapshot:
                        continue
                    current = await asyncio.to_thread(check, Path(raw_path))
                    if _same_indexed_file(current, *snapshot):
                        results.append({**hit, "_verifiedIdentity": current.identity,
                                        "_verifiedMtime": current.info.st_mtime_ns})
                return results, {**detail, "projectionMs": projected_ms, "indexedFiles": len(identities),
                                 "projectionLimited": limited}

    async def _service(self, installation: DigUpInstallation, temp: Path, roots: tuple[Path, ...],
                       args: dict, code: bool, deadline: float) -> tuple[list[dict], dict]:
        import psutil

        strategy = args["strategy"]
        meaning = strategy != "keyword"
        def encoder_policy():
            # GUI IPC is private. An idle GUI service can coexist, but avoid a second loaded encoder.
            model = installation.models / "embeddinggemma-2-Q8_0.gguf"
            try:
                _ordinary_file(model)
                for process in psutil.process_iter(["name", "exe", "cmdline"], ad_value=None):
                    if (process.info["name"] or "").casefold() == "digup.exe" and (
                            not process.info["exe"] or Path(process.info["exe"]) == installation.helper):
                        command_line = process.info["cmdline"] or []
                        if not command_line or command_line[1:2] != ["search-service"]:
                            return "helper_busy"
                        try:
                            if (process.memory_info().rss > 160 * 1024**2 or any(
                                    entry.path.lower().endswith(".gguf") for entry in process.memory_maps())):
                                return "encoder_already_loaded"
                        except psutil.NoSuchProcess:
                            continue
            except (DigUpUnavailable, OSError, psutil.Error):
                return "encoder_unavailable"
            return "permitted"

        encoder_status = await asyncio.to_thread(encoder_policy) if meaning else "keyword_requested"
        meaning = encoder_status == "permitted"
        env = {key: os.environ[key] for key in ("SystemRoot", "WINDIR", "TEMP", "TMP") if key in os.environ}
        system = Path(env.get("SystemRoot", r"C:\Windows")) / "System32"
        env.update(PATH=os.pathsep.join((str(installation.helper.parent), str(system))),
                   DIGUP_MODELS=str(installation.models), DIGUP_THREADS="4")
        if installation.cpu_only:
            env["DIGUP_DEVICE"] = "cpu"
        command = [str(installation.helper), "search-service", "--index", str(temp)]
        for root in roots:
            command.extend(["--code-root", str(root)] if code else [str(root)])
        started = time.monotonic()
        try:
            proc = await asyncio.create_subprocess_exec(*command, cwd=installation.helper.parent, env=env,
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
                limit=2 * 1024 * 1024, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        except OSError as exc:
            raise DigUpUnavailable("digup_service_unavailable") from exc
        kinds = [args["contentKind"]] if args.get("contentKind") in KINDS else None
        cpu_time: dict[int, float] = {}
        peak_rss = 0

        async def sample_resources():
            nonlocal peak_rss
            while proc.returncode is None:
                try:
                    service = psutil.Process(proc.pid)
                    total_rss = 0
                    for process in [service, *service.children(recursive=True)]:
                        try:
                            with process.oneshot():
                                times = process.cpu_times()
                                total_rss += process.memory_info().rss
                                cpu_time[process.pid] = times.user + times.system
                        except psutil.Error:
                            continue
                    peak_rss = max(peak_rss, total_rss)
                except psutil.Error:
                    break
                await asyncio.sleep(0.15)

        sampler = asyncio.create_task(sample_resources())

        async def reply_to(request: dict) -> dict:
            proc.stdin.write((json.dumps(request) + "\n").encode())
            await proc.stdin.drain()
            while line := await proc.stdout.readline():
                reply = json.loads(line)
                if reply.get("id") == request["id"]:
                    return reply
            raise ValueError("service exited before answering")

        try:
            async with asyncio.timeout(max(0, min(16, deadline - time.monotonic()))):
                ready = json.loads(await proc.stdout.readline())
                if ready.get("event") != "ready":
                    raise ValueError("missing readiness handshake")
                startup_ms = round((time.monotonic() - started) * 1000)
                request = {"op": "search", "id": 1, "q": args["contentQuery"], "code": code,
                           "meaning": meaning, "limit": min(200, (args["limit"] + args.get("offset", 0)) * 2)}
                if kinds:
                    request["kinds"] = kinds
                reply = await reply_to(request)
                hits = reply.get("hits")
                if not isinstance(hits, list) or not all(isinstance(hit, dict) for hit in hits):
                    raise ValueError("invalid search reply")
                if args.get("includePassages"):
                    offset = args.get("offset", 0)
                    for number, hit in enumerate(hits[offset:offset + min(6, args["limit"])], 2):
                        if not isinstance(hit.get("segment_id"), int):
                            continue
                        passage = await reply_to({"id": number, "op": "text", "segment": hit["segment_id"], "code": code})
                        if isinstance(passage.get("text"), str):
                            hit["excerpt"] = passage["text"][:1600]
                return hits, {
                    "provider": "digup", "state": "index_only",
                    "mode": "hybrid" if reply.get("meaning") is True else "keyword",
                    "encoderPolicy": encoder_status,
                    "reason": "digup_keyword_fallback" if strategy != "keyword" and reply.get("meaning") is not True
                              else "digup_existing_index",
                    "startupMs": startup_ms,
                    "queryMs": round((time.monotonic() - started) * 1000) - startup_ms,
                    "sampledPeakRssBytes": peak_rss,
                    "sampledCpuTimeMs": round(sum(cpu_time.values()) * 1000),
                }
        except TimeoutError as exc:
            raise DigUpUnavailable("digup_query_timeout") from exc
        except (OSError, ValueError, AttributeError) as exc:
            raise DigUpUnavailable("digup_invalid_service_reply") from exc
        finally:
            sampler.cancel()
            await asyncio.gather(sampler, return_exceptions=True)
            if proc.returncode is None:
                try:
                    proc.stdin.write(b'{"op":"quit","id":2}\n')
                    await proc.stdin.drain()
                except (OSError, RuntimeError):
                    pass
                try:
                    await asyncio.wait_for(proc.wait(), 1)
                except TimeoutError:
                    try:
                        children = psutil.Process(proc.pid).children(recursive=True)
                    except psutil.Error:
                        children = []
                    for child in children:
                        try:
                            child.kill()
                        except psutil.Error:
                            pass
                    if proc.returncode is None:
                        try:
                            proc.kill()
                        except ProcessLookupError:
                            pass
                    await proc.wait()
