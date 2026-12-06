from __future__ import annotations

import asyncio
import importlib.util
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

COMPANION_ROOT = Path(__file__).resolve().parent.parent
if str(COMPANION_ROOT) not in sys.path:
    sys.path.insert(0, str(COMPANION_ROOT))

from app.audit_db import AuditDatabase
from app.capabilities.filesystem import handle_create_folder, handle_list_folder
from app.config import CompanionConfig, validate_loopback_host
from app.security import FILE_ATTRIBUTE_REPARSE_POINT, SecurityError, SecurityKernel

HAS_FASTAPI = all(
    importlib.util.find_spec(pkg) is not None
    for pkg in ("fastapi", "pydantic", "httpx", "psutil")
)


def make_test_config(temp_dir: Path) -> CompanionConfig:
    desktop = temp_dir / "Desktop"
    documents = temp_dir / "Documents"
    downloads = temp_dir / "Downloads"
    desktop.mkdir(parents=True, exist_ok=True)
    documents.mkdir(parents=True, exist_ok=True)
    downloads.mkdir(parents=True, exist_ok=True)
    return CompanionConfig(
        host="127.0.0.1",
        port=8765,
        shared_secret="super-secure-test-secret-0123456789",
        token_ttl_seconds=3600,
        allowed_origins=["http://127.0.0.1:3000", "http://localhost:3000"],
        authorized_folders={
            "desktop": str(desktop.resolve()),
            "documents": str(documents.resolve()),
            "downloads": str(downloads.resolve()),
        },
        allowed_web_domains=["github.com", "google.com", "docs.python.org"],
        allow_any_public_https=False,
        db_path=str((temp_dir / "companion.db").resolve()),
        rate_limit_per_minute=120,
        default_timeout_seconds=10.0,
    )


