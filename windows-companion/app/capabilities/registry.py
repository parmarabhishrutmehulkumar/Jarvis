from __future__ import annotations

import asyncio
import time
import uuid
from pathlib import Path
from threading import Event
from typing import Any, Awaitable, Callable, Dict, List, Optional

from pydantic import ValidationError

from ..audit_db import AuditDatabase, undo_execution
from ..config import CompanionConfig
from ..security import SecurityError, SecurityKernel, execution_stop
from .apps import (
    handle_close_app,
    handle_discover_apps,
    handle_is_app_running,
    handle_launch_app,
    handle_list_running_apps,
    handle_switch_app,
)
from .browser import handle_open_website
from .file_catalog import FileCatalog
from .file_objects import file_session
from .pointer import handle_pointer
from ..windows_storage import local_storage
from .browser_automation import (
    BrowserSessionManager,
    handle_browser_download,
    handle_browser_interact,
    handle_browser_navigate,
    handle_browser_read_page,
    handle_browser_search,
    handle_browser_tabs,
)
from .clipboard import handle_clipboard_read, handle_clipboard_write
from .environment import (
    handle_capture_screen,
    handle_inspect_ui_tree,
    handle_observe_environment,
    handle_ocr_screen,
)
from .filesystem import (
    handle_create_folder,
    handle_file_metadata,
    handle_list_folder,
    handle_manage_file,
    handle_open_path,
    handle_read_document,
    handle_search_files,
    handle_undo_file_action,
    handle_write_file,
)
from .gui_automation import (
    handle_focus_window,
    handle_ui_click,
    handle_ui_scroll,
    handle_ui_shortcut,
    handle_ui_type,
    handle_user_browser_tabs,
)
from .schemas import (
    ActiveWindowArgs,
    BrowserDownloadArgs,
    BrowserInteractArgs,
    BrowserNavigateArgs,
    BrowserReadPageArgs,
    BrowserSearchArgs,
    BrowserTabsArgs,
    BrightnessArgs,
    CaptureScreenArgs,
    ClipboardReadArgs,
    ClipboardWriteArgs,
    CloseAppArgs,
    CompanionCapabilitySpec,
    CreateFolderArgs,
    DiscoverAppsArgs,
    DisplayInfoArgs,
    FileMetadataArgs,
    FocusWindowArgs,
    InspectUiTreeArgs,
    InspectWorkspaceArgs,
    IsAppRunningArgs,
    LaunchAppArgs,
    ListFolderArgs,
    ListRunningAppsArgs,
    ListWindowsArgs,
    ManageFileArgs,
    ObserveEnvironmentArgs,
    OcrScreenArgs,
    OpenDevWorkspaceArgs,
    OpenPathArgs,
    OpenWebsiteArgs,
    ReadDevLogsArgs,
    ReadDocumentArgs,
    RunDevPresetArgs,
    SearchFilesArgs,
    StrictModel,
    SwitchAppArgs,
    SystemMetricsArgs,
    UiClickArgs,
    UiScrollArgs,
    UiShortcutArgs,
    UiTypeArgs,
    PointerArgs,
    UndoFileActionArgs,
    UndoActionArgs,
    UserBrowserTabsArgs,
    VolumeArgs,
    WriteFileArgs,
)
from .system_control import handle_brightness, handle_display_info, handle_volume
from .system_info import handle_system_metrics
from .windows_ui import handle_active_window, handle_list_windows
from .workspace_dev import (
    handle_inspect_workspace,
    handle_open_dev_workspace,
    handle_read_dev_logs,
    handle_run_dev_preset,
)

EventPublisher = Callable[[Dict[str, Any]], Awaitable[None]]


def _result_schema(properties: Dict[str, Any], *, optional: tuple[str, ...] = ()) -> Dict[str, Any]:
    return {
        "type": "object",
        "properties": {name: {"type": value} if isinstance(value, str) else value
                       for name, value in properties.items()},
        "required": [name for name in properties if name not in optional],
    }


_WINDOW_RESULT = _result_schema({"hwnd": "integer", "pid": "integer", "processName": "string", "title": "string"})
_NULLABLE_INTEGER = {"type": ["integer", "null"]}



def _file_input_schema(model) -> dict:
    schema = model.model_json_schema()
    properties = {}
    for key, value in schema["properties"].items():
        data = next((part for part in value.get("anyOf", []) if part.get("type") != "null"), value)
        properties[key] = {**data, "type": "number" if data.get("type") == "integer" else data.get("type", "string")}
        if "description" in value:
            properties[key]["description"] = value["description"]
    return {"type": "object", "properties": properties, "required": schema.get("required", [])}


