from __future__ import annotations

import asyncio
import os
import sqlite3
import subprocess
import time
from dataclasses import replace
from pathlib import Path
from threading import Event

import pytest

from app.audit_db import AuditDatabase
from app.capabilities.digup import DigUpInstallation, DigUpProvider, DigUpUnavailable, SCHEMA, _project
from app.capabilities.file_objects import scoped_object
from app.capabilities.registry import CapabilityRegistry
from app.capabilities.search import handle_search_files
from test_filesystem_intelligence import fixture_config


def _indexed_fixture(database, paths):
    with sqlite3.connect(database) as db:
        db.executescript(SCHEMA)
        for identifier, path in enumerate(paths, 1):
            st = path.stat()
            db.execute("INSERT INTO files VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                       (identifier, str(path), "doc", st.st_size, st.st_mtime, st.st_ino,
                        st.st_dev & 0xffff_ffff, "done", None, "{}", 1))
            db.execute("INSERT INTO segments VALUES (?,?,?,?,?,?,?,?)",
                       (identifier, identifier, "chunk", "text", 1, None, path.read_text(), bytes(1536)))
            db.execute("INSERT INTO fts VALUES (?,?,?)", (path.name, path.read_text(), path.read_text()))


def test_projection_filters_before_ranking_and_does_not_modify_original(tmp_path):
    scope = tmp_path / "scope"
    scope.mkdir()
    excluded = scope / "excluded"
    excluded.mkdir()
    paths = [scope / "ok.txt", excluded / "excluded.txt", tmp_path / "outside.txt",
             scope / "stale.txt", scope / ".env"]
    for n, path in enumerate(paths):
        path.write_text(f"marker{n}")
    source = tmp_path / "original.sqlite"
    _indexed_fixture(source, paths)
    paths[3].write_text("replacement content")
    original = source.read_bytes()

    from app.security import SecurityError, SecurityKernel
    security = SecurityKernel(fixture_config(scope))

    def check(path):
        try:
            return scoped_object(security, path, require_local_data=True)
        except SecurityError:
            return None

    dest = tmp_path / "isolated.sqlite"
    allowed, limited = _project(source, dest, (scope,), (excluded,), frozenset(), check, Event(), time.monotonic() + 10)
    assert len(allowed) == 1
    assert not limited
    with sqlite3.connect(dest) as db:
        assert db.execute("SELECT path FROM files").fetchall() == [(str(paths[0]),)]
        assert db.execute("SELECT count(*) FROM segments").fetchone() == (1,)
        assert db.execute("SELECT body FROM fts").fetchall() == [("marker0",)]
    assert source.read_bytes() == original


def test_unavailable_provider_falls_back_to_names_and_admits_partial_coverage(tmp_path):
    from app.security import SecurityKernel
    target = tmp_path / "operating primer.txt"
    target.touch()
    security = SecurityKernel(fixture_config(tmp_path))

    def detect():
        raise DigUpUnavailable("digup_unavailable")

    result = asyncio.run(handle_search_files({"strategy": "combined", "query": "operating primer",
        "contentQuery": "configuration instructions", "limit": 6}, security, provider=DigUpProvider(detect)))
    assert result["matches"][0]["name"] == target.name
    assert result["matches"][0]["provider"] != "digup"
    assert result["retrieval"]["state"] == "unavailable"
    assert result["partial"] and result["completeMatchCount"] is None


