from __future__ import annotations

import asyncio
import os
import time
from pathlib import Path

import pytest

from app.audit_db import AuditDatabase
from app.capabilities.file_catalog import FileCatalog
from app.capabilities.file_objects import file_session, scoped_object
from app.capabilities.registry import CapabilityRegistry
from app.capabilities.search import handle_search_files
from app.config import CompanionConfig
from app.security import SecurityError, SecurityKernel


def fixture_config(root: Path, other: Path | None = None) -> CompanionConfig:
    roots = {"desktop": str(root)}
    if other:
        roots["documents"] = str(other)
    return CompanionConfig("127.0.0.1", 8765, "isolated-fixture-only", 60, [], roots, [], False, ":memory:", 120, 20)


def drain(catalog: FileCatalog):
    catalog.synchronize()
    for _ in range(200):
        if not catalog.tick(batch=16):
            return
    pytest.fail("catalog did not drain its synthetic scope")


def test_catalog_persists_and_resumes_without_file_content(tmp_path):
    root = tmp_path / "scope"
    root.mkdir()
    deep = root.joinpath(*[f"level{index}" for index in range(12)])
    deep.mkdir(parents=True)
    (deep / "पुरालेख-અહેવાલ.unknown").write_text("Private fixture body", encoding="utf-8")
    (deep / "README").touch()
    (deep / ".env").write_text("Synthetic protected content", encoding="utf-8")
    database = tmp_path / "index.db"
    security = SecurityKernel(fixture_config(root))
    catalog = FileCatalog(security, str(database))
    catalog.synchronize()
    assert catalog.tick(batch=1)
    catalog.control("desktop", "pause")
    assert not catalog.tick()
    catalog.close()

    reopened = FileCatalog(security, str(database))
    try:
        assert reopened.status()["scopes"][0]["state"] == "paused"
        reopened.control("desktop", "resume")
        drain(reopened)
        paths, limited = reopened.candidates([root], {"query": "અહેવાલ", "extension": "unknown"}, 10)
        assert [path.name for path in paths] == ["पुरालेख-અહેવાલ.unknown"]
        assert not limited
        paths, _ = reopened.candidates([root], {"query": "readme", "match": "exact"}, 10)
        assert [path.name for path in paths] == ["README"]
        assert reopened.candidates([root], {"query": ".env", "match": "exact"}, 10)[0] == []
        assert b"Private fixture body" not in database.read_bytes()
    finally:
        reopened.close()


def test_query_combines_filters_and_collection_preserves_original_order(tmp_path):
    roots = [tmp_path / "alpha", tmp_path / "beta"]
    for index, root in enumerate(roots):
        root.mkdir()
        (root / "مستند.txt").write_bytes(b"x" * (index + 2))
        (root / "अહેવાલ.dat").write_bytes(b"other")
    security = SecurityKernel(fixture_config(*roots))
    catalog = FileCatalog(security, ":memory:")
    marker = file_session.set("fixture-session")
    try:
        drain(catalog)
        args = {"extension": "txt", "category": "document", "minSize": 2, "maxSize": 3,
                "sort": "size", "groupBy": "category", "limit": 1}
        result = asyncio.run(handle_search_files(args, security, catalog))
        assert result["completeMatchCount"] == 2
        assert result["totalMatches"] == 1 and result["nextOffset"] == 1
        chosen = catalog.references.resolve(result["collection"], 1)
        assert chosen.path.parent == roots[1]
        page = asyncio.run(handle_search_files({**args, "offset": 1}, security, catalog))
        assert catalog.references.resolve(page["collection"], 1).path.parent == roots[0]
        assert catalog.references.resolve(result["collection"], 1).path == chosen.path
        other = file_session.set("different-session")
        try:
            with pytest.raises(SecurityError):
                catalog.references.resolve(result["matches"][0]["reference"])
        finally:
            file_session.reset(other)
        replacement = chosen.path.with_suffix(".new")
        replacement.write_bytes(b"replaced")
        os.replace(replacement, chosen.path)
        with pytest.raises(SecurityError, match="replaced"):
            catalog.references.resolve(result["matches"][0]["reference"])
    finally:
        file_session.reset(marker)
        catalog.close()


