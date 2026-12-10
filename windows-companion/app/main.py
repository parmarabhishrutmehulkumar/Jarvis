from __future__ import annotations

import hmac

import asyncio
import json
import os
import platform
import sys
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Dict, Literal, Optional, Set

import uvicorn
from fastapi import Depends, FastAPI, Header, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from .audit_db import AuditDatabase
from .capabilities.registry import CapabilityRegistry
from .config import CompanionConfig, PROTOCOL_VERSION, load_config
from .lifecycle import (
    CompanionLifecycleService,
    DuplicateInstanceError,
    SingleInstanceLock,
    WakeWordConfig,
)
from .security import SecurityError, SecurityKernel
from .notepad_progress import NotepadProgress
from .tray import CompanionSystemTray


class AuthSessionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    sharedSecret: str = Field(min_length=1, max_length=512)
    clientName: str = Field(default="project-x-server", min_length=1, max_length=64)


class ExecuteToolRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    toolName: str = Field(min_length=1, max_length=80)
    args: Dict[str, Any] = Field(default_factory=dict)
    requestId: Optional[str] = Field(default=None, max_length=64)
    approvalGranted: bool = Field(default=False)
    approvalProof: Optional[str] = Field(default=None, max_length=64)
    timeoutSeconds: Optional[float] = Field(default=None, ge=1.0, le=60.0)
    contextSession: Optional[str] = Field(default=None, min_length=1, max_length=120)


class CatalogControlRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: Literal["pause", "resume", "cancel", "refresh", "clear"]


class CatalogExclusionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    path: str = Field(min_length=1, max_length=32760)
    excluded: bool


class UpdatePermissionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: Optional[bool] = None
    requireConfirmation: Optional[bool] = None


class ResolveApprovalRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    approved: bool


class EmergencyStopRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    reason: str = Field(default="User triggered emergency stop", max_length=200)


class UpdatePolicyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    allowScreenCapture: Optional[bool] = None
    allowCloudVisualDisclosure: Optional[bool] = None
    allowBrowserAutomation: Optional[bool] = None
    allowGuiAutomation: Optional[bool] = None
    allowDevWorkspaceWrite: Optional[bool] = None
    blockedApps: Optional[list[str]] = None
    allowedApps: Optional[list[str]] = None


class LifecycleConfigPatchRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    wakeWordEnabled: Optional[bool] = None
    wakePhrase: Optional[str] = Field(default=None, min_length=2, max_length=48)
    sensitivity: Optional[float] = Field(default=None, ge=0.1, le=0.95)
    muted: Optional[bool] = None
    postSpeechCooldownMs: Optional[int] = Field(default=None, ge=250, le=5000)


class FolderGrantRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    path: str = Field(min_length=1, max_length=32760)
    access: Literal["read", "read_write"]


class RunProgressRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    text: str = Field(min_length=1, max_length=6000)


class PermissionPresetRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: bool


ROUTINE_PRESETS = {
    "desktop": ("win_discover_apps", "win_launch_app", "win_switch_app", "win_list_windows", "win_focus_window", "win_volume"),
    "file_read": ("win_list_folder", "win_search_files", "win_file_metadata", "win_read_document", "win_discover_storage"),
    "file_create": ("win_create_folder", "win_write_file"),
}


class LifecycleCommandRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: str = Field(min_length=1, max_length=40)
    payload: Dict[str, Any] = Field(default_factory=dict)


class WebSocketHub:
    def __init__(self) -> None:
        self._clients: Set[WebSocket] = set()
        self._lock = asyncio.Lock()

    async def connect(self, ws: WebSocket) -> None:
        await ws.accept()
        async with self._lock:
            self._clients.add(ws)

    async def disconnect(self, ws: WebSocket) -> None:
        async with self._lock:
            self._clients.discard(ws)

    async def broadcast(self, message: Dict[str, Any]) -> None:
        raw = json.dumps(message, default=str)
        async with self._lock:
            targets = list(self._clients)
        stale: list[WebSocket] = []
        for ws in targets:
            try:
                await ws.send_text(raw)
            except Exception:
                stale.append(ws)
        if stale:
            async with self._lock:
                for ws in stale:
                    self._clients.discard(ws)


