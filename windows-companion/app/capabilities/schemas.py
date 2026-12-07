from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Callable, Coroutine, Dict, List, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class DiscoverAppsArgs(StrictModel):
    refreshCache: bool = False
    query: Optional[str] = Field(default=None, max_length=100, description="Optional case-insensitive app name filter")
    limit: int = Field(default=40, ge=1, le=200)


class LaunchAppArgs(StrictModel):
    refreshCache: bool = False
    exact: bool = False
    appName: str = Field(min_length=1, max_length=120, description="Approved application name or alias to launch")


class ListRunningAppsArgs(StrictModel):
    query: Optional[str] = Field(default=None, max_length=100)
    limit: int = Field(default=40, ge=1, le=100)


class IsAppRunningArgs(StrictModel):
    appName: str = Field(min_length=1, max_length=120)


class OpenWebsiteArgs(StrictModel):
    url: str = Field(min_length=4, max_length=2048, description="Approved HTTPS URL to open in default browser")


class ListFolderArgs(StrictModel):
    path: str = Field(default="Desktop", min_length=1, max_length=260, description="Authorized folder path (e.g. Desktop, Desktop/Research, Documents, Downloads)")
    limit: int = Field(default=100, ge=1, le=500)


class CreateFolderArgs(StrictModel):
    folderName: str = Field(min_length=1, max_length=120, description="Name of the new folder")
    parentPath: str = Field(default="Desktop", min_length=1, max_length=260, description="Authorized parent folder (e.g. Desktop, Documents, Downloads)")


class OpenPathArgs(StrictModel):
    path: str = Field(min_length=1, max_length=260, description="Authorized file or folder path to open")


class SystemMetricsArgs(StrictModel):
    includeDisks: bool = Field(default=True)
    includeBattery: bool = Field(default=True)


class ActiveWindowArgs(StrictModel):
    includeProcessPath: bool = Field(default=False)


class ListWindowsArgs(StrictModel):
    query: Optional[str] = Field(default=None, max_length=100)
    limit: int = Field(default=30, ge=1, le=100)


# --- Phase 7 Schemas ---

class ObserveEnvironmentArgs(StrictModel):
    includeUiTree: bool = Field(default=True)
    includeOcr: bool = Field(default=False)
    maxElements: int = Field(default=35, ge=5, le=120)


class InspectUiTreeArgs(StrictModel):
    windowTitle: Optional[str] = Field(default=None, max_length=120)
    role: Optional[str] = Field(default=None, max_length=60)
    query: Optional[str] = Field(default=None, max_length=100)
    maxDepth: int = Field(default=4, ge=1, le=8)
    limit: int = Field(default=50, ge=5, le=120)


class CaptureScreenArgs(StrictModel):
    scope: Literal["active_window", "active_monitor", "primary_monitor", "full_screen"] = Field(default="active_window")
    hwnd: Optional[int] = Field(default=None, gt=0)
    includeOcr: bool = Field(default=True)


class OcrScreenArgs(StrictModel):
    scope: Literal["active_window", "full_screen"] = Field(default="active_window")


class ClipboardReadArgs(StrictModel):
    formatsOnly: bool = False


class ClipboardWriteArgs(StrictModel):
    text: str = Field(min_length=1, max_length=16000)


class FocusWindowArgs(StrictModel):
    hwnd: Optional[int] = Field(default=None, gt=0)
    target: Optional[str] = Field(default=None, min_length=1, max_length=140)
    action: Literal["focus", "minimize", "maximize", "restore", "close"] = Field(default="focus")


class UiClickArgs(StrictModel):
    elementName: Optional[str] = Field(default=None, max_length=120)
    role: Optional[str] = Field(default=None, max_length=60)
    automationId: Optional[str] = Field(default=None, max_length=100)
    windowTitle: Optional[str] = Field(default=None, max_length=140)
    processHint: Optional[str] = Field(default=None, max_length=80, description="Target process name e.g. whatsapp, chrome")
    hwnd: Optional[int] = Field(default=None, description="Explicit window handle for unambiguous targeting")
    allowCoordinateFallback: bool = Field(default=False)
    x: Optional[int] = Field(default=None, ge=0, le=10000)
    y: Optional[int] = Field(default=None, ge=0, le=10000)


class UiTypeArgs(StrictModel):
    text: str = Field(min_length=1, max_length=2000)
    elementName: Optional[str] = Field(default=None, max_length=120)
    automationId: Optional[str] = Field(default=None, max_length=100)
    windowTitle: Optional[str] = Field(default=None, max_length=140)
    processHint: Optional[str] = Field(default=None, max_length=80, description="Target process name e.g. whatsapp, chrome")
    hwnd: Optional[int] = Field(default=None, description="Explicit window handle for unambiguous targeting")
    pressEnter: bool = Field(default=False)


class UiScrollArgs(StrictModel):
    direction: Literal["up", "down", "left", "right"] = Field(default="down")
    amount: int = Field(default=3, ge=1, le=12)
    windowTitle: Optional[str] = Field(default=None, max_length=140)
    processHint: Optional[str] = Field(default=None, max_length=80)
    hwnd: Optional[int] = Field(default=None)


class UiShortcutArgs(StrictModel):
    shortcut: str = Field(min_length=1, max_length=40)
    windowTitle: Optional[str] = Field(default=None, max_length=140)
    processHint: Optional[str] = Field(default=None, max_length=80, description="Target process name e.g. chrome, whatsapp")
    hwnd: Optional[int] = Field(default=None)