def test_change_reconciliation_and_grant_revocation(tmp_path):
    root = tmp_path / "scope"
    external = tmp_path / "external"
    root.mkdir()
    external.mkdir()
    (external / "original").touch()
    security = SecurityKernel(fixture_config(root))
    key, grant = security.prepare_folder_grant(str(external), "read")
    security.folder_grants[key] = grant
    catalog = FileCatalog(security, ":memory:")
    try:
        drain(catalog)
        (external / "original").rename(external / "renamed")
        catalog.changes(key, {external})
        drain(catalog)
        assert [p.name for p in catalog.candidates([external], {}, 10)[0]] == ["renamed"]
        (external / "renamed").unlink()
        (external / "new").mkdir()
        (external / "new" / "nested").touch()
        catalog.changes(key, None)
        drain(catalog)
        assert {p.name for p in catalog.candidates([external], {}, 10)[0]} == {"nested", "new"}
        security.folder_grants.clear()
        catalog.synchronize()
        assert catalog.candidates([external], {}, 10)[0] == []
    finally:
        catalog.close()


def test_hardlinks_preserve_names_and_unavailable_scope_never_reports_absence(tmp_path):
    root = tmp_path / "visible"
    root.mkdir()
    first, second = root / "data-occurrence", root / "another-occurrence"
    first.touch()
    try:
        os.link(first, second)
    except OSError:
        pytest.skip("hard links unsupported on fixture volume")
    security = SecurityKernel(fixture_config(root, tmp_path / "disconnected"))
    catalog = FileCatalog(security, ":memory:")
    marker = file_session.set("hardlinks")
    try:
        drain(catalog)
        result = asyncio.run(handle_search_files({"query": "occurrence", "match": "tokens"}, security, catalog))
        assert result["partial"] and result["completeMatchCount"] is None
        assert {row["name"] for row in result["matches"]} == {first.name, second.name}
        references = {row["name"]: row["reference"] for row in result["matches"]}
        assert catalog.references.resolve(references[first.name]).identity == catalog.references.resolve(references[second.name]).identity
        first.unlink()
        with pytest.raises(SecurityError):
            catalog.references.resolve(references[first.name])
        assert catalog.references.resolve(references[second.name]).path == second
    finally:
        file_session.reset(marker)
        catalog.close()


def test_registry_references_and_document_outcomes(tmp_path):
    config = fixture_config(tmp_path)
    security = SecurityKernel(config)
    audit = AuditDatabase(":memory:")
    registry = CapabilityRegistry(config, security, audit)
    (tmp_path / "empty.txt").touch()
    (tmp_path / "ignored.unknown").touch()
    (tmp_path / ".env").touch()

    async def run():
        result = await registry.execute(tool_name="win_search_files", raw_args={"kind": "file"}, context_session="session-a")
        candidates = result["data"]["matches"]
        assert {candidate["name"] for candidate in candidates} == {"empty.txt", "ignored.unknown"}
        reference = next(candidate["reference"] for candidate in candidates if candidate["name"] == "empty.txt")
        read = await registry.execute(tool_name="win_read_document", raw_args={"reference": reference}, context_session="session-a")
        assert read["ok"] and read["data"]["extractionStatus"] == "empty"
        denied = await registry.execute(tool_name="win_file_metadata", raw_args={"reference": reference}, context_session="session-b")
        assert denied["errorCode"] == "FILE_REFERENCE_EXPIRED"
        forged = await registry.execute(tool_name="win_open_path", raw_args={"reference": "file_" + "z" * 32},
                                        context_session="session-a")
        assert not forged["ok"]
        listed = await registry.execute(tool_name="win_list_folder", raw_args={})
        assert ".env" not in {entry["name"] for entry in listed["data"]["entries"]}
        denied_preset = await registry.execute(tool_name="win_run_dev_preset",
                                               raw_args={"path": "Desktop", "preset": "list_scripts"},
                                               approval_granted=True)
        assert denied_preset["errorCode"] == "DEV_PRESETS_DISABLED"
    try:
        asyncio.run(run())
    finally:
        registry.file_catalog.close()
        audit.close()


