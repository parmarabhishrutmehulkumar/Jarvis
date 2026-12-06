from __future__ import annotations

import asyncio
import time
import uuid
from typing import Any, Awaitable, Callable, Dict, List, Optional

from pydantic import ValidationError

from ..audit_db import AuditDatabase
from ..config import CompanionConfig
from ..security import SecurityError, SecurityKernel
from .apps import (
    handle_discover_apps,
    handle_is_app_running,
    handle_launch_app,
    handle_list_running_apps,
)
from .browser import handle_open_website
from .filesystem import handle_create_folder, handle_list_folder, handle_open_path
from .schemas import (
    ActiveWindowArgs,
    CompanionCapabilitySpec,
    CreateFolderArgs,
    DiscoverAppsArgs,
    IsAppRunningArgs,
    LaunchAppArgs,
    ListFolderArgs,
    ListRunningAppsArgs,
    ListWindowsArgs,
    OpenPathArgs,
    OpenWebsiteArgs,
    SystemMetricsArgs,
)
from .system_info import handle_system_metrics
from .windows_ui import handle_active_window, handle_list_windows

EventPublisher = Callable[[Dict[str, Any]], Awaitable[None]]


class CapabilityRegistry:
    """Manages all 11 deterministic Windows capabilities, permission overrides, timeouts, cancellation, and SQLite audit logs."""

    def __init__(
        self,
        config: CompanionConfig,
        security: SecurityKernel,
        audit_db: AuditDatabase,
        publish_event: Optional[EventPublisher] = None,
    ) -> None:
        self.config = config
        self.security = security
        self.audit_db = audit_db
        self._publish_event = publish_event
        self._specs: Dict[str, CompanionCapabilitySpec] = self._build_specs()

    def set_event_publisher(self, publisher: EventPublisher) -> None:
        self._publish_event = publisher

    async def _emit(self, event_type: str, payload: Dict[str, Any]) -> None:
        if self._publish_event is not None:
            try:
                await self._publish_event(
                    {
                        "type": event_type,
                        "timestamp": int(time.time() * 1000),
                        **payload,
                    }
                )
            except Exception:
                pass

    def _build_specs(self) -> Dict[str, CompanionCapabilitySpec]:
        specs = [
            CompanionCapabilitySpec(
                name="win_discover_apps",
                description="Discover installed Windows applications from the registry, App Paths, Start Menu shortcuts, and approved built-in apps.",
                category="windows",
                permission="win_apps",
                risk_level="low",
                read_only=True,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=12.0,
                args_model=DiscoverAppsArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "query": {"type": "string", "description": "Optional app name filter", "maxLength": 100},
                        "limit": {"type": "number", "description": "Maximum results (1-200)", "minimum": 1, "maximum": 200},
                    },
                    "required": [],
                },
                handler=lambda args: handle_discover_apps(args, self.config),
            ),
            CompanionCapabilitySpec(
                name="win_launch_app",
                description="Launch an approved Windows application by name or alias and verify it started using process telemetry.",
                category="windows",
                permission="win_apps",
                risk_level="medium",
                read_only=False,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=15.0,
                args_model=LaunchAppArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "appName": {"type": "string", "description": "Approved Windows application name (e.g. Notepad, Calculator, Chrome, VS Code)", "minLength": 1, "maxLength": 120},
                    },
                    "required": ["appName"],
                },
                handler=lambda args: handle_launch_app(args, self.config),
            ),
            CompanionCapabilitySpec(
                name="win_list_running_apps",
                description="List currently running Windows processes sorted by memory usage.",
                category="windows",
                permission="win_apps",
                risk_level="low",
                read_only=True,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=10.0,
                args_model=ListRunningAppsArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "query": {"type": "string", "description": "Optional process name filter", "maxLength": 100},
                        "limit": {"type": "number", "description": "Maximum processes (1-100)", "minimum": 1, "maximum": 100},
                    },
                    "required": [],
                },
                handler=lambda args: handle_list_running_apps(args, self.config),
            ),
            CompanionCapabilitySpec(
                name="win_is_app_running",
                description="Check whether a specific Windows application is currently running and return matching PIDs.",
                category="windows",
                permission="win_apps",
                risk_level="low",
                read_only=True,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=8.0,
                args_model=IsAppRunningArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "appName": {"type": "string", "description": "Application or process name to check", "minLength": 1, "maxLength": 120},
                    },
                    "required": ["appName"],
                },
                handler=lambda args: handle_is_app_running(args, self.config),
            ),
            CompanionCapabilitySpec(
                name="win_open_website",
                description="Open an approved HTTPS website in the user's default Windows browser.",
                category="windows",
                permission="win_browser",
                risk_level="medium",
                read_only=False,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=10.0,
                args_model=OpenWebsiteArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "url": {"type": "string", "description": "Approved HTTPS URL or domain", "minLength": 4, "maxLength": 2048},
                    },
                    "required": ["url"],
                },
                handler=lambda args: handle_open_website(args, self.security),
            ),
            CompanionCapabilitySpec(
                name="win_list_folder",
                description="List files and subfolders inside an authorized Windows folder (Desktop, Documents, Downloads, or configured folders).",
                category="windows",
                permission="win_files_read",
                risk_level="low",
                read_only=True,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=10.0,
                args_model=ListFolderArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "path": {"type": "string", "description": "Authorized folder path such as Desktop, Desktop/Research, Documents, or Downloads", "minLength": 1, "maxLength": 260},
                        "limit": {"type": "number", "description": "Maximum entries to list (1-500)", "minimum": 1, "maximum": 500},
                    },
                    "required": [],
                },
                handler=lambda args: handle_list_folder(args, self.security),
            ),
            CompanionCapabilitySpec(
                name="win_create_folder",
                description="Create a new folder inside an authorized Windows folder (Desktop, Documents, Downloads) and verify it exists on disk.",
                category="windows",
                permission="win_files_write",
                risk_level="medium",
                read_only=False,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=10.0,
                args_model=CreateFolderArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "folderName": {"type": "string", "description": "New folder name", "minLength": 1, "maxLength": 120},
                        "parentPath": {"type": "string", "description": "Authorized parent folder (defaults to Desktop)", "minLength": 1, "maxLength": 260},
                    },
                    "required": ["folderName"],
                },
                handler=lambda args: handle_create_folder(args, self.security),
            ),
            CompanionCapabilitySpec(
                name="win_open_path",
                description="Open an authorized non-executable file or folder on Windows (folders open in File Explorer).",
                category="windows",
                permission="win_files_read",
                risk_level="medium",
                read_only=False,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=10.0,
                args_model=OpenPathArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "path": {"type": "string", "description": "Authorized file or folder path (e.g. Desktop/Research)", "minLength": 1, "maxLength": 260},
                    },
                    "required": ["path"],
                },
                handler=lambda args: handle_open_path(args, self.security),
            ),
            CompanionCapabilitySpec(
                name="win_system_metrics",
                description="Retrieve real-time CPU, RAM, battery, and disk storage telemetry from the Windows machine.",
                category="windows",
                permission="win_system_metrics",
                risk_level="low",
                read_only=True,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=8.0,
                args_model=SystemMetricsArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "includeDisks": {"type": "boolean", "description": "Include disk partition usage"},
                        "includeBattery": {"type": "boolean", "description": "Include battery status if available"},
                    },
                    "required": [],
                },
                handler=lambda args: handle_system_metrics(args),
            ),
            CompanionCapabilitySpec(
                name="win_active_window",
                description="Retrieve the currently focused foreground Windows application and window title.",
                category="windows",
                permission="win_windows_ui",
                risk_level="low",
                read_only=True,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=6.0,
                args_model=ActiveWindowArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "includeProcessPath": {"type": "boolean", "description": "Include foreground executable path"},
                    },
                    "required": [],
                },
                handler=lambda args: handle_active_window(args),
            ),
            CompanionCapabilitySpec(
                name="win_list_windows",
                description="List currently open visible Windows application windows with their titles and foreground status.",
                category="windows",
                permission="win_windows_ui",
                risk_level="low",
                read_only=True,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=8.0,
                args_model=ListWindowsArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "query": {"type": "string", "description": "Optional window title or process filter", "maxLength": 100},
                        "limit": {"type": "number", "description": "Maximum windows to return (1-100)", "minimum": 1, "maximum": 100},
                    },
                    "required": [],
                },
                handler=lambda args: handle_list_windows(args),
            ),
        ]
        return {spec.name: spec for spec in specs}

    def get_effective_permission(self, spec: CompanionCapabilitySpec) -> Dict[str, Any]:
        override = self.audit_db.get_permission_override(spec.name)
        if override is not None:
            return {
                "enabled": override["enabled"],
                "requireConfirmation": override["requireConfirmation"],
                "updatedAt": override["updatedAt"],
            }
        return {
            "enabled": spec.default_enabled,
            "requireConfirmation": spec.default_require_confirmation,
            "updatedAt": None,
        }

    def list_capabilities(self) -> List[Dict[str, Any]]:
        overrides = self.audit_db.list_permission_overrides()
        items: List[Dict[str, Any]] = []
        for spec in self._specs.values():
            ov = overrides.get(spec.name)
            enabled = ov["enabled"] if ov else spec.default_enabled
            require_confirmation = ov["requireConfirmation"] if ov else spec.default_require_confirmation
            items.append(
                {
                    "name": spec.name,
                    "description": spec.description,
                    "category": spec.category,
                    "permission": spec.permission,
                    "riskLevel": spec.risk_level,
                    "readOnly": spec.read_only,
                    "enabled": enabled,
                    "requireConfirmation": require_confirmation,
                    "timeoutMs": int(spec.timeout_seconds * 1000),
                    "inputSchema": spec.input_schema,
                }
            )
        return items

    async def update_permission(
        self, tool_name: str, *, enabled: Optional[bool] = None, require_confirmation: Optional[bool] = None
    ) -> Dict[str, Any]:
        spec = self._specs.get(tool_name)
        if spec is None:
            raise SecurityError("UNKNOWN_TOOL", f"Unknown companion capability '{tool_name}'.", 404)
        current = self.get_effective_permission(spec)
        next_enabled = current["enabled"] if enabled is None else bool(enabled)
        next_confirm = (
            current["requireConfirmation"] if require_confirmation is None else bool(require_confirmation)
        )
        saved = self.audit_db.set_permission_override(tool_name, next_enabled, next_confirm)
        await self._emit("permission_updated", saved)
        return saved

    async def execute(
        self,
        *,
        tool_name: str,
        raw_args: Dict[str, Any],
        request_id: Optional[str] = None,
        approval_granted: bool = False,
        timeout_seconds: Optional[float] = None,
    ) -> Dict[str, Any]:
        req_id = request_id or f"wreq_{uuid.uuid4().hex[:12]}"
        started = time.monotonic()

        if self.security.is_emergency_stop_active():
            entry = self.audit_db.record_audit(
                entry_id=f"aud_{uuid.uuid4().hex[:12]}",
                request_id=req_id,
                tool_name=tool_name,
                status="blocked",
                summary=f"Blocked '{tool_name}': emergency stop is active.",
                args=raw_args,
                error_code="EMERGENCY_STOP_ACTIVE",
                error_message="Emergency stop is active on Windows Companion.",
                verified=False,
                duration_ms=0,
            )
            await self._emit("tool_error", {"requestId": req_id, "toolName": tool_name, "errorCode": "EMERGENCY_STOP_ACTIVE"})
            return {
                "ok": False,
                "requestId": req_id,
                "toolName": tool_name,
                "verified": False,
                "errorCode": "EMERGENCY_STOP_ACTIVE",
                "error": "Emergency stop is active on Windows Companion. Reset emergency stop before executing tools.",
                "summary": f"Blocked '{tool_name}' because emergency stop is active.",
                "auditId": entry["id"],
            }

        spec = self._specs.get(tool_name)
        if spec is None:
            raise SecurityError("UNKNOWN_TOOL", f"Unknown Windows capability '{tool_name}'.", 404)

        perm = self.get_effective_permission(spec)
        if not perm["enabled"]:
            entry = self.audit_db.record_audit(
                entry_id=f"aud_{uuid.uuid4().hex[:12]}",
                request_id=req_id,
                tool_name=tool_name,
                status="denied",
                summary=f"Tool '{tool_name}' is disabled by companion permission settings.",
                args=raw_args,
                error_code="TOOL_DISABLED",
                error_message=f"Tool '{tool_name}' is disabled.",
                verified=False,
                duration_ms=0,
            )
            await self._emit("tool_error", {"requestId": req_id, "toolName": tool_name, "errorCode": "TOOL_DISABLED"})
            return {
                "ok": False,
                "requestId": req_id,
                "toolName": tool_name,
                "verified": False,
                "errorCode": "TOOL_DISABLED",
                "error": f"Capability '{tool_name}' is currently disabled in Windows Companion settings.",
                "summary": f"Tool '{tool_name}' is disabled.",
                "auditId": entry["id"],
            }

        try:
            validated_model = spec.args_model.model_validate(raw_args or {})
            clean_args = validated_model.model_dump()
        except ValidationError as exc:
            msg = "; ".join(f"{'.'.join(str(p) for p in err['loc']) or 'args'}: {err['msg']}" for err in exc.errors())
            entry = self.audit_db.record_audit(
                entry_id=f"aud_{uuid.uuid4().hex[:12]}",
                request_id=req_id,
                tool_name=tool_name,
                status="error",
                summary=f"Invalid arguments for '{tool_name}': {msg}",
                args=raw_args or {},
                error_code="INVALID_ARGUMENTS",
                error_message=msg,
                verified=False,
                duration_ms=0,
            )
            await self._emit("tool_error", {"requestId": req_id, "toolName": tool_name, "errorCode": "INVALID_ARGUMENTS"})
            return {
                "ok": False,
                "requestId": req_id,
                "toolName": tool_name,
                "verified": False,
                "errorCode": "INVALID_ARGUMENTS",
                "error": msg,
                "summary": f"Invalid arguments for '{tool_name}': {msg}",
                "auditId": entry["id"],
            }

        if perm["requireConfirmation"] and not approval_granted:
            approval_id = f"wappr_{uuid.uuid4().hex[:10]}"
            reason = f"Confirmation gate is enabled for '{tool_name}'."
            pending = self.audit_db.save_pending_approval(
                approval_id=approval_id,
                request_id=req_id,
                tool_name=tool_name,
                args=clean_args,
                reason=reason,
            )
            self.audit_db.record_audit(
                entry_id=f"aud_{uuid.uuid4().hex[:12]}",
                request_id=req_id,
                tool_name=tool_name,
                status="awaiting_approval",
                summary=f"'{tool_name}' requires user confirmation (approvalId={approval_id}).",
                args=clean_args,
                error_code="APPROVAL_REQUIRED",
                error_message=reason,
                verified=False,
                duration_ms=0,
            )
            await self._emit("approval_required", pending)
            return {
                "ok": False,
                "requestId": req_id,
                "toolName": tool_name,
                "requiresApproval": True,
                "approvalId": approval_id,
                "verified": False,
                "errorCode": "APPROVAL_REQUIRED",
                "error": reason,
                "summary": f"Approval required before executing '{tool_name}'.",
            }

        await self._emit("tool_started", {"requestId": req_id, "toolName": tool_name, "args": clean_args})
        effective_timeout = min(
            max(1.0, float(timeout_seconds or spec.timeout_seconds)),
            60.0,
        )

        current_task = asyncio.current_task()
        if current_task is not None:
            self.security.register_task(req_id, current_task)

        try:
            result = await asyncio.wait_for(spec.handler(clean_args), timeout=effective_timeout)
            duration_ms = int((time.monotonic() - started) * 1000)
            verified = bool(result.get("verified", True))
            summary = self._summarize_result(tool_name, result)
            entry = self.audit_db.record_audit(
                entry_id=f"aud_{uuid.uuid4().hex[:12]}",
                request_id=req_id,
                tool_name=tool_name,
                status="verified" if verified else "completed",
                summary=summary,
                args=clean_args,
                result=result,
                verified=verified,
                duration_ms=duration_ms,
            )
            await self._emit(
                "tool_verified",
                {
                    "requestId": req_id,
                    "toolName": tool_name,
                    "verified": verified,
                    "summary": summary,
                    "durationMs": duration_ms,
                    "auditId": entry["id"],
                },
            )
            return {
                "ok": True,
                "requestId": req_id,
                "toolName": tool_name,
                "verified": verified,
                "summary": summary,
                "data": result,
                "durationMs": duration_ms,
                "auditId": entry["id"],
            }
        except asyncio.CancelledError:
            duration_ms = int((time.monotonic() - started) * 1000)
            self.audit_db.record_audit(
                entry_id=f"aud_{uuid.uuid4().hex[:12]}",
                request_id=req_id,
                tool_name=tool_name,
                status="cancelled",
                summary=f"Execution of '{tool_name}' was cancelled.",
                args=clean_args,
                error_code="CANCELLED",
                error_message="Request cancelled or emergency stopped.",
                verified=False,
                duration_ms=duration_ms,
            )
            await self._emit("tool_error", {"requestId": req_id, "toolName": tool_name, "errorCode": "CANCELLED"})
            return {
                "ok": False,
                "requestId": req_id,
                "toolName": tool_name,
                "verified": False,
                "errorCode": "CANCELLED",
                "error": f"Execution of '{tool_name}' was cancelled.",
                "summary": f"Cancelled '{tool_name}'.",
                "durationMs": duration_ms,
            }
        except asyncio.TimeoutError:
            duration_ms = int((time.monotonic() - started) * 1000)
            self.audit_db.record_audit(
                entry_id=f"aud_{uuid.uuid4().hex[:12]}",
                request_id=req_id,
                tool_name=tool_name,
                status="error",
                summary=f"'{tool_name}' timed out after {effective_timeout:.1f}s.",
                args=clean_args,
                error_code="TIMEOUT",
                error_message=f"Timed out after {effective_timeout:.1f}s",
                verified=False,
                duration_ms=duration_ms,
            )
            await self._emit("tool_error", {"requestId": req_id, "toolName": tool_name, "errorCode": "TIMEOUT"})
            return {
                "ok": False,
                "requestId": req_id,
                "toolName": tool_name,
                "verified": False,
                "errorCode": "TIMEOUT",
                "error": f"Capability '{tool_name}' timed out after {effective_timeout:.1f}s.",
                "summary": f"'{tool_name}' timed out.",
                "durationMs": duration_ms,
            }
        except SecurityError as exc:
            duration_ms = int((time.monotonic() - started) * 1000)
            self.audit_db.record_audit(
                entry_id=f"aud_{uuid.uuid4().hex[:12]}",
                request_id=req_id,
                tool_name=tool_name,
                status="denied" if exc.status_code == 403 else "error",
                summary=exc.message,
                args=clean_args,
                error_code=exc.code,
                error_message=exc.message,
                verified=False,
                duration_ms=duration_ms,
            )
            await self._emit("tool_error", {"requestId": req_id, "toolName": tool_name, "errorCode": exc.code, "error": exc.message})
            return {
                "ok": False,
                "requestId": req_id,
                "toolName": tool_name,
                "verified": False,
                "errorCode": exc.code,
                "error": exc.message,
                "summary": exc.message,
                "durationMs": duration_ms,
            }
        except Exception as exc:  # pragma: no cover
            duration_ms = int((time.monotonic() - started) * 1000)
            self.audit_db.record_audit(
                entry_id=f"aud_{uuid.uuid4().hex[:12]}",
                request_id=req_id,
                tool_name=tool_name,
                status="error",
                summary=f"Unexpected error in '{tool_name}': {exc}",
                args=clean_args,
                error_code="EXECUTION_ERROR",
                error_message=str(exc),
                verified=False,
                duration_ms=duration_ms,
            )
            await self._emit("tool_error", {"requestId": req_id, "toolName": tool_name, "errorCode": "EXECUTION_ERROR"})
            return {
                "ok": False,
                "requestId": req_id,
                "toolName": tool_name,
                "verified": False,
                "errorCode": "EXECUTION_ERROR",
                "error": str(exc),
                "summary": f"Execution failed for '{tool_name}': {exc}",
                "durationMs": duration_ms,
            }
        finally:
            self.security.unregister_task(req_id)

    @staticmethod
    def _summarize_result(tool_name: str, result: Dict[str, Any]) -> str:
        if tool_name == "win_discover_apps":
            return f"Discovered {result.get('totalMatched', 0)} approved/installed Windows apps."
        if tool_name == "win_launch_app":
            return f"Launched {result.get('appName')} (PID {result.get('pid')}, verified={result.get('verified')})."
        if tool_name == "win_list_running_apps":
            return f"Listed {len(result.get('processes', []))} running Windows processes ({result.get('totalProcesses', 0)} total)."
        if tool_name == "win_is_app_running":
            state = "running" if result.get("running") else "not running"
            return f"{result.get('appName')} is {state} ({result.get('matchCount', 0)} matching process(es))."
        if tool_name == "win_open_website":
            return f"Opened approved website {result.get('url')} (verified={result.get('verified')})."
        if tool_name == "win_list_folder":
            return f"Listed {result.get('totalEntries', 0)} item(s) in {result.get('path')}."
        if tool_name == "win_create_folder":
            action = "Verified existing folder" if result.get("alreadyExisted") else "Created and verified folder"
            return f"{action} at {result.get('path')}."
        if tool_name == "win_open_path":
            return f"Opened {result.get('kind', 'path')} at {result.get('path')} (verified={result.get('verified')})."
        if tool_name == "win_system_metrics":
            cpu = (result.get("cpu") or {}).get("percent")
            mem = (result.get("memory") or {}).get("percent")
            return f"System telemetry: CPU {cpu}%, RAM {mem}% used."
        if tool_name == "win_active_window":
            return f"Foreground window: {result.get('windowTitle') or 'None'} ({result.get('processName') or 'unknown'})."
        if tool_name == "win_list_windows":
            return f"Enumerated {result.get('totalWindows', 0)} visible open windows."
        return f"Executed {tool_name}."