@pytest.mark.skipif(os.environ.get("OPHION_TEST_INSTALLED_DIGUP") != "1", reason="requires installed DigUp")
def test_installed_digup_retrieval_and_document_read(tmp_path, monkeypatch):
    from app.capabilities import search
    from app.security import SecurityKernel
    from PIL import Image, ImageDraw

    installed = DigUpInstallation.detect()
    allowed = tmp_path / "authorized"
    forbidden = tmp_path / "unauthorized"
    index = tmp_path / "fixture-index"
    allowed.mkdir()
    forbidden.mkdir()
    title = allowed / "manual.txt"
    title.write_text("An emergency shelter uses the blue side entrance. The evacuation assembly point is at the orchard. "
                     + "Bring water and keep the aisle clear. " * 18 + "SECOND-SECTION-MARKER", encoding="utf-8")
    (allowed / "findings.md").write_text("The water filter costs eleven credits. Supply stock is monitored each morning.", encoding="utf-8")
    (forbidden / "hidden.txt").write_text("orchard orchard orchard. PRIVATE-FIXTURE-MARKER.", encoding="utf-8")
    photo = Image.new("RGB", (280, 280), "white")
    ImageDraw.Draw(photo).rectangle((45, 55, 235, 220), fill="red")
    photo.save(allowed / "color.png")
    for index_number, color in enumerate(("black", "blue", "yellow", "purple", "green", "orange")):
        distractor = Image.new("RGB", (280, 280), color)
        ImageDraw.Draw(distractor).ellipse((70, 70, 210, 210), fill="gray")
        distractor.save(allowed / f"shape{index_number}.png")
    env = {**os.environ, "DIGUP_MODELS": str(installed.models), "DIGUP_THREADS": "4"}
    beginning = time.monotonic()
    seeded = subprocess.run([str(installed.helper), "index", str(allowed), str(forbidden),
                             "--index", str(index)], env=env, cwd=installed.helper.parent,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=120)
    assert seeded.returncode == 0, seeded.stderr.decode(errors="replace")[-500:]
    print("synthetic DigUp indexing ms", round((time.monotonic() - beginning) * 1000))
    isolated = replace(installed, index=index, roots=(allowed, forbidden), skipped=(),
                       excluded_types=frozenset(), code_roots=())
    monkeypatch.setattr(search, "digup_provider", DigUpProvider(lambda: isolated))
    cfg = fixture_config(allowed)
    registry = CapabilityRegistry(cfg, SecurityKernel(cfg), AuditDatabase(":memory:"))

    async def exercise():
        scope = "digup-fixture"
        denied = await registry.execute(tool_name="win_search_files", raw_args={"strategy": "keyword", "contentQuery": "orchard",
            "includePassages": True}, context_session=scope)
        assert denied["errorCode"] == "APPROVAL_REQUIRED"
        result = await registry.execute(tool_name="win_search_files", raw_args={"strategy": "keyword", "contentQuery": "orchard",
            "includePassages": True}, context_session=scope, approval_granted=True)
        assert result["ok"], result
        search_data = result["data"]
        assert [item["name"] for item in search_data["matches"]] == [title.name]
        assert "orchard" in search_data["matches"][0]["retrievalEvidence"]["passage"]
        assert "PRIVATE-FIXTURE-MARKER" not in str(result)
        print("keyword trace", search_data["retrieval"])
        opened = await registry.execute(tool_name="win_read_document", raw_args={"reference": search_data["matches"][0]["reference"],
                                        "maxChars": 500},
                                        context_session=scope)
        assert "assembly point" in opened["data"]["content"]
        print("read trace", opened["data"]["format"], opened["data"]["charCount"], opened["verified"])
        additional = await registry.execute(tool_name="win_read_document", raw_args={"reference": opened["data"]["reference"],
                                            "charOffset": opened["data"]["nextCharOffset"]}, context_session=scope)
        assert "SECOND-SECTION-MARKER" in additional["data"]["content"]
        print("continuation trace", additional["data"]["charOffset"], additional["verified"])
        hybrid = await registry.execute(tool_name="win_search_files", raw_args={"strategy": "hybrid", "contentQuery": "a vivid red square on a white background",
              "contentKind": "image"}, context_session=scope)
        assert hybrid["ok"], hybrid
        print("image trace", hybrid["data"]["retrieval"], hybrid["data"]["totalMatches"])
        if hybrid["data"]["retrieval"]["mode"] == "hybrid":
            assert any(hit["name"] == "color.png" for hit in hybrid["data"]["matches"])
        title.unlink()
        stale = await registry.execute(tool_name="win_read_document", raw_args={"reference": search_data["matches"][0]["reference"]},
                                       context_session=scope)
        assert not stale["ok"]
        assert stale["errorCode"] == "FILE_REFERENCE_STALE"

    try:
        asyncio.run(exercise())
    finally:
        registry.file_catalog.close()