def test_catalog_routes_are_authenticated_and_exclusions_are_applied(tmp_path):
    from fastapi.testclient import TestClient
    from app.main import create_app

    visible = tmp_path / "candidate"
    visible.mkdir()
    (visible / "result.dat").touch()
    config = fixture_config(tmp_path)
    with TestClient(create_app(config)) as client:
        assert client.get("/v1/filesystem").status_code == 401
        assert client.post("/v1/filesystem/desktop", json={"action": "pause"}).status_code == 401
        token = client.post("/v1/auth/session", json={"sharedSecret": config.shared_secret}).json()["sessionToken"]
        headers = {"Authorization": f"Bearer {token}"}
        status = client.get("/v1/filesystem", headers=headers)
        assert status.status_code == 200 and status.json()["scopes"][0]["state"] == "not_started"
        assert client.post("/v1/filesystem/desktop", headers=headers, json={"action": "pause"}).status_code == 200
        exclusion = client.post("/v1/filesystem/exclusions", headers=headers, json={"path": str(visible), "excluded": True})
        assert exclusion.status_code == 200
        search = client.post("/v1/execute", headers=headers,
                             json={"toolName": "win_search_files", "contextSession": "test-session", "args": {}})
        assert search.json()["data"]["matches"] == []
        restored = client.post("/v1/filesystem/exclusions", headers=headers, json={"path": str(visible), "excluded": False})
        assert restored.status_code == 200
        search = client.post("/v1/execute", headers=headers,
                             json={"toolName": "win_search_files", "contextSession": "test-session",
                                   "args": {"query": "result.dat", "match": "exact"}})
        assert search.json()["data"]["matches"][0]["reference"].startswith("file_")


@pytest.mark.skipif(os.name != "nt", reason="Windows Shell dispatch contract")
def test_open_reports_dispatched_even_when_target_exists(tmp_path, monkeypatch):
    from app.capabilities.filesystem import handle_open_path

    path = tmp_path / "fixture.txt"
    path.touch()
    dispatched = []
    monkeypatch.setattr(os, "startfile", lambda target, operation, **options: dispatched.append(str(target)))
    result = asyncio.run(handle_open_path({"path": str(path)}, SecurityKernel(fixture_config(tmp_path))))
    assert dispatched == [str(path)]
    assert result["outcome"] == "dispatched" and result["verified"] is False


@pytest.mark.parametrize("name, code", [("fixture.docm", "EXECUTABLE_PATH_BLOCKED"), ("fixture.unknown", "FILE_TYPE_OPEN_BLOCKED")])
def test_shell_disallows_unsafe_or_unknown_types_before_dispatch(tmp_path, monkeypatch, name, code):
    from app.capabilities.filesystem import handle_open_path

    path = tmp_path / name
    path.touch()
    if os.name == "nt":
        monkeypatch.setattr(os, "startfile", lambda *_: pytest.fail("Shell dispatch should not occur"))
    with pytest.raises(SecurityError) as failure:
        asyncio.run(handle_open_path({"path": str(path)}, SecurityKernel(fixture_config(tmp_path))))
    assert failure.value.code == code


@pytest.mark.skipif(os.name != "nt", reason="native Windows notification test")
def test_native_watcher_updates_catalog_on_windows(tmp_path):
    root = tmp_path / "watched"
    root.mkdir()
    catalog = FileCatalog(SecurityKernel(fixture_config(root)), str(tmp_path / "index.db"))
    catalog.start()

    def until(condition):
        deadline = time.monotonic() + 8
        while not condition():
            assert time.monotonic() < deadline
            time.sleep(0.05)

    try:
        until(lambda: catalog.status()["scopes"][0]["watching"])
        initial = root / "new-device-catalog-fixture"
        final = root / "renamed-fixture"
        initial.touch()
        until(lambda: initial in catalog.candidates([root], {}, 10)[0])
        initial.rename(final)
        until(lambda: catalog.candidates([root], {}, 10)[0] == [final])
        final.unlink()
        until(lambda: not catalog.candidates([root], {}, 10)[0])
        assert scoped_object(catalog.security, root).directory
    finally:
        catalog.close()