class TestCompanionSecurityKernel(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.tmp_path = Path(self.tmp.name)
        self.config = make_test_config(self.tmp_path)
        self.security = SecurityKernel(self.config)
        self.db = AuditDatabase(self.config.db_path)

    def tearDown(self) -> None:
        self.db.close()
        self.tmp.cleanup()

    def test_loopback_host_validation(self) -> None:
        self.assertEqual(validate_loopback_host("127.0.0.1"), "127.0.0.1")
        self.assertEqual(validate_loopback_host("localhost"), "localhost")
        self.assertEqual(validate_loopback_host("::1"), "::1")
        with self.assertRaises(ValueError):
            validate_loopback_host("0.0.0.0")
        with self.assertRaises(ValueError):
            validate_loopback_host("192.168.1.50")

    def test_session_auth_token_lifecycle(self) -> None:
        self.assertTrue(self.security.verify_shared_secret(self.config.shared_secret))
        self.assertFalse(self.security.verify_shared_secret("wrong-secret"))

        token, expires_at = self.security.mint_session_token("test-client")
        self.assertGreater(expires_at, 0)
        payload = self.security.verify_session_token(token)
        self.assertEqual(payload["sub"], "test-client")

        # Tampered signature
        body, sig = token.split(".", 1)
        bad_token = f"{body}.{'A' * len(sig)}"
        with self.assertRaises(SecurityError) as ctx:
            self.security.verify_session_token(bad_token)
        self.assertEqual(ctx.exception.code, "UNAUTHORIZED")

    def test_origin_validation(self) -> None:
        self.security.validate_origin("http://localhost:3000")
        self.security.validate_origin("http://127.0.0.1:3000/")
        with self.assertRaises(SecurityError) as ctx:
            self.security.validate_origin("https://untrusted-site.example")
        self.assertEqual(ctx.exception.code, "ORIGIN_FORBIDDEN")

    def test_path_confinement_blocks_traversal_unc_reserved_symlinks_and_junctions(self) -> None:
        resolved, root_key = self.security.resolve_confined_path("Desktop/Research")
        self.assertEqual(root_key, "desktop")
        self.assertTrue(str(resolved).endswith("Research"))

        for bad_path, expected_code in [
            ("Desktop/../Windows/System32", "PATH_TRAVERSAL"),
            ("\\\\192.168.1.2\\share\\secret", "UNC_BLOCKED"),
            ("Desktop/CON.txt", "RESERVED_DEVICE_NAME"),
            ("Desktop/NUL", "RESERVED_DEVICE_NAME"),
            ("/etc/passwd", "PATH_OUTSIDE_SANDBOX"),
            ("Desktop/payload.ps1", "EXECUTABLE_PATH_BLOCKED"),
        ]:
            with self.assertRaises(SecurityError, msg=f"Expected rejection for {bad_path}") as ctx:
                self.security.resolve_confined_path(bad_path)
            self.assertEqual(ctx.exception.code, expected_code)

        # Symlink escape check (when OS supports creating symlinks)
        outside = self.tmp_path / "outside"
        outside.mkdir(parents=True, exist_ok=True)
        link_path = Path(self.config.authorized_folders["desktop"]) / "escape_link"
        try:
            os.symlink(outside, link_path)
            with self.assertRaises(SecurityError) as ctx:
                self.security.resolve_confined_path("Desktop/escape_link", allow_executable_target=True)
            self.assertIn(ctx.exception.code, ("PATH_OUTSIDE_SANDBOX", "REPARSE_BLOCKED"))
        except (OSError, NotImplementedError):
            pass

        # Mocked Windows NTFS Junction reparse point check
        junction_dir = Path(self.config.authorized_folders["desktop"]) / "JunctionTarget"
        junction_dir.mkdir(exist_ok=True)
        real_lstat = os.lstat

        def fake_lstat(path, *args, **kwargs):
            res = real_lstat(path, *args, **kwargs)
            if str(path).endswith("JunctionTarget"):
                return SimpleNamespace(st_mode=res.st_mode, st_file_attributes=FILE_ATTRIBUTE_REPARSE_POINT)
            return res

        with patch("app.security.os.lstat", side_effect=fake_lstat):
            with self.assertRaises(SecurityError) as ctx:
                self.security.resolve_confined_path("Desktop/JunctionTarget", allow_executable_target=True)
            self.assertEqual(ctx.exception.code, "REPARSE_BLOCKED")

    def test_website_url_validation(self) -> None:
        self.assertEqual(self.security.validate_website_url("github.com/project"), "https://github.com/project")
        for bad_url in [
            "file:///C:/Windows/win.ini",
            "javascript:alert(1)",
            "http://github.com",
            "https://localhost:3000",
            "https://169.254.169.254/latest/meta-data",
            "https://192.168.0.1/admin",
            "https://unapproved-domain.example/phish",
        ]:
            with self.assertRaises(SecurityError, msg=f"Expected URL rejection for {bad_url}"):
                self.security.validate_website_url(bad_url)

    def test_confined_folder_create_and_list_execution(self) -> None:
        created = asyncio.run(
            handle_create_folder({"folderName": "Research", "parentPath": "Desktop"}, self.security)
        )
        self.assertTrue(created["created"])
        self.assertTrue(created["verified"])
        self.assertTrue(Path(created["path"]).is_dir())

        listed = asyncio.run(handle_list_folder({"path": "Desktop", "limit": 50}, self.security))
        self.assertTrue(listed["verified"])
        names = [e["name"] for e in listed["entries"]]
        self.assertIn("Research", names)

    def test_audit_db_and_emergency_stop_state(self) -> None:
        self.db.record_audit(
            entry_id="aud_test_1",
            request_id="req_1",
            tool_name="win_create_folder",
            status="verified",
            summary="Created Research",
            args={"folderName": "Research"},
            verified=True,
            duration_ms=12,
        )
        logs = self.db.list_audit(10)
        self.assertEqual(len(logs), 1)
        self.assertEqual(logs[0]["toolName"], "win_create_folder")
        self.assertTrue(logs[0]["verified"])

        self.db.set_permission_override("win_launch_app", False, True)
        ov = self.db.get_permission_override("win_launch_app")
        self.assertIsNotNone(ov)
        self.assertFalse(ov["enabled"])
        self.assertTrue(ov["requireConfirmation"])

        self.security.trigger_emergency_stop("Unit test halt")
        self.assertTrue(self.security.is_emergency_stop_active())
        self.security.reset_emergency_stop()
        self.assertFalse(self.security.is_emergency_stop_active())


@unittest.skipUnless(HAS_FASTAPI, "fastapi/pydantic/httpx/psutil not installed in host python")
class TestCompanionFastAPIEndpoints(unittest.TestCase):
    def setUp(self) -> None:
        from fastapi.testclient import TestClient
        from app.main import create_app

        self.tmp = tempfile.TemporaryDirectory()
        self.config = make_test_config(Path(self.tmp.name))
        self.app = create_app(self.config)
        self.client = TestClient(self.app)

    def tearDown(self) -> None:
        self.client.close()
        self.tmp.cleanup()

    def test_auth_capabilities_execute_and_emergency_stop_flow(self) -> None:
        health = self.client.get("/v1/health")
        self.assertEqual(health.status_code, 200)
        self.assertEqual(health.json()["protocolVersion"], "1.0.0")

        # Missing auth blocked
        unauth = self.client.get("/v1/capabilities")
        self.assertEqual(unauth.status_code, 401)

        # Exchange secret
        auth_res = self.client.post(
            "/v1/auth/session",
            json={"sharedSecret": self.config.shared_secret, "clientName": "node-test"},
        )
        self.assertEqual(auth_res.status_code, 200)
        token = auth_res.json()["sessionToken"]
        headers = {"Authorization": f"Bearer {token}"}

        caps = self.client.get("/v1/capabilities", headers=headers)
        self.assertEqual(caps.status_code, 200)
        names = [c["name"] for c in caps.json()["capabilities"]]
        self.assertEqual(len(names), 11)
        self.assertIn("win_create_folder", names)

        # Execute folder creation
        exec_res = self.client.post(
            "/v1/execute",
            headers=headers,
            json={"toolName": "win_create_folder", "args": {"folderName": "Research", "parentPath": "Desktop"}},
        )
        self.assertEqual(exec_res.status_code, 200)
        self.assertTrue(exec_res.json()["verified"])

        # Require confirmation toggle
        perm_res = self.client.patch(
            "/v1/permissions/win_create_folder",
            headers=headers,
            json={"enabled": True, "requireConfirmation": True},
        )
        self.assertEqual(perm_res.status_code, 200)
        gated = self.client.post(
            "/v1/execute",
            headers=headers,
            json={"toolName": "win_create_folder", "args": {"folderName": "BlockedUntilApproved"}},
        )
        self.assertEqual(gated.status_code, 202)
        self.assertTrue(gated.json()["requiresApproval"])

        # Emergency stop blocks execution until reset
        estop = self.client.post("/v1/emergency-stop", headers=headers, json={"reason": "Test stop"})
        self.assertEqual(estop.status_code, 200)
        blocked = self.client.post(
            "/v1/execute",
            headers=headers,
            json={"toolName": "win_list_folder", "args": {"path": "Desktop"}},
        )
        self.assertEqual(blocked.status_code, 403)
        self.assertEqual(blocked.json()["errorCode"], "EMERGENCY_STOP_ACTIVE")


if __name__ == "__main__":
    unittest.main(verbosity=2)