class CapabilityRegistry:
    """Manages all Phase 6 & 7 deterministic Windows capabilities, permissions, confirmations, timeouts, and SQLite audit logs."""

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
        self.browser_manager = BrowserSessionManager(config, security)
        catalog_path = ":memory:" if config.db_path == ":memory:" else str(
            Path(config.db_path).resolve().with_name("filesystem-catalog.db"))
        self.file_catalog = FileCatalog(security, catalog_path, config.catalog_max_mib)
        self._specs: Dict[str, CompanionCapabilitySpec] = self._build_specs()
        self._undo_lock = asyncio.Lock()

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

    async def _selected_file(self, args, handler):
        resolved = dict(args)
        if args.get("reference"):
            selected = await asyncio.to_thread(self.file_catalog.references.resolve, args["reference"], args.get("ordinal"),
                                               unchanged=handler is handle_read_document)
            resolved["path"] = str(selected.path)
            resolved["_expected_identity"] = selected.identity
            resolved["_expected_scope"] = selected.scope
            if handler is handle_read_document:
                resolved["_expected_content"] = (selected.info.st_size, selected.info.st_mtime_ns)
        result = await handler(resolved, self.security)
        if handler in (handle_list_folder, handle_file_metadata) and file_session.get():
            await asyncio.to_thread(self._attach_file_references, result)
        if handler is handle_read_document and args.get("reference") and file_session.get():
            result["reference"] = self.file_catalog.references.issue(selected)
        return result

    async def _search_files(self, args, approval_granted):
        if args.get("includePassages") and not approval_granted:
            raise SecurityError("APPROVAL_REQUIRED", "Sharing retrieved passages requires explicit approval.")
        return await handle_search_files(args, self.security, self.file_catalog)

    def _attach_file_references(self, result: dict) -> None:
        from .file_objects import scoped_object

        try:
            item = scoped_object(self.security, result["path"])
        except SecurityError:
            return
        result["reference"] = self.file_catalog.references.issue(item)
        if item.path.parent != item.path:
            try:
                result["parentReference"] = self.file_catalog.references.issue(scoped_object(self.security, item.path.parent))
            except SecurityError:
                pass
        if "entries" in result:
            for entry in result["entries"]:
                try:
                    child = scoped_object(self.security, item.path / entry["name"])
                except SecurityError:
                    continue
                entry["reference"] = self.file_catalog.references.issue(child)
            result["collection"] = self.file_catalog.references.collection(
                [entry.get("reference") for entry in result["entries"]])

    async def _storage(self, _args: dict) -> dict:
        roots = self.security.authorized_roots()
        volumes = await asyncio.to_thread(local_storage, roots)
        return {"verified": True, "volumes": volumes, "scopeIds": list(roots)}

    async def _developer_preset(self, args: dict) -> dict:
        if not self.security.get_effective_policy(self.audit_db.get_policy_map())["allowDevWorkspaceWrite"]:
            raise SecurityError("DEV_PRESETS_DISABLED", "Developer workspace presets are disabled by policy.")
        return await handle_run_dev_preset(args, self.security)

    def _build_specs(self) -> Dict[str, CompanionCapabilitySpec]:
        specs = [
            # --- Apps & Process Control ---
            CompanionCapabilitySpec(
                name="win_discover_apps",
                description="Dynamically discover installed Windows applications from the registry, App Paths, Start Menu shortcuts, Microsoft Store / packaged apps (AUMIDs), per-user execution aliases, and running processes. Supports fuzzy and alias matching; newly installed applications are found without code changes.",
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
                        "refreshCache": {"type": "boolean", "description": "Refresh Windows inventory after a recent installation"},
                        "limit": {"type": "number", "description": "Maximum results (1-200)", "minimum": 1, "maximum": 200},
                    },
                    "required": [],
                },
                handler=lambda args: handle_discover_apps(args, self.config),
            ),
            CompanionCapabilitySpec(
                name="win_launch_app",
                description="Launch or activate a discovered application by identity and verify its window. Default foreground. Use background only when the user requests preserving focus.",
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
                        "appName": {"type": "string", "description": "Approved Windows application name", "minLength": 1, "maxLength": 120},
                        "refreshCache": {"type": "boolean", "description": "Refresh the installed-app inventory"},
                        "exact": {"type": "boolean", "description": "Require an exact discovered app name or known alias"},
                        "mode": {"type": "string", "enum": ["foreground", "background"], "description": "Requested focus behavior"},
                    },
                    "required": ["appName"],
                },
                handler=lambda args: handle_launch_app(args, self.config, self.security, self.security.get_effective_policy(self.audit_db.get_policy_map())),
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
                        "appName": {"type": "string", "description": "Application or process name", "minLength": 1, "maxLength": 120},
                    },
                    "required": ["appName"],
                },
                handler=lambda args: handle_is_app_running(args, self.config),
            ),
            # --- Default Browser & Playwright Structured Browser ---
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
                        "mode": {"type": "string", "enum": ["foreground", "background"], "description": "Requested browser focus behavior"},
                    },
                    "required": ["url"],
                },
                handler=lambda args: handle_open_website(args, self.security),
            ),
            CompanionCapabilitySpec(
                name="win_browser_navigate",
                description="Navigate Playwright structured browser to an approved HTTPS URL and extract DOM/accessibility snapshot.",
                category="windows",
                permission="win_browser",
                risk_level="medium",
                read_only=False,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=25.0,
                args_model=BrowserNavigateArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "url": {"type": "string", "description": "Approved HTTPS URL", "minLength": 4, "maxLength": 2048},
                        "newTab": {"type": "boolean", "description": "Open in a new managed tab"},
                    },
                    "required": ["url"],
                },
                handler=lambda args: handle_browser_navigate(args, self.browser_manager, self.security, self.audit_db),
            ),
            CompanionCapabilitySpec(
                name="win_browser_search",
                description="Search the web via approved search engine in managed Playwright browser and extract structured results.",
                category="windows",
                permission="win_browser",
                risk_level="low",
                read_only=True,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=25.0,
                args_model=BrowserSearchArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "query": {"type": "string", "description": "Search query", "minLength": 1, "maxLength": 200},
                        "engine": {"type": "string", "description": "Search engine", "enum": ["duckduckgo", "google"]},
                    },
                    "required": ["query"],
                },
                handler=lambda args: handle_browser_search(args, self.browser_manager, self.security, self.audit_db),
            ),
            CompanionCapabilitySpec(
                name="win_browser_read_page",
                description="Read visible DOM text, links, and non-password controls from active managed browser tab.",
                category="windows",
                permission="win_browser",
                risk_level="low",
                read_only=True,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=12.0,
                args_model=BrowserReadPageArgs,
                input_schema={"type": "object", "properties": {}, "required": []},
                handler=lambda args: handle_browser_read_page(args, self.browser_manager, self.security, self.audit_db),
            ),
            CompanionCapabilitySpec(
                name="win_browser_tabs",
                description="List, switch, or close tabs in the ISOLATED Playwright browser session only. This does not see or touch the user's real Chrome/Edge/Brave/Firefox windows - use win_user_browser_tabs for those.",
                category="windows",
                permission="win_browser",
                risk_level="low",
                read_only=False,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=10.0,
                args_model=BrowserTabsArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "description": "Tab operation", "enum": ["list", "switch", "close"]},
                        "tabIndex": {"type": "number", "description": "Zero-based tab index", "minimum": 0, "maximum": 50},
                    },
                    "required": [],
                },
                handler=lambda args: handle_browser_tabs(args, self.browser_manager, self.security, self.audit_db),
            ),
            CompanionCapabilitySpec(
                name="win_browser_interact",
                description="Interact with authorized webpage DOM elements (click, fill, select, prepare_form, submit). Requires confirmation for submissions/purchases.",
                category="windows",
                permission="win_browser",
                risk_level="high",
                read_only=False,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=20.0,
                args_model=BrowserInteractArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "description": "DOM action", "enum": ["click", "fill", "select", "prepare_form", "submit"]},
                        "target": {"type": "string", "description": "Accessible button/link/field label", "minLength": 1, "maxLength": 140},
                        "value": {"type": "string", "description": "Text or option value to enter", "maxLength": 2000},
                        "role": {"type": "string", "description": "Optional ARIA role", "maxLength": 60},
                    },
                    "required": ["action", "target"],
                },
                handler=lambda args: handle_browser_interact(args, self.browser_manager, self.security, self.audit_db, approval_granted=False),
                handler_with_ctx=lambda args, approved: handle_browser_interact(args, self.browser_manager, self.security, self.audit_db, approval_granted=approved),
            ),
            CompanionCapabilitySpec(
                name="win_browser_download",
                description="Download a non-executable authorized file into the confined Downloads folder.",
                category="windows",
                permission="win_browser",
                risk_level="medium",
                read_only=False,
                default_enabled=True,
                default_require_confirmation=True,
                timeout_seconds=25.0,
                args_model=BrowserDownloadArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "url": {"type": "string", "description": "Approved HTTPS download URL", "minLength": 4, "maxLength": 2048},
                        "filename": {"type": "string", "description": "Safe destination filename", "maxLength": 120},
                    },
                    "required": ["url"],
                },
                handler=lambda args: handle_browser_download(args, self.browser_manager, self.security, self.audit_db),
            ),
            # --- Confined Filesystem & Documents ---
            CompanionCapabilitySpec(
                name="win_list_folder",
                description="List files and subfolders inside an authorized Windows folder.",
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
                        "path": {"type": "string", "description": "Authorized folder path (Desktop, Documents, Downloads)", "minLength": 1, "maxLength": 260},
                        "limit": {"type": "number", "description": "Maximum entries", "minimum": 1, "maximum": 500},
                    },
                    "required": [],
                },
                handler=lambda args: self._selected_file(args, handle_list_folder),
            ),
            CompanionCapabilitySpec(
                name="win_search_files",
                description="Find authorized files by name or content. Use metadata for names and properties, keyword for exact content terms, hybrid for meaning and media descriptions, or combined for native discovery alongside content search. Set contentQuery for content and optionally contentKind. Results are index-limited and provide opaque references and source locations. Read relevant files to substantiate an answer. Include passages only if needed and approved for disclosure.",
                category="windows",
                permission="win_files_read",
                risk_level="low",
                read_only=True,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=30.0,
                args_model=SearchFilesArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "path": {"type": "string", "description": "Optional authorized drive or folder to narrow the search", "minLength": 1, "maxLength": 260},
                        "query": {"type": "string", "description": "Filename or path filter", "maxLength": 120},
                        "extension": {"type": "string", "description": "File extension filter e.g. .json", "maxLength": 20},
                        "maxDepth": {"type": "number", "description": "Max folder depth (1-8)", "minimum": 1, "maximum": 8},
                        "limit": {"type": "number", "description": "Max matches (1-200)", "minimum": 1, "maximum": 200},
                    },
                    "required": [],
                },
                handler=lambda args: handle_search_files(args, self.security, self.file_catalog),
                handler_with_ctx=self._search_files,
            ),
            CompanionCapabilitySpec(
                name="win_discover_storage",
                description="Discover local Windows mounts, available capacity, and authorized scope IDs. Discovery never grants access.",
                category="windows", permission="win_files_read", risk_level="low", read_only=True,
                default_enabled=True, default_require_confirmation=False, timeout_seconds=8.0,
                args_model=StrictModel, input_schema={"type": "object", "properties": {}, "required": []},
                handler=self._storage,
            ),
            CompanionCapabilitySpec(
                name="win_file_metadata",
                description="Inspect confined file or folder size, timestamps, and SHA-256 hash.",
                category="windows",
                permission="win_files_read",
                risk_level="low",
                read_only=True,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=8.0,
                args_model=FileMetadataArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "path": {"type": "string", "description": "Authorized file or folder path", "minLength": 1, "maxLength": 260},
                    },
                    "required": ["path"],
                },
                handler=lambda args: self._selected_file(args, handle_file_metadata),
            ),
            CompanionCapabilitySpec(
                name="win_read_document",
                description="Read supported text, config, source, DOCX, XLSX, or PDF files inside authorized folders with secret redaction.",
                category="windows",
                permission="win_files_read",
                risk_level="low",
                read_only=True,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=12.0,
                args_model=ReadDocumentArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "path": {"type": "string", "description": "Authorized document path", "minLength": 1, "maxLength": 260},
                        "maxChars": {"type": "number", "description": "Maximum characters", "minimum": 500, "maximum": 20000},
                    },
                    "required": ["path"],
                },
                handler=lambda args: self._selected_file(args, handle_read_document),
            ),
            CompanionCapabilitySpec(
                name="win_create_folder",
                description="Create a new folder inside an authorized Windows folder and verify it exists on disk.",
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
                        "parentPath": {"type": "string", "description": "Authorized parent folder", "minLength": 1, "maxLength": 260},
                    },
                    "required": ["folderName"],
                },
                handler=lambda args: handle_create_folder(args, self.security, self.audit_db),
            ),
            CompanionCapabilitySpec(
                name="win_write_file",
                description="Create or write a safe document/report (.txt, .md, .json, .csv, .docx, .xlsx) inside authorized folders with overwrite protection.",
                category="windows",
                permission="win_files_write",
                risk_level="medium",
                read_only=False,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=12.0,
                args_model=WriteFileArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "path": {"type": "string", "description": "Destination file path in authorized folder", "minLength": 1, "maxLength": 260},
                        "content": {"type": "string", "description": "File content", "minLength": 1, "maxLength": 500000},
                        "overwrite": {"type": "boolean", "description": "Overwrite if existing (requires confirmation)"},
                    },
                    "required": ["path", "content"],
                },
                handler=lambda args: handle_write_file(args, self.security, self.audit_db, approval_granted=False),
                handler_with_ctx=lambda args, approved: handle_write_file(args, self.security, self.audit_db, approval_granted=approved),
            ),
            CompanionCapabilitySpec(
                name="win_manage_file",
                description="Rename, copy, or move files/folders inside authorized locations with overwrite protection and undo tracking.",
                category="windows",
                permission="win_files_write",
                risk_level="medium",
                read_only=False,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=15.0,
                args_model=ManageFileArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "description": "Operation", "enum": ["rename", "copy", "move"]},
                        "sourcePath": {"type": "string", "description": "Authorized source path", "minLength": 1, "maxLength": 260},
                        "destinationPath": {"type": "string", "description": "Authorized destination path", "minLength": 1, "maxLength": 260},
                    },
                    "required": ["action", "sourcePath", "destinationPath"],
                },
                handler=lambda args: handle_manage_file(args, self.security, self.audit_db, approval_granted=False),
                handler_with_ctx=lambda args, approved: handle_manage_file(args, self.security, self.audit_db, approval_granted=approved),
            ),
            CompanionCapabilitySpec(
                name="win_undo_file_action",
                description="Undo a recent reversible file creation, overwrite, rename, copy, or move recorded in companion undo journal.",
                category="windows",
                permission="win_files_write",
                risk_level="medium",
                read_only=False,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=10.0,
                args_model=UndoFileActionArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "undoId": {"type": "string", "description": "Optional specific undoId (defaults to most recent)", "maxLength": 64},
                    },
                    "required": [],
                },
                handler=lambda args: handle_undo_file_action(args, self.security, self.audit_db),
            ),
            CompanionCapabilitySpec(
                name="win_list_undo_actions",
                description="Find recent verified reversible operations and exact undo IDs for an explicit user undo request.",
                category="windows", permission="win_undo", risk_level="low", read_only=True,
                default_enabled=True, default_require_confirmation=False, timeout_seconds=4.0,
                args_model=DisplayInfoArgs, input_schema={"type": "object", "properties": {}, "required": []},
                handler=lambda args: self._list_undo_actions(),
            ),
            CompanionCapabilitySpec(
                name="win_undo_action",
                description="Undo one exact journaled reversible operation. Discover the undoId first, then use the ID corresponding to the user's request.",
                category="windows", permission="win_undo", risk_level="high", read_only=False,
                default_enabled=True, default_require_confirmation=True, timeout_seconds=10.0,
                args_model=UndoActionArgs,
                input_schema={"type": "object", "properties": {
                    "undoId": {"type": "string", "maxLength": 64},
                    "originalRequestId": {"type": "string", "maxLength": 128},
                }, "required": ["undoId"]},
                handler=lambda args: self._undo_action(args),
            ),
            CompanionCapabilitySpec(
                name="win_open_path",
                description="Open an authorized non-executable file or folder on Windows.",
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
                        "path": {"type": "string", "description": "Authorized file or folder path", "minLength": 1, "maxLength": 260},
                    },
                    "required": ["path"],
                },
                handler=lambda args: self._selected_file(args, handle_open_path),
            ),
            # --- System Telemetry & Environment Awareness ---
            CompanionCapabilitySpec(
                name="win_system_metrics",
                description="Retrieve real-time CPU, RAM, battery, and disk storage telemetry.",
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
                        "includeBattery": {"type": "boolean", "description": "Include battery status"},
                    },
                    "required": [],
                },
                handler=lambda args: handle_system_metrics(args),
            ),
            CompanionCapabilitySpec(
                name="win_active_window",
                description="Retrieve currently focused foreground Windows application and window title.",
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
                description="List currently open visible Windows application windows with titles and foreground status.",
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
                        "query": {"type": "string", "description": "Optional filter", "maxLength": 100},
                        "limit": {"type": "number", "description": "Max windows (1-100)", "minimum": 1, "maximum": 100},
                    },
                    "required": [],
                },
                handler=lambda args: handle_list_windows(args),
            ),
            CompanionCapabilitySpec(
                name="win_observe_environment",
                description="Unified environmental observation snapshot: active app/window, open windows, UIA accessibility elements, workspace context, and optional OCR.",
                category="windows",
                permission="win_windows_ui",
                risk_level="low",
                read_only=True,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=12.0,
                args_model=ObserveEnvironmentArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "includeUiTree": {"type": "boolean", "description": "Include Windows UIA interactive elements"},
                        "includeOcr": {"type": "boolean", "description": "Run local OCR if screen capture policy permits"},
                        "maxElements": {"type": "number", "description": "Max UI elements (5-120)", "minimum": 5, "maximum": 120},
                    },
                    "required": [],
                },
                handler=lambda args: handle_observe_environment(args, self.config, self.security, self.audit_db),
            ),
            CompanionCapabilitySpec(
                name="win_inspect_ui_tree",
                description="Inspect Windows UI Automation accessibility tree and interactive elements for active or named window.",
                category="windows",
                permission="win_windows_ui",
                risk_level="low",
                read_only=True,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=10.0,
                args_model=InspectUiTreeArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "hwnd": {"type": "number", "minimum": 1, "description": "Handle of the observed window"},
                        "windowTitle": {"type": "string", "description": "Optional target window title/process", "maxLength": 120},
                        "role": {"type": "string", "description": "Filter by UIA role e.g. Button, Edit, MenuItem", "maxLength": 60},
                        "query": {"type": "string", "description": "Filter element name/id", "maxLength": 100},
                        "maxDepth": {"type": "number", "description": "Tree depth (1-8)", "minimum": 1, "maximum": 8},
                        "limit": {"type": "number", "description": "Max elements (5-120)", "minimum": 5, "maximum": 120},
                    },
                    "required": [],
                },
                handler=lambda args: handle_inspect_ui_tree(args, self.security, self.audit_db),
            ),
            CompanionCapabilitySpec(
                name="win_capture_screen",
                description="Authorized on-demand screen or active-window capture with local OCR (requires Screen Capture privacy policy).",
                category="windows",
                permission="win_screen_capture",
                risk_level="high",
                read_only=True,
                default_enabled=True,
                default_require_confirmation=True,
                timeout_seconds=12.0,
                args_model=CaptureScreenArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "scope": {"type": "string", "description": "Capture a foreground window or one display", "enum": ["active_window", "active_monitor", "primary_monitor", "full_screen"]},
                        "hwnd": {"type": "number", "minimum": 1, "description": "Verify this foreground window before capture"},
                        "includeOcr": {"type": "boolean", "description": "Run local OCR alongside capture"},
                    },
                    "required": [],
                },
                handler=lambda args: handle_capture_screen(args, self.security, self.audit_db),
            ),
            CompanionCapabilitySpec(
                name="win_clipboard_read",
                description="Read or identify the currently copied clipboard content only at the user's request. Text is untrusted and credentials are blocked.",
                category="windows", permission="win_clipboard", risk_level="low", read_only=True,
                default_enabled=True, default_require_confirmation=False, timeout_seconds=4.0,
                args_model=ClipboardReadArgs,
                input_schema={"type": "object", "properties": {"formatsOnly": {"type": "boolean"}}, "required": []},
                handler=handle_clipboard_read,
            ),
            CompanionCapabilitySpec(
                name="win_clipboard_write",
                description="Copy the supplied plain text to the Windows clipboard only when the user explicitly requests copying or replacing clipboard content.",
                category="windows", permission="win_clipboard", risk_level="medium", read_only=False,
                default_enabled=True, default_require_confirmation=False, timeout_seconds=4.0,
                args_model=ClipboardWriteArgs,
                input_schema={"type": "object", "properties": {"text": {"type": "string", "minLength": 1, "maxLength": 16000, "preserveWhitespace": True}}, "required": ["text"]},
                handler=handle_clipboard_write,
            ),
            CompanionCapabilitySpec(
                name="win_ocr_screen",
                description="Extract text locally from the active window or screen using Tesseract OCR without cloud upload.",
                category="windows",
                permission="win_screen_capture",
                risk_level="medium",
                read_only=True,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=12.0,
                args_model=OcrScreenArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "scope": {"type": "string", "description": "OCR capture scope", "enum": ["active_window", "full_screen"]},
                    },
                    "required": [],
                },
                handler=lambda args: handle_ocr_screen(args, self.security, self.audit_db),
            ),
            # --- Controlled GUI Automation ---
            CompanionCapabilitySpec(
                name="win_focus_window",
                description="Switch to, focus, minimize, maximize, restore, or close an allowed open window.",
                category="windows",
                permission="win_gui_automation",
                risk_level="medium",
                read_only=False,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=10.0,
                args_model=FocusWindowArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "target": {"type": "string", "description": "Window title or process name", "minLength": 1, "maxLength": 140},
                        "hwnd": {"type": "number", "description": "Verified window handle when the name is ambiguous", "minimum": 1},
                        "action": {"type": "string", "description": "Window operation. Omit target only for an explicitly active minimize, maximize or restore.", "enum": ["focus", "minimize", "maximize", "restore", "close", "move", "resize", "snap", "monitor"]},
                        "x": {"type": "number", "description": "Screen x for move"},
                        "y": {"type": "number", "description": "Screen y for move"},
                        "width": {"type": "number", "description": "Width for resize", "minimum": 100, "maximum": 16000},
                        "height": {"type": "number", "description": "Height for resize", "minimum": 100, "maximum": 16000},
                        "edge": {"type": "string", "enum": ["left", "right"], "description": "Work-area edge for snap"},
                        "monitor": {"type": "number", "description": "1-based monitor in pointer observation order, left to right"},
                    },
                    "required": [],
                },
                handler=lambda args: handle_focus_window(args, self.security, self.audit_db),
            ),
            CompanionCapabilitySpec(
                name="win_ui_click",
                description="Find a Windows UI element by semantic name, role, or automationId inside a target window and click/invoke it. The target window (windowTitle, processHint or hwnd) must be resolved and verified foreground before any input.",
                category="windows",
                permission="win_gui_automation",
                risk_level="high",
                read_only=False,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=12.0,
                args_model=UiClickArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "elementName": {"type": "string", "description": "UI element name/label", "maxLength": 120},
                        "role": {"type": "string", "description": "Control role e.g. Button, MenuItem, TabItem", "maxLength": 60},
                        "automationId": {"type": "string", "description": "UIA AutomationId", "maxLength": 100},
                        "windowTitle": {"type": "string", "description": "Target window title", "maxLength": 140},
                        "processHint": {"type": "string", "description": "Target process name e.g. whatsapp, chrome", "maxLength": 80},
                        "hwnd": {"type": "number", "description": "Explicit window handle for unambiguous targeting"},
                        "allowCoordinateFallback": {"type": "boolean", "description": "Allow native click at a freshly resolved visible semantic control when Invoke is unavailable"},
                    },
                    "required": [],
                },
                handler=lambda args: handle_ui_click(args, self.security, self.audit_db),
            ),
            CompanionCapabilitySpec(
                name="win_ui_type",
                description="Type Unicode into a verified editor or text field in an explicit window. Identify the control by name/ID or use that window's verified focused editor. Read back the insertion where supported.",
                category="windows",
                permission="win_gui_automation",
                risk_level="high",
                read_only=False,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=12.0,
                args_model=UiTypeArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "text": {"type": "string", "description": "Text to type", "minLength": 1, "maxLength": 2000, "preserveWhitespace": True},
                        "elementName": {"type": "string", "description": "Target input element name", "maxLength": 120},
                        "automationId": {"type": "string", "description": "Target AutomationId", "maxLength": 100},
                        "windowTitle": {"type": "string", "description": "Target window title", "maxLength": 140},
                        "processHint": {"type": "string", "description": "Target process name e.g. whatsapp, chrome", "maxLength": 80},
                        "hwnd": {"type": "number", "description": "Explicit window handle for unambiguous targeting"},
                        "pressEnter": {"type": "boolean", "description": "Press Enter after typing"},
                        "mode": {"type": "string", "enum": ["replace", "insert"], "description": "Replace the entire field or insert at the current selection"},
                    },
                    "required": ["text"],
                },
                handler=lambda args: handle_ui_type(args, self.security, self.audit_db),
            ),
            CompanionCapabilitySpec(
                name="win_pointer",
                description="Observe the foreground window and current pointer, or move, hover, click, drag and scroll inside that window. Observe immediately before each action and carry its observation token and hwnd. Inspect the UI after input to verify its effect.",
                category="windows",
                permission="win_gui_automation",
                risk_level="medium",
                read_only=False,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=8.0,
                args_model=PointerArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "description": "Pointer operation", "enum": [
                            "observe", "move", "hover", "click", "right_click", "double_click",
                            "scroll", "horizontal_scroll", "drag"]},
                        "hwnd": {"type": "number", "minimum": 1, "description": "Observed foreground handle"},
                        "observation": {"type": "string", "description": "Fresh single-use pointer observation"},
                        "space": {"type": "string", "enum": ["screen", "window", "relative"],
                                  "description": "Screen pixels, offset from window bounds or offset from observed cursor"},
                        **{axis: {"type": "number", "minimum": -32768, "maximum": 32767,
                                  "description": f"{axis} coordinate"} for axis in ("x", "y", "endX", "endY")},
                        "steps": {"type": "number", "minimum": -12, "maximum": 12,
                                  "description": "Signed wheel steps, positive is up or right"},
                    },
                    "required": ["action"],
                },
                handler=lambda args: handle_pointer(args, self.security, self.audit_db, file_session.get()),
            ),
            CompanionCapabilitySpec(
                name="win_ui_scroll",
                description="Scroll an explicitly named Windows application window.",
                category="windows",
                permission="win_gui_automation",
                risk_level="low",
                read_only=False,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=8.0,
                args_model=UiScrollArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "direction": {"type": "string", "description": "Scroll direction", "enum": ["up", "down", "left", "right"]},
                        "amount": {"type": "number", "description": "Scroll steps (1-12)", "minimum": 1, "maximum": 12},
                        "windowTitle": {"type": "string", "description": "Target window", "maxLength": 140},
                        "processHint": {"type": "string", "description": "Target process name", "maxLength": 80},
                        "hwnd": {"type": "number", "description": "Explicit window handle"},
                    },
                    "required": [],
                },
                handler=lambda args: handle_ui_scroll(args, self.security, self.audit_db),
            ),
            CompanionCapabilitySpec(
                name="win_ui_shortcut",
                description="Send a safe allowlisted keyboard shortcut (e.g. ctrl+f, ctrl+s, escape) to an EXPLICITLY named target window (windowTitle, processHint or hwnd). The foreground window is verified before keys are sent; never fires into an unrelated window.",
                category="windows",
                permission="win_gui_automation",
                risk_level="medium",
                read_only=False,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=8.0,
                args_model=UiShortcutArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "shortcut": {"type": "string", "description": "Allowlisted shortcut combo", "minLength": 1, "maxLength": 40},
                        "windowTitle": {"type": "string", "description": "Target window title", "maxLength": 140},
                        "processHint": {"type": "string", "description": "Target process name e.g. chrome, whatsapp", "maxLength": 80},
                        "hwnd": {"type": "number", "description": "Explicit window handle"},
                    },
                    "required": ["shortcut"],
                },
                handler=lambda args: handle_ui_shortcut(args, self.security, self.audit_db),
            ),
            # --- Application-level management (generic, target-aware) ---
            CompanionCapabilitySpec(
                name="win_switch_app",
                description="Switch to, focus, minimize, maximize, or restore the open window of a named application (e.g. whatsapp, brave, vs code). Resolves the application's actual window first and verifies the foreground afterwards.",
                category="windows",
                permission="win_apps",
                risk_level="medium",
                read_only=False,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=10.0,
                args_model=SwitchAppArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "appName": {"type": "string", "description": "Application name or alias", "minLength": 1, "maxLength": 120},
                        "hwnd": {"type": "number", "description": "Exact window handle when multiple windows belong to this app", "minimum": 1},
                        "action": {"type": "string", "description": "focus, minimize, maximize or restore", "enum": ["focus", "minimize", "maximize", "restore"]},
                    },
                    "required": ["appName"],
                },
                handler=lambda args: handle_switch_app(args, self.config, self.security, self.security.get_effective_policy(self.audit_db.get_policy_map()), self.audit_db),
                output_schema=_result_schema({
                    "verified": "boolean", "switched": "boolean", "action": "string", "appName": "string",
                    "targetWindow": _WINDOW_RESULT, "foregroundAfter": "integer",
                }),
                output_description='Target window identity, requested action and verified resulting foreground or window state.',
            ),
            CompanionCapabilitySpec(
                name="win_close_app",
                description="Gracefully close a named application window (WM_CLOSE) and verify it is gone. Supply the exact handle when more than one window is open.",
                category="windows",
                permission="win_apps",
                risk_level="high",
                read_only=False,
                default_enabled=True,
                default_require_confirmation=True,
                timeout_seconds=12.0,
                args_model=CloseAppArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "appName": {"type": "string", "description": "Application name or alias", "minLength": 1, "maxLength": 120},
                        "hwnd": {"type": "number", "description": "Exact handle when multiple windows belong to the application", "minimum": 1},
                        "mode": {"type": "string", "description": "Close mode (graceful only)", "enum": ["graceful"]},
                    },
                    "required": ["appName"],
                },
                handler=lambda args: handle_close_app(args, self.config, self.security, self.security.get_effective_policy(self.audit_db.get_policy_map())),
                output_schema=_result_schema({
                    "verified": "boolean", "closed": "integer", "remainingWindows": "integer",
                    "appName": "string", "targetWindow": _WINDOW_RESULT,
                }),
                output_description='Target window identity and close verification.',
            ),
            # --- User browser tab management (real browser session, not Playwright) ---
            CompanionCapabilitySpec(
                name="win_user_browser_tabs",
                description="Manage tabs in the user's EXISTING browser session (Chrome, Edge, Brave, Firefox): list open tabs, select/activate a tab by title, or close one. Uses Windows UI Automation tab selection - it never types into webpage inputs and never touches the isolated Playwright session used by win_browser_* tools.",
                category="windows",
                permission="win_gui_automation",
                risk_level="medium",
                read_only=False,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=14.0,
                args_model=UserBrowserTabsArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "description": "list, select or close", "enum": ["list", "select", "close"]},
                        "browser": {"type": "string", "description": "chrome, edge, brave or firefox; defaults to the focused browser window", "maxLength": 40},
                        "hwnd": {"type": "number", "description": "Exact handle of the existing user browser window", "minimum": 1},
                        "tabTitle": {"type": "string", "description": "Tab title (exact for close, unique match for select)", "maxLength": 200},
                    },
                    "required": ["action"],
                },
                handler=lambda args: handle_user_browser_tabs(args, self.security, self.audit_db),
                output_schema=_result_schema({
                    "verified": "boolean", "browser": "string", "window": _WINDOW_RESULT,
                    "action": "string", "tabTitle": "string",
                    "tabs": {"type": "array", "items": _result_schema({"title": "string", "selected": "boolean"})},
                }, optional=("action", "tabTitle", "tabs")),
                output_description='Verified browser window and tab selection, closure, or list of supported tab names and selection states.',
            ),
            # --- Volume, display and brightness controls ---
            CompanionCapabilitySpec(
                name="win_volume",
                description="Get, set, mute or unmute the Windows master output volume (0-100) via the Core Audio API, with verification.",
                category="windows",
                permission="win_system",
                risk_level="low",
                read_only=False,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=8.0,
                args_model=VolumeArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "description": "get, set, mute or unmute", "enum": ["get", "set", "mute", "unmute"]},
                        "level": {"type": "number", "description": "Volume percent (0-100) for action=set", "minimum": 0, "maximum": 100},
                    },
                    "required": [],
                },
                handler=lambda args: handle_volume(args, self.config, self.audit_db),
                output_schema=_result_schema({"verified": "boolean", "action": "string", "volumePercent": "number", "muted": "boolean"}),
                output_description='Default audio endpoint volume percent and mute state read back through Core Audio.',
            ),
            CompanionCapabilitySpec(
                name="win_display_info",
                description="List attached displays with resolution, DPI and scaling percentage.",
                category="windows",
                permission="win_system",
                risk_level="low",
                read_only=True,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=8.0,
                args_model=DisplayInfoArgs,
                input_schema={
                    "type": "object",
                    "properties": {},
                    "required": [],
                },
                handler=lambda args: handle_display_info(args, self.config),
                output_schema=_result_schema({
                    "verified": "boolean", "displayCount": "integer",
                    "displays": {"type": "array", "items": _result_schema({
                        "device": "string", "width": "integer", "height": "integer", "primary": "boolean",
                        "bounds": {"type": "array", "items": {"type": "integer"}},
                        "dpi": _NULLABLE_INTEGER, "scalingPercent": _NULLABLE_INTEGER,
                    })},
                }),
                output_description='Display count, physical resolution, desktop bounds, primary flag and DPI/scaling when available.',
            ),
            CompanionCapabilitySpec(
                name="win_brightness",
                description="Get or set display brightness (0-100) through WMI. Reports UNSUPPORTED honestly on external monitors without software brightness control.",
                category="windows",
                permission="win_system",
                risk_level="low",
                read_only=False,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=14.0,
                args_model=BrightnessArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "description": "get or set", "enum": ["get", "set"]},
                        "level": {"type": "number", "description": "Brightness percent (0-100) for action=set", "minimum": 0, "maximum": 100},
                    },
                    "required": [],
                },
                handler=lambda args: handle_brightness(args, self.config, self.audit_db),
                output_schema=_result_schema({
                    "verified": "boolean", "action": "string", "device": "string", "brightnessPercent": _NULLABLE_INTEGER,
                    "displays": {"type": "array", "items": _result_schema({"device": "string", "brightnessPercent": "integer"})},
                }, optional=("device", "brightnessPercent", "displays")),
                output_description='Active WMI brightness endpoints or verified brightness read-back. Unsupported or ambiguous hardware returns an error.',
            ),
            # --- Development Workspace Control ---
            CompanionCapabilitySpec(
                name="win_inspect_workspace",
                description="Inspect an authorized project workspace: config files, dependencies, npm/python scripts, and source tree.",
                category="windows",
                permission="win_dev_workspace",
                risk_level="low",
                read_only=True,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=12.0,
                args_model=InspectWorkspaceArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "path": {"type": "string", "description": "Authorized project folder path", "minLength": 1, "maxLength": 260},
                    },
                    "required": ["path"],
                },
                handler=lambda args: handle_inspect_workspace(args, self.security),
            ),
            CompanionCapabilitySpec(
                name="win_open_dev_workspace",
                description="Open an authorized development workspace directory in an approved IDE (e.g. VS Code) or Explorer.",
                category="windows",
                permission="win_dev_workspace",
                risk_level="medium",
                read_only=False,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=12.0,
                args_model=OpenDevWorkspaceArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "path": {"type": "string", "description": "Authorized project folder", "minLength": 1, "maxLength": 260},
                        "ide": {"type": "string", "description": "Approved IDE name (default vscode)", "maxLength": 60},
                    },
                    "required": ["path"],
                },
                handler=lambda args: handle_open_dev_workspace(args, self.config, self.security),
            ),
            CompanionCapabilitySpec(
                name="win_read_dev_logs",
                description="Read log files and extract error/traceback lines from an authorized project workspace.",
                category="windows",
                permission="win_dev_workspace",
                risk_level="low",
                read_only=True,
                default_enabled=True,
                default_require_confirmation=False,
                timeout_seconds=12.0,
                args_model=ReadDevLogsArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "path": {"type": "string", "description": "Authorized workspace or log file path", "minLength": 1, "maxLength": 260},
                        "maxLines": {"type": "number", "description": "Max tail lines per log", "minimum": 10, "maximum": 200},
                    },
                    "required": ["path"],
                },
                handler=lambda args: handle_read_dev_logs(args, self.security),
            ),
            CompanionCapabilitySpec(
                name="win_run_dev_preset",
                description="Run a strictly predefined safe development operation (list_scripts, git_status, npm_test, npm_build, tsc_check, pytest_check) inside an authorized project.",
                category="windows",
                permission="win_dev_workspace",
                risk_level="high",
                read_only=False,
                default_enabled=True,
                default_require_confirmation=True,
                timeout_seconds=28.0,
                args_model=RunDevPresetArgs,
                input_schema={
                    "type": "object",
                    "properties": {
                        "path": {"type": "string", "description": "Authorized workspace path", "minLength": 1, "maxLength": 260},
                        "preset": {"type": "string", "description": "Predefined preset", "enum": ["list_scripts", "git_status", "npm_test", "npm_build", "tsc_check", "pytest_check"]},
                    },
                    "required": ["path", "preset"],
                },
                handler=self._developer_preset,
            ),
        ]
        for spec in specs:
            if spec.args_model in (ListFolderArgs, SearchFilesArgs, FileMetadataArgs, ReadDocumentArgs, OpenPathArgs) and spec.name != "win_discover_storage":
                spec.input_schema = _file_input_schema(spec.args_model)
        return {spec.name: spec for spec in specs}

    async def _list_undo_actions(self) -> Dict[str, Any]:
        rows = await asyncio.to_thread(self.audit_db.list_undo_entries, 20)
        return {"verified": True, "actions": [entry for entry in rows if entry["reversible"]]}

    async def _undo_action(self, args: Dict[str, Any]) -> Dict[str, Any]:
        async with self._undo_lock:
            return await self._apply_undo_action(args)

    async def _apply_undo_action(self, args: Dict[str, Any]) -> Dict[str, Any]:
        entry = self.audit_db.get_latest_undoable_entry(args['undoId'])
        if not entry or (args.get('originalRequestId') and args['originalRequestId'] != entry['requestId']):
            raise SecurityError('NOTHING_TO_UNDO', 'No matching verified reversible operation exists.', 404)
        original = self._specs.get(entry['toolName'] or '')
        if original is None or not self.get_effective_permission(original)['enabled']:
            raise SecurityError('TOOL_DISABLED', 'Permission for the original operation is unavailable.', 403)
        kind = entry['actionType']
        if kind == 'volume':
            result = await handle_volume({}, self.config, undo_entry=entry)
        elif kind == 'brightness':
            result = await handle_brightness({}, self.config, undo_entry=entry)
        elif kind == 'window_state':
            from .window_state import restore_window_state
            policy = self.security.get_effective_policy(self.audit_db.get_policy_map())
            result = await asyncio.to_thread(restore_window_state, entry, self.security, policy)
        else:
            return await handle_undo_file_action(args, self.security, self.audit_db)
        if result['verified']:
            self.audit_db.mark_undo_applied(entry['undoId'])
        return {**result, 'undoId': entry['undoId'], 'undone': result['verified'],
                'revertedAction': kind, 'originalRequestId': entry['requestId']}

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
                    "outputDescription": spec.output_description,
                    **({"outputSchema": spec.output_schema} if spec.output_schema else {}),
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
        context_session: Optional[str] = None,
    ) -> Dict[str, Any]:
        req_id = request_id or f"wreq_{uuid.uuid4().hex[:12]}"
        started = time.monotonic()

        if self.security.disabled and not self.security.is_emergency_stop_active():
            raise SecurityError("ASSISTANT_DISABLED", "Enable OPHION before executing Windows tools.")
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
                args={} if tool_name.startswith("win_clipboard_") else raw_args or {},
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

        action = clean_args.get("action")
        needs_confirmation = spec.risk_level == "high" or perm["requireConfirmation"] or (
            tool_name in ("win_user_browser_tabs", "win_browser_tabs", "win_focus_window") and action == "close"
        ) or (
            tool_name == "win_pointer" and action in ("click", "right_click", "double_click", "drag")
        ) or (
            tool_name == "win_manage_file" and action in ("move", "rename")
        ) or (
            tool_name == "win_write_file" and clean_args.get("overwrite") is True
        ) or (
            tool_name == "win_undo_file_action"
        )
        if needs_confirmation and not approval_granted:
            approval_id = f"wappr_{uuid.uuid4().hex[:10]}"
            reason = f"Confirmation gate is enabled for '{tool_name}'."
            pending = self.audit_db.save_pending_approval(
                approval_id=approval_id,
                request_id=req_id,
                tool_name=tool_name,
                args=clean_args,
                reason=reason,
                context_session=context_session,
            )
            self.audit_db.record_audit(
                entry_id=f"aud_{uuid.uuid4().hex[:12]}",
                request_id=req_id,
                tool_name=tool_name,
                status="awaiting_approval",
                summary=f"'{tool_name}' requires user confirmation (approvalId={approval_id}).",
                args={} if tool_name.startswith("win_clipboard_") else clean_args,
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

        effective_timeout = min(
            max(1.0, float(timeout_seconds or spec.timeout_seconds)),
            60.0,
        )

        current_task = asyncio.current_task()
        stop = Event()
        if current_task is not None:
            self.security.register_task(req_id, current_task, stop)

        execution = undo_execution.set((req_id, tool_name))
        stop_context = execution_stop.set(stop)
        selection_context = file_session.set(context_session)
        try:
            await self._emit("tool_started", {"requestId": req_id, "toolName": tool_name, "args": {} if tool_name.startswith("win_clipboard_") else clean_args})
            coro = (
                spec.handler_with_ctx(clean_args, approval_granted)
                if spec.handler_with_ctx is not None
                else spec.handler(clean_args)
            )
            result = await asyncio.wait_for(coro, timeout=effective_timeout)
            duration_ms = int((time.monotonic() - started) * 1000)
            verified = result.get("verified") is True
            summary = self._summarize_result(tool_name, result)
            if not verified and result.get("outcome") != "dispatched":
                summary = f"Windows did not verify the result of {tool_name}."
            # Strip raw base64 screenshot payload from SQLite audit storage
            audit_payload = {k: ("[image omitted]" if k == "imageBase64" else v) for k, v in result.items() if k != "clipboardText"}
            if tool_name == "win_read_document":
                audit_payload.pop("content", None)
            elif tool_name in {"win_search_files", "win_list_folder"}:
                audit_payload.pop("matches", None)
                audit_payload.pop("entries", None)
            elif tool_name == "win_capture_screen":
                audit_payload.pop("ocr", None)
            elif tool_name == "win_ocr_screen":
                audit_payload.pop("text", None)
            for key in ("reference", "parentReference", "collection", "observation"):
                audit_payload.pop(key, None)
            entry = self.audit_db.record_audit(
                entry_id=f"aud_{uuid.uuid4().hex[:12]}",
                request_id=req_id,
                tool_name=tool_name,
                status="verified" if verified else "completed",
                summary=summary,
                args={} if tool_name.startswith("win_clipboard_") else clean_args,
                result=audit_payload,
                verified=verified,
                duration_ms=duration_ms,
            )
            await self._emit(
                "tool_verified" if verified else "tool_unverified",
                {
                    "requestId": req_id,
                    "toolName": tool_name,
                    "verified": verified,
                    "summary": summary,
                    "durationMs": duration_ms,
                    "auditId": entry["id"],
                },
            )
            if tool_name == "win_observe_environment":
                await self._emit("environment_observed", {"snapshot": audit_payload})
            return {
                "ok": True,
                "requestId": req_id,
                "toolName": tool_name,
                "verified": verified,
                "summary": summary,
                **({} if verified else {"errorCode": "EXECUTION_UNVERIFIED"}),
                "data": result,
                "durationMs": duration_ms,
                "auditId": entry["id"],
            }
        except asyncio.CancelledError:
            stop.set()
            duration_ms = int((time.monotonic() - started) * 1000)
            self.audit_db.record_audit(
                entry_id=f"aud_{uuid.uuid4().hex[:12]}",
                request_id=req_id,
                tool_name=tool_name,
                status="cancelled",
                summary=f"Execution of '{tool_name}' was cancelled.",
                args={} if tool_name.startswith("win_clipboard_") else clean_args,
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
            stop.set()
            duration_ms = int((time.monotonic() - started) * 1000)
            self.audit_db.record_audit(
                entry_id=f"aud_{uuid.uuid4().hex[:12]}",
                request_id=req_id,
                tool_name=tool_name,
                status="error",
                summary=f"'{tool_name}' timed out after {effective_timeout:.1f}s.",
                args={} if tool_name.startswith("win_clipboard_") else clean_args,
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
            if exc.code == "APPROVAL_REQUIRED":
                approval_id = f"wappr_{uuid.uuid4().hex[:10]}"
                pending = self.audit_db.save_pending_approval(
                    approval_id=approval_id,
                    request_id=req_id,
                    tool_name=tool_name,
                    args=clean_args,
                    reason=exc.message,
                )
                self.audit_db.record_audit(
                    entry_id=f"aud_{uuid.uuid4().hex[:12]}",
                    request_id=req_id,
                    tool_name=tool_name,
                    status="awaiting_approval",
                    summary=f"'{tool_name}' requires user confirmation (approvalId={approval_id}).",
                    args={} if tool_name.startswith("win_clipboard_") else clean_args,
                    error_code="APPROVAL_REQUIRED",
                    error_message=exc.message,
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
                    "error": exc.message,
                    "summary": f"Approval required before executing '{tool_name}'.",
                }
            duration_ms = int((time.monotonic() - started) * 1000)
            self.audit_db.record_audit(
                entry_id=f"aud_{uuid.uuid4().hex[:12]}",
                request_id=req_id,
                tool_name=tool_name,
                status="denied" if exc.status_code == 403 else "error",
                summary=exc.message,
                args={} if tool_name.startswith("win_clipboard_") else clean_args,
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
            error_code = "WINDOWS_ACCESS_DENIED" if isinstance(exc, PermissionError) else "EXECUTION_ERROR"
            duration_ms = int((time.monotonic() - started) * 1000)
            self.audit_db.record_audit(
                entry_id=f"aud_{uuid.uuid4().hex[:12]}",
                request_id=req_id,
                tool_name=tool_name,
                status="error",
                summary=f"Unexpected error in '{tool_name}': {exc}",
                args={} if tool_name.startswith("win_clipboard_") else clean_args,
                error_code=error_code,
                error_message=str(exc),
                verified=False,
                duration_ms=duration_ms,
            )
            await self._emit("tool_error", {"requestId": req_id, "toolName": tool_name, "errorCode": error_code})
            return {
                "ok": False,
                "requestId": req_id,
                "toolName": tool_name,
                "verified": False,
                "errorCode": error_code,
                "error": str(exc),
                "summary": f"Execution failed for '{tool_name}': {exc}",
                "durationMs": duration_ms,
            }
        finally:
            stop.set()
            execution_stop.reset(stop_context)
            file_session.reset(selection_context)
            undo_execution.reset(execution)
            self.security.unregister_task(req_id)

    @staticmethod
    def _summarize_result(tool_name: str, result: Dict[str, Any]) -> str:
        if result.get("limitation"):
            return str(result["limitation"])
        if result.get("verified") is False:
            return f"Windows could not verify the outcome of '{tool_name}'."
        if tool_name == "win_discover_apps":
            return f"Discovered {result.get('totalMatched', 0)} approved/installed Windows apps."
        if tool_name == "win_launch_app":
            if result.get("limitation"):
                return result["limitation"]
            return f"Verified {result.get('appName')} in {result.get('mode')} mode."
        if tool_name == "win_switch_app":
            return f"Verified {result['action']} for {result['appName']}."
        if tool_name == "win_close_app":
            return f"Verified that the selected {result['appName']} window closed."
        if tool_name == "win_user_browser_tabs":
            if "tabs" in result:
                return f"Found {len(result['tabs'])} tabs in the existing browser window."
            return f"Verified tab {result['action']} for '{result['tabTitle']}'."
        if tool_name == "win_volume":
            return f"Output volume {result['volumePercent']}% ({'muted' if result['muted'] else 'unmuted'})."
        if tool_name == "win_display_info":
            return f"Read display information for {result['displayCount']} monitor(s)."
        if tool_name == "win_brightness":
            if "displays" in result:
                return f"Read brightness for {len(result['displays'])} supported display(s)."
            return f"Verified display brightness at {result['brightnessPercent']}%."
        if tool_name == "win_list_running_apps":
            return f"Listed {len(result.get('processes', []))} running Windows processes ({result.get('totalProcesses', 0)} total)."
        if tool_name == "win_is_app_running":
            state = "running" if result.get("running") else "not running"
            return f"{result.get('appName')} is {state} ({result.get('matchCount', 0)} matching process(es))."
        if tool_name == "win_open_website":
            return f"Opened approved website {result.get('url')} (verified={result.get('verified')})."
        if tool_name == "win_browser_navigate":
            return f"Navigated managed browser to {result.get('url')} ({result.get('title') or 'loaded'})."
        if tool_name == "win_browser_search":
            return f"Searched web ({result.get('engine')}) for '{result.get('query')}'."
        if tool_name == "win_browser_read_page":
            return f"Read webpage '{result.get('title')}' ({result.get('url')})."
        if tool_name == "win_browser_tabs":
            return f"Browser tabs action '{result.get('action')}' ({len(result.get('tabs', []))} open tabs)."
        if tool_name == "win_browser_interact":
            return f"Browser {result.get('action')} on '{result.get('target')}' verified."
        if tool_name == "win_browser_download":
            return f"Downloaded authorized file to {result.get('path')} ({result.get('sizeBytes')} bytes)."
        if tool_name == "win_list_folder":
            return f"Listed {result.get('totalEntries', 0)} item(s) in {result.get('path')}."
        if tool_name == "win_search_files":
            coverage = " Search coverage was partial; absence cannot be determined." if result.get("partial") else ""
            return f"Returned {result.get('totalMatches', 0)} matching item(s) in the authorized scope.{coverage}"
        if tool_name == "win_file_metadata":
            return f"Inspected {result.get('kind')} '{result.get('name')}' ({result.get('sizeBytes', 0)} bytes)."
        if tool_name == "win_read_document":
            return f"Read document '{result.get('name')}' ({result.get('charCount', 0)} chars)."
        if tool_name == "win_create_folder":
            action = "Verified existing folder" if result.get("alreadyExisted") else "Created and verified folder"
            return f"{action} at {result.get('path')}."
        if tool_name == "win_write_file":
            return f"Wrote {result.get('sizeBytes', 0)} bytes to {result.get('path')} (undoId={result.get('undoId')})."
        if tool_name == "win_manage_file":
            return f"{str(result.get('action')).capitalize()}d '{result.get('sourcePath')}' -> '{result.get('destinationPath')}'."
        if tool_name in ("win_undo_file_action", "win_undo_action"):
            action = result.get('revertedAction')
            path = result.get('path')
            return f"Verified undo of {action} on {path}." if path else f"Verified restoration of the previous {action} setting."
        if tool_name == "win_open_path":
            return "Verified the requested folder in File Explorer."
        if tool_name == "win_system_metrics":
            cpu = (result.get("cpu") or {}).get("percent")
            mem = (result.get("memory") or {}).get("percent")
            return f"System telemetry: CPU {cpu}%, RAM {mem}% used."
        if tool_name == "win_active_window":
            return f"Foreground window: {result.get('windowTitle') or 'None'} ({result.get('processName') or 'unknown'})."
        if tool_name == "win_list_windows":
            return f"Enumerated {result.get('totalWindows', 0)} visible open windows."
        if tool_name == "win_observe_environment":
            fg = (result.get("activeWindow") or {}).get("title") or "None"
            return f"Observed environment: active='{fg}', {result.get('totalWindows', 0)} windows, {len(result.get('interactiveElements', []))} UI elements."
        if tool_name == "win_inspect_ui_tree":
            return f"Inspected UIA tree ({result.get('totalElementsReturned', 0)} elements)."
        if tool_name == "win_capture_screen":
            return f"Captured {result.get('scope')} screenshot ({result.get('width')}x{result.get('height')})."
        if tool_name == "win_clipboard_read":
            return "Inspected the clipboard on demand."
        if tool_name == "win_clipboard_write":
            return f"Verified {result.get('characters', 0)} characters copied to the clipboard."
        if tool_name == "win_ocr_screen":
            return f"Extracted {result.get('charCount', 0)} OCR characters locally."
        if tool_name == "win_focus_window":
            return f"Window {result.get('action')} verified for '{(result.get('targetWindow') or {}).get('title')}'."
        if tool_name == "win_ui_click":
            return f"Dispatched interaction with '{result.get('elementName') or 'the selected control'}' ({result.get('method')})."
        if tool_name == "win_pointer":
            return result.get("limitation") or f"Verified pointer operation {result.get('action') or 'observe'}."
        if tool_name == "win_ui_type":
            return f"Entered {result.get('charCount', 0)} chars via {result.get('method')}."
        if tool_name == "win_ui_scroll":
            return f"Scrolled {result.get('direction')} ({result.get('amount')} step(s))."
        if tool_name == "win_ui_shortcut":
            return f"Sent allowlisted shortcut '{result.get('shortcut')}'."
        if tool_name == "win_inspect_workspace":
            return f"Inspected workspace '{result.get('workspaceName')}' ({len(result.get('configFiles', []))} config files)."
        if tool_name == "win_open_dev_workspace":
            return f"Opened dev workspace '{result.get('path')}' in {result.get('ide')}."
        if tool_name == "win_read_dev_logs":
            return f"Inspected {result.get('logsInspected', 0)} workspace log file(s)."
        if tool_name == "win_run_dev_preset":
            return f"Ran dev preset '{result.get('preset')}' (exitCode={result.get('exitCode')})."
        return f"Executed {tool_name}."