def create_app(
    config: Optional[CompanionConfig] = None,
    *,
    enable_background_lifecycle: bool = False,
    on_shutdown_requested=None,
) -> FastAPI:
    cfg = config or load_config(require_secret=True)
    audit_db = AuditDatabase(cfg.db_path)
    security = SecurityKernel(cfg)
    persisted_policy = audit_db.get_policy_map()
    security.disabled = persisted_policy.get("assistantDisabled") is True
    security.folder_grants = persisted_policy.get("folderGrants", {})
    security.filesystem_exclusions = tuple(Path(path) for path in persisted_policy.get("filesystemExclusions", []))
    notepad = NotepadProgress(Path(cfg.db_path).resolve().parent / "task-progress", security)
    emergency_paused_assistant = False

    def set_disabled(disabled: bool) -> None:
        if not disabled and security.is_emergency_stop_active():
            raise SecurityError("EMERGENCY_STOP_ACTIVE", "Reset emergency stop before enabling OPHION.")
        audit_db.set_policy_values({"assistantDisabled": disabled})
        security.disabled = disabled
        if disabled:
            security.cancel_active_tasks()

    ws_hub = WebSocketHub()
    registry = CapabilityRegistry(cfg, security, audit_db, publish_event=ws_hub.broadcast)
    lifecycle = CompanionLifecycleService(
        wake_config=WakeWordConfig(
            enabled=cfg.wake_word_enabled,
            phrase=cfg.wake_phrase,
            sensitivity=cfg.wake_word_sensitivity,
            model_dir=cfg.wake_word_model_dir,
        ),
        publish_async=ws_hub.broadcast,
        disabled=security.disabled,
        on_disabled_changed=set_disabled,
        on_exit_requested=(lambda: on_shutdown_requested(False)) if on_shutdown_requested else None,
        on_restart_requested=(lambda: on_shutdown_requested(True)) if on_shutdown_requested else None,
    )
    tray_holder: Dict[str, Any] = {"tray": None}

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        loop = asyncio.get_running_loop()
        lifecycle.bind_event_loop(loop)
        if enable_background_lifecycle:
            lifecycle.startup(loop)
            registry.file_catalog.start()
            if cfg.tray_enabled:
                tray = CompanionSystemTray(
                    lifecycle=lifecycle,
                    app_url=cfg.app_url,
                    loop=loop,
                    on_exit=lambda: os.kill(os.getpid(), 15),
                )
                tray_holder["tray"] = tray
                tray.start()
        yield
        if tray_holder["tray"] is not None:
            tray_holder["tray"].stop()
        security.cancel_active_tasks()
        lifecycle.shutdown()
        await asyncio.to_thread(registry.file_catalog.close)
        await registry.browser_manager.close_all()
        audit_db.close()

    app = FastAPI(
        title="OPHION Secure Windows Companion",
        version=PROTOCOL_VERSION,
        lifespan=lifespan,
    )

    app.add_middleware(
        CORSMiddleware,
        allow_origins=cfg.allowed_origins,
        allow_credentials=False,
        allow_methods=["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
        allow_headers=["Authorization", "Content-Type"],
    )

    app.state.config = cfg
    app.state.audit_db = audit_db
    app.state.security = security
    app.state.registry = registry
    app.state.ws_hub = ws_hub
    app.state.lifecycle = lifecycle

    @app.exception_handler(SecurityError)
    async def security_error_handler(_request: Request, exc: SecurityError) -> JSONResponse:
        return JSONResponse(
            status_code=exc.status_code,
            content={"ok": False, "errorCode": exc.code, "error": exc.message},
        )

    def _enforce_rate_limit(request: Request) -> None:
        client_ip = request.client.host if request.client else "loopback"
        if not security.rate_limiter.check(f"api:{client_ip}"):
            raise HTTPException(status_code=429, detail="Rate limit exceeded")

    async def require_auth(
        request: Request,
        authorization: Optional[str] = Header(default=None),
        origin: Optional[str] = Header(default=None),
    ) -> Dict[str, Any]:
        _enforce_rate_limit(request)
        security.validate_origin(origin)
        if not authorization or not authorization.startswith("Bearer "):
            raise SecurityError("UNAUTHORIZED", "Bearer session token is required.", 401)
        token = authorization[7:].strip()
        return security.verify_session_token(token)

    @app.get("/v1/health")
    async def health(request: Request, origin: Optional[str] = Header(default=None)) -> Dict[str, Any]:
        security.validate_origin(origin)
        return {
            "ok": True,
            "service": "project-x-windows-companion",
            "protocolVersion": cfg.protocol_version,
            "platform": sys.platform,
            "windowsHost": sys.platform == "win32",
            "machine": platform.node(),
            "emergencyStop": security.get_emergency_stop_state(),
            "authorizedFolderKeys": list(security.authorized_roots()),
        }

    @app.post("/v1/auth/session")
    async def create_session(
        body: AuthSessionRequest,
        request: Request,
        origin: Optional[str] = Header(default=None),
    ) -> Dict[str, Any]:
        security.validate_origin(origin)
        client_ip = request.client.host if request.client else "loopback"
        if not security.auth_rate_limiter.check(f"auth:{client_ip}"):
            raise HTTPException(status_code=429, detail="Too many authentication attempts")

        if not security.verify_shared_secret(body.sharedSecret):
            raise SecurityError("INVALID_CREDENTIALS", "Invalid companion shared secret.", 401)

        token, expires_at = security.mint_session_token(body.clientName)
        return {
            "ok": True,
            "sessionToken": token,
            "expiresAt": expires_at,
            "protocolVersion": cfg.protocol_version,
            "platform": sys.platform,
            "windowsHost": sys.platform == "win32",
            "authorizedFolders": {key: str(path) for key, path in security.authorized_roots().items()},
        }

    @app.get("/v1/capabilities")
    async def list_capabilities(_auth: Dict[str, Any] = Depends(require_auth)) -> Dict[str, Any]:
        return {
            "ok": True,
            "protocolVersion": cfg.protocol_version,
            "platform": sys.platform,
            "windowsHost": sys.platform == "win32",
            "authorizedFolders": {key: str(path) for key, path in security.authorized_roots().items()},
            "emergencyStop": security.get_emergency_stop_state(),
            "capabilities": registry.list_capabilities(),
        }

    @app.patch("/v1/permissions/{tool_name}")
    async def update_permission(
        tool_name: str,
        body: UpdatePermissionRequest,
        _auth: Dict[str, Any] = Depends(require_auth),
    ) -> Dict[str, Any]:
        updated = await registry.update_permission(
            tool_name,
            enabled=body.enabled,
            require_confirmation=body.requireConfirmation,
        )
        return {"ok": True, "permission": updated}

    @app.post("/v1/execute")
    async def execute_tool(
        body: ExecuteToolRequest,
        _auth: Dict[str, Any] = Depends(require_auth),
    ) -> JSONResponse:
        delegation_key = os.environ.get("PROJECT_X_APPROVAL_DELEGATION_KEY")
        delegated = bool(
            delegation_key and body.approvalGranted and body.requestId and body.approvalProof
            and hmac.compare_digest(
                hmac.new(delegation_key.encode(), body.requestId.encode(), "sha256").hexdigest(),
                body.approvalProof,
            )
        )
        outcome = await registry.execute(
            tool_name=body.toolName,
            raw_args=body.args,
            request_id=body.requestId,
            approval_granted=delegated,
            timeout_seconds=body.timeoutSeconds,
            context_session=body.contextSession,
        )
        status_code = 200
        if not outcome.get("ok"):
            code = outcome.get("errorCode")
            if code in ("INVALID_ARGUMENTS", "INVALID_PATH", "INVALID_URL"):
                status_code = 400
            elif code in (
                "TOOL_DISABLED", "ASSISTANT_DISABLED", "EMERGENCY_STOP_ACTIVE", "PATH_OUTSIDE_SANDBOX",
                "PATH_WRITE_NOT_AUTHORIZED", "WINDOWS_ACCESS_DENIED", "REPARSE_BLOCKED", "DOMAIN_NOT_APPROVED",
            ):
                status_code = 403
            elif code == "APPROVAL_REQUIRED":
                status_code = 202
        return JSONResponse(status_code=status_code, content=outcome)

    @app.get("/v1/approvals")
    async def list_approvals(_auth: Dict[str, Any] = Depends(require_auth)) -> Dict[str, Any]:
        return {"ok": True, "approvals": audit_db.list_pending_approvals()}

    @app.post("/v1/approvals/{approval_id}/resolve")
    async def resolve_approval(
        approval_id: str,
        body: ResolveApprovalRequest,
        _auth: Dict[str, Any] = Depends(require_auth),
    ) -> Dict[str, Any]:
        if body.approved and (security.disabled or security.is_emergency_stop_active()):
            raise SecurityError("EXECUTION_STOPPED", "Enable OPHION and reset emergency stop before approving execution.")
        existing = audit_db.get_pending_approval(approval_id)
        if not existing:
            raise HTTPException(status_code=404, detail="Pending approval not found")
        if existing["status"] != "pending":
            raise HTTPException(status_code=409, detail=f"Approval is already {existing['status']}")

        resolved = audit_db.resolve_pending_approval(approval_id, body.approved)
        if not resolved:
            raise HTTPException(status_code=409, detail="Approval has already been resolved")
        await ws_hub.broadcast({"type": "approval_resolved", "approval": resolved})

        if resolved["status"] != "approved":
            audit_db.record_audit(
                entry_id=f"aud_{uuid.uuid4().hex[:12]}",
                request_id=existing["requestId"],
                tool_name=existing["toolName"],
                status="rejected",
                summary=f"User rejected '{existing['toolName']}' (approvalId={approval_id}).",
                args=existing["args"],
                error_code="APPROVAL_REJECTED",
                error_message="Rejected by user",
                verified=False,
                duration_ms=0,
            )
            return {"ok": True, "approval": resolved, "execution": None}

        outcome = await registry.execute(
            tool_name=existing["toolName"],
            raw_args=existing["args"],
            request_id=existing["requestId"],
            approval_granted=True,
            context_session=existing["contextSession"],
        )
        return {"ok": True, "approval": resolved, "execution": outcome}

    @app.post("/v1/cancel/{request_id}")
    async def cancel_request(request_id: str, _auth: Dict[str, Any] = Depends(require_auth)) -> Dict[str, Any]:
        cancelled = security.cancel_request(request_id)
        return {"ok": True, "requestId": request_id, "cancelled": cancelled}

    @app.post("/v1/emergency-stop")
    async def emergency_stop(
        body: Optional[EmergencyStopRequest] = None,
        _auth: Dict[str, Any] = Depends(require_auth),
    ) -> Dict[str, Any]:
        nonlocal emergency_paused_assistant
        reason = body.reason if body else "User triggered emergency stop"
        cancelled_count = security.trigger_emergency_stop(reason)
        if not lifecycle.disabled:
            emergency_paused_assistant = True
            await lifecycle.handle_command("pause", {})
        state = security.get_emergency_stop_state()
        audit_db.record_audit(
            entry_id=f"aud_{uuid.uuid4().hex[:12]}",
            request_id=f"estop_{uuid.uuid4().hex[:8]}",
            tool_name="emergency_stop",
            status="emergency_stop",
            summary=f"Emergency stop activated ({cancelled_count} active task(s) cancelled): {reason}",
            args={"reason": reason},
            verified=True,
            duration_ms=0,
        )
        await ws_hub.broadcast({"type": "emergency_stop", **state, "cancelledCount": cancelled_count})
        return {"ok": True, "cancelledCount": cancelled_count, "emergencyStop": state}

    @app.post("/v1/emergency-stop/reset")
    async def reset_emergency_stop(_auth: Dict[str, Any] = Depends(require_auth)) -> Dict[str, Any]:
        nonlocal emergency_paused_assistant
        security.reset_emergency_stop()
        if emergency_paused_assistant:
            emergency_paused_assistant = False
            await lifecycle.handle_command("resume", {})
        state = security.get_emergency_stop_state()
        await ws_hub.broadcast({"type": "emergency_stop_reset", **state})
        return {"ok": True, "emergencyStop": state}

    @app.get("/v1/audit")
    async def get_audit(limit: int = 80, _auth: Dict[str, Any] = Depends(require_auth)) -> Dict[str, Any]:
        return {
            "ok": True,
            "entries": audit_db.list_audit(limit=limit),
        }

    @app.get("/v1/environment")
    async def get_environment(
        includeUiTree: bool = True,
        includeOcr: bool = False,
        _auth: Dict[str, Any] = Depends(require_auth),
    ) -> JSONResponse:
        outcome = await registry.execute(
            tool_name="win_observe_environment",
            raw_args={"includeUiTree": includeUiTree, "includeOcr": includeOcr, "maxElements": 35},
        )
        return JSONResponse(status_code=200 if outcome.get("ok") else 501, content=outcome)

    @app.get("/v1/policy")
    async def get_policy(_auth: Dict[str, Any] = Depends(require_auth)) -> Dict[str, Any]:
        return {
            "ok": True,
            "policy": security.get_effective_policy(audit_db.get_policy_map()),
        }

    @app.patch("/v1/policy")
    async def update_policy(
        body: UpdatePolicyRequest,
        _auth: Dict[str, Any] = Depends(require_auth),
    ) -> Dict[str, Any]:
        patch = {k: v for k, v in body.model_dump().items() if v is not None}
        if patch:
            audit_db.set_policy_values(patch)
        effective = security.get_effective_policy(audit_db.get_policy_map())
        await ws_hub.broadcast({"type": "policy_updated", "policy": effective})
        return {"ok": True, "policy": effective}

    def folder_access() -> Dict[str, Any]:
        return {
            "ok": True,
            "configuredRoots": [{"id": key, "path": str(path)} for key, path
                                in security.authorized_roots(allow_grants=False).items()],
            "grants": [{"id": key, **grant} for key, grant in security.folder_grants.items()],
        }

    @app.get("/v1/folder-access")
    async def get_folder_access(_auth: Dict[str, Any] = Depends(require_auth)) -> Dict[str, Any]:
        return folder_access()

    @app.post("/v1/folder-access")
    async def grant_folder_access(
        body: FolderGrantRequest, _auth: Dict[str, Any] = Depends(require_auth),
    ) -> Dict[str, Any]:
        key, grant = await asyncio.to_thread(security.prepare_folder_grant, body.path, body.access)
        updated = {**security.folder_grants, key: grant}
        audit_db.set_policy_values({"folderGrants": updated})
        security.folder_grants = updated
        security.filesystem_policy_generation += 1
        return folder_access()

    @app.delete("/v1/folder-access/{grant_id}")
    async def revoke_folder_access(
        grant_id: str, _auth: Dict[str, Any] = Depends(require_auth),
    ) -> Dict[str, Any]:
        updated = {key: grant for key, grant in security.folder_grants.items() if key != grant_id}
        audit_db.set_policy_values({"folderGrants": updated})
        security.folder_grants = updated
        security.filesystem_policy_generation += 1
        await asyncio.to_thread(registry.file_catalog.synchronize)
        return folder_access()

    @app.get("/v1/filesystem")
    async def filesystem_status(_auth: Dict[str, Any] = Depends(require_auth)) -> Dict[str, Any]:
        from .windows_storage import known_folders, local_storage
        catalog, volumes, folders = await asyncio.gather(
            asyncio.to_thread(registry.file_catalog.status),
            asyncio.to_thread(local_storage, security.authorized_roots()),
            asyncio.to_thread(known_folders),
        )
        return {**catalog, "volumes": volumes, "knownFolders": {key: str(path) for key, path in folders.items()},
                "exclusions": [str(path) for path in security.filesystem_exclusions]}

    @app.post("/v1/filesystem/exclusions")
    async def change_filesystem_exclusion(
        body: CatalogExclusionRequest, _auth: Dict[str, Any] = Depends(require_auth),
    ) -> Dict[str, Any]:
        if body.excluded:
            path, _ = await asyncio.to_thread(security.resolve_confined_path, body.path, allow_executable_target=True)
            updated = (*security.filesystem_exclusions, path)
        else:
            path = Path(body.path)
            updated = tuple(entry for entry in security.filesystem_exclusions if entry != path)
        audit_db.set_policy_values({"filesystemExclusions": [str(entry) for entry in dict.fromkeys(updated)]})
        security.filesystem_exclusions = tuple(dict.fromkeys(updated))
        security.filesystem_policy_generation += 1
        if body.excluded:
            await asyncio.to_thread(registry.file_catalog.purge_tree, path)
        for key, root in security.authorized_roots().items():
            if path.is_relative_to(root):
                await asyncio.to_thread(registry.file_catalog.changes, key, None)
        return {"ok": True, "exclusions": [str(entry) for entry in security.filesystem_exclusions]}

    @app.post("/v1/filesystem/{scope_id}")
    async def control_filesystem_catalog(
        scope_id: str, body: CatalogControlRequest, _auth: Dict[str, Any] = Depends(require_auth),
    ) -> Dict[str, Any]:
        await asyncio.to_thread(registry.file_catalog.control, scope_id, body.action)
        return await asyncio.to_thread(registry.file_catalog.status)

    @app.put("/v1/run-progress/{run_id}")
    async def publish_run_progress(
        run_id: uuid.UUID, body: RunProgressRequest, _auth: Dict[str, Any] = Depends(require_auth),
    ) -> Dict[str, Any]:
        result = await asyncio.to_thread(notepad.update, str(run_id), body.text)
        return {"ok": True, **result}

    @app.put("/v1/permission-presets/{preset}")
    async def update_permission_preset(
        preset: str, body: PermissionPresetRequest, _auth: Dict[str, Any] = Depends(require_auth),
    ) -> Dict[str, Any]:
        names = ROUTINE_PRESETS.get(preset)
        if not names:
            raise SecurityError("UNKNOWN_PERMISSION_PRESET", "Unknown routine permission preset.", 404)
        known = {tool["name"] for tool in registry.list_capabilities()}
        if not set(names).issubset(known):
            raise SecurityError("CAPABILITY_UNAVAILABLE", "A capability in this preset is unavailable.", 501)
        changes = audit_db.set_permission_overrides([(name, body.enabled, False) for name in names])
        for permission in changes:
            await ws_hub.broadcast({"type": "permission_updated", **permission})
        return {"ok": True, "permissions": changes}

    @app.get("/v1/undo-history")
    async def get_undo_history(limit: int = 30, _auth: Dict[str, Any] = Depends(require_auth)) -> Dict[str, Any]:
        return {"ok": True, "entries": audit_db.list_undo_entries(limit=limit)}

    @app.get("/v1/lifecycle/status")
    async def get_lifecycle_status(_auth: Dict[str, Any] = Depends(require_auth)) -> Dict[str, Any]:
        return {"ok": True, "lifecycle": lifecycle.get_status()}

    @app.patch("/v1/lifecycle/config")
    async def patch_lifecycle_config(
        body: LifecycleConfigPatchRequest,
        _auth: Dict[str, Any] = Depends(require_auth),
    ) -> Dict[str, Any]:
        patch: Dict[str, Any] = {}
        if body.wakeWordEnabled is not None:
            patch["enabled"] = body.wakeWordEnabled
        if body.wakePhrase is not None:
            patch["phrase"] = body.wakePhrase
        if body.sensitivity is not None:
            patch["sensitivity"] = body.sensitivity
        if body.muted is not None:
            patch["muted"] = body.muted
        if body.postSpeechCooldownMs is not None:
            patch["post_speech_cooldown_ms"] = body.postSpeechCooldownMs
        status = lifecycle.update_config(patch)
        await ws_hub.broadcast({"type": "lifecycle_updated", "lifecycle": status})
        return {"ok": True, "lifecycle": status}

    @app.post("/v1/lifecycle/command")
    async def run_lifecycle_command(
        body: LifecycleCommandRequest,
        _auth: Dict[str, Any] = Depends(require_auth),
    ) -> Dict[str, Any]:
        nonlocal emergency_paused_assistant
        if body.action == "resume" and security.is_emergency_stop_active():
            raise SecurityError("EMERGENCY_STOP_ACTIVE", "Reset emergency stop before enabling OPHION.")
        if body.action == "pause":
            emergency_paused_assistant = False
        try:
            status = await lifecycle.handle_command(body.action, body.payload)
        except TimeoutError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        return {"ok": True, "lifecycle": status}

    @app.websocket("/v1/ws")
    async def companion_ws(websocket: WebSocket) -> None:
        origin = websocket.headers.get("origin")
        try:
            security.validate_origin(origin)
            auth_header = websocket.headers.get("authorization", "")
            token = auth_header[7:].strip() if auth_header.startswith("Bearer ") else ""
            security.verify_session_token(token)
        except SecurityError as exc:
            await websocket.close(code=4401, reason=exc.message[:120])
            return

        await ws_hub.connect(websocket)
        try:
            await websocket.send_text(
                json.dumps(
                    {
                        "type": "connected",
                        "protocolVersion": cfg.protocol_version,
                        "platform": sys.platform,
                        "windowsHost": sys.platform == "win32",
                        "emergencyStop": security.get_emergency_stop_state(),
                    }
                )
            )
            while True:
                msg = await websocket.receive_text()
                if msg.strip() == "ping":
                    await websocket.send_text(json.dumps({"type": "pong"}))
        except WebSocketDisconnect:
            pass
        finally:
            await ws_hub.disconnect(websocket)

    return app


def run_server() -> None:
    lock = SingleInstanceLock()
    try:
        lock.acquire()
    except DuplicateInstanceError as exc:
        print(f"[OPHION Companion] {exc}", file=sys.stderr)
        sys.exit(2)

    restart = False
    try:
        cfg = load_config(require_secret=True)
        def shutdown(restart_requested: bool) -> None:
            nonlocal restart
            restart = restart_requested
            server.should_exit = True

        app = create_app(cfg, enable_background_lifecycle=True, on_shutdown_requested=shutdown)
        server = uvicorn.Server(uvicorn.Config(app, host=cfg.host, port=cfg.port, log_level=os.environ.get("COMPANION_LOG_LEVEL", "info")))
        parent_pid = os.environ.get("PROJECT_X_DESKTOP_PARENT_PID")
        if parent_pid is not None:
            import threading
            import psutil

            def watch_parent() -> None:
                try:
                    psutil.Process(int(parent_pid)).wait()
                except psutil.NoSuchProcess:
                    pass
                finally:
                    server.should_exit = True

            threading.Thread(target=watch_parent, daemon=True).start()
        server.run()
    finally:
        lock.release()
    if restart:
        if parent_pid:
            sys.exit(75)
        os.execv(sys.executable, [sys.executable, "-m", "app.main"])


if __name__ == "__main__":
    from dotenv import load_dotenv

    load_dotenv(encoding="utf-8-sig")
    if sys.platform == "win32":
        import ctypes
        # Keep UIA, Win32, screenshots and input in physical desktop pixels.
        ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
    run_server()