class SwitchAppArgs(StrictModel):
    hwnd: Optional[int] = Field(default=None, gt=0)
    appName: str = Field(min_length=1, max_length=120, description="Application name or alias whose window should be focused")
    action: Literal["focus", "minimize", "maximize", "restore"] = Field(default="focus")


class CloseAppArgs(StrictModel):
    hwnd: Optional[int] = Field(default=None, gt=0)
    appName: str = Field(min_length=1, max_length=120)
    mode: Literal["graceful"] = Field(default="graceful", description="Only graceful WM_CLOSE is supported")


class UserBrowserTabsArgs(StrictModel):
    hwnd: Optional[int] = Field(default=None, gt=0)
    action: Literal["list", "select", "close"] = Field(default="list")
    browser: Optional[str] = Field(default=None, max_length=40, description="chrome, edge, brave or firefox; defaults to the focused browser window")
    tabTitle: Optional[str] = Field(default=None, max_length=200, description="Tab title, exact when closing")


class VolumeArgs(StrictModel):
    action: Literal["get", "set", "mute", "unmute"] = Field(default="get")
    level: Optional[float] = Field(default=None, ge=0, le=100, description="Volume percent for action=set")


class DisplayInfoArgs(StrictModel):
    pass


class BrightnessArgs(StrictModel):
    action: Literal["get", "set"] = Field(default="get")
    level: Optional[float] = Field(default=None, ge=0, le=100)


class BrowserNavigateArgs(StrictModel):
    url: str = Field(min_length=4, max_length=2048)
    newTab: bool = Field(default=False)


class BrowserSearchArgs(StrictModel):
    query: str = Field(min_length=1, max_length=200)
    engine: Literal["duckduckgo", "google"] = Field(default="duckduckgo")


class BrowserReadPageArgs(StrictModel):
    pass


class BrowserTabsArgs(StrictModel):
    action: Literal["list", "switch", "close"] = Field(default="list")
    tabIndex: Optional[int] = Field(default=None, ge=0, le=50)


class BrowserInteractArgs(StrictModel):
    action: Literal["click", "fill", "select", "prepare_form", "submit"]
    target: str = Field(min_length=1, max_length=140)
    value: Optional[str] = Field(default=None, max_length=2000)
    role: Optional[str] = Field(default=None, max_length=60)


class BrowserDownloadArgs(StrictModel):
    url: str = Field(min_length=4, max_length=2048)
    filename: Optional[str] = Field(default=None, max_length=120)


class SearchFilesArgs(StrictModel):
    path: Optional[str] = Field(default=None, min_length=1, max_length=260)
    query: Optional[str] = Field(default=None, max_length=120)
    extension: Optional[str] = Field(default=None, max_length=20)
    maxDepth: Optional[int] = Field(default=None, ge=1, le=8)
    limit: int = Field(default=40, ge=1, le=200)


class FileMetadataArgs(StrictModel):
    path: str = Field(min_length=1, max_length=260)


class ReadDocumentArgs(StrictModel):
    path: str = Field(min_length=1, max_length=260)
    maxChars: int = Field(default=8000, ge=500, le=20000)


class WriteFileArgs(StrictModel):
    path: str = Field(min_length=1, max_length=260)
    content: str = Field(min_length=1, max_length=500000)
    overwrite: bool = Field(default=False)


class ManageFileArgs(StrictModel):
    action: Literal["rename", "copy", "move"]
    sourcePath: str = Field(min_length=1, max_length=260)
    destinationPath: str = Field(min_length=1, max_length=260)


class UndoActionArgs(StrictModel):
    undoId: str = Field(min_length=1, max_length=64)
    originalRequestId: Optional[str] = Field(default=None, max_length=128)


class UndoFileActionArgs(StrictModel):
    undoId: Optional[str] = Field(default=None, max_length=64)


class InspectWorkspaceArgs(StrictModel):
    path: str = Field(min_length=1, max_length=260)


class OpenDevWorkspaceArgs(StrictModel):
    path: str = Field(min_length=1, max_length=260)
    ide: str = Field(default="vscode", min_length=1, max_length=60)


class ReadDevLogsArgs(StrictModel):
    path: str = Field(min_length=1, max_length=260)
    maxLines: int = Field(default=60, ge=10, le=200)


class RunDevPresetArgs(StrictModel):
    path: str = Field(min_length=1, max_length=260)
    preset: Literal["list_scripts", "git_status", "npm_test", "npm_build", "tsc_check", "pytest_check"]


@dataclass
class CompanionCapabilitySpec:
    name: str
    description: str
    category: str
    permission: str
    risk_level: str
    read_only: bool
    default_enabled: bool
    default_require_confirmation: bool
    timeout_seconds: float
    args_model: type[BaseModel]
    input_schema: Dict[str, Any]
    handler: Callable[[Dict[str, Any]], Coroutine[Any, Any, Dict[str, Any]]] = field(repr=False)
    handler_with_ctx: Optional[Callable[[Dict[str, Any], bool], Coroutine[Any, Any, Dict[str, Any]]]] = field(
        default=None, repr=False
    )
    output_description: str = ''
    output_schema: Optional[Dict[str, Any]] = None
