from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Callable, Coroutine, Dict, List, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, model_validator


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

class FileSelectionArgs(StrictModel):
    reference: Optional[str] = Field(default=None, pattern=r"^files?_[A-Za-z0-9_-]{32}$",
                                     description="Opaque object reference or collection reference returned by the same session")
    ordinal: Optional[int] = Field(default=None, ge=1, le=500,
                                  description="One-based member of the original collection in displayed order")

    @model_validator(mode="after")
    def validate_selection(self):
        if self.reference and getattr(self, "path", None):
            raise ValueError("Use a path or a reference, not both.")
        if self.ordinal is not None and not (self.reference or "").startswith("files_"):
            raise ValueError("An ordinal requires a collection reference.")
        return self


class RequiredFileSelectionArgs(FileSelectionArgs):
    @model_validator(mode="after")
    def require_target(self):
        if not self.reference and not self.path:
            raise ValueError("An explicit path or reference is required.")
        return self

class DiscoverAppsArgs(StrictModel):
    refreshCache: bool = False
    query: Optional[str] = Field(default=None, max_length=100, description="Optional case-insensitive app name filter")
    limit: int = Field(default=40, ge=1, le=200)


class LaunchAppArgs(StrictModel):
    refreshCache: bool = False
    exact: bool = False
    mode: Literal["foreground", "background"] = "foreground"
    appName: str = Field(min_length=1, max_length=120, description="Approved application name or alias to launch")


class ListRunningAppsArgs(StrictModel):
    query: Optional[str] = Field(default=None, max_length=100)
    limit: int = Field(default=40, ge=1, le=100)


class IsAppRunningArgs(StrictModel):
    appName: str = Field(min_length=1, max_length=120)


class OpenWebsiteArgs(StrictModel):
    url: str = Field(min_length=4, max_length=2048, description="Approved HTTPS URL to open in default browser")
    mode: Literal["foreground", "background"] = "foreground"


class ListFolderArgs(FileSelectionArgs):
    path: Optional[str] = Field(default=None, min_length=1, max_length=32760, description="Authorized folder path. Defaults to Desktop when no reference is given.")
    limit: int = Field(default=100, ge=1, le=500)


class CreateFolderArgs(StrictModel):
    folderName: str = Field(min_length=1, max_length=120, description="Name of the new folder")
    parentPath: str = Field(default="Desktop", min_length=1, max_length=260, description="Authorized parent folder (e.g. Desktop, Documents, Downloads)")


class OpenPathArgs(RequiredFileSelectionArgs):
    path: Optional[str] = Field(default=None, min_length=1, max_length=32760, description="Explicit authorized file or folder path")
    mode: Literal["foreground", "background"] = "foreground"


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
    hwnd: Optional[int] = Field(default=None, gt=0)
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
    action: Literal["focus", "minimize", "maximize", "restore", "close", "move", "resize", "snap", "monitor"] = "focus"
    x: Optional[int] = None
    y: Optional[int] = None
    width: Optional[int] = Field(default=None, ge=100, le=16000)
    height: Optional[int] = Field(default=None, ge=100, le=16000)
    edge: Optional[Literal["left", "right"]] = None
    monitor: Optional[int] = Field(default=None, ge=1, le=32)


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
    mode: Literal["replace", "insert"] = "replace"


class PointerArgs(StrictModel):
    action: Literal["observe", "move", "hover", "click", "right_click", "double_click", "scroll", "horizontal_scroll", "drag"]
    hwnd: Optional[int] = Field(default=None, gt=0)
    observation: Optional[str] = Field(default=None, max_length=80)
    space: Literal["screen", "window", "relative"] = "screen"
    x: Optional[int] = Field(default=None, ge=-32768, le=32767)
    y: Optional[int] = Field(default=None, ge=-32768, le=32767)
    endX: Optional[int] = Field(default=None, ge=-32768, le=32767)
    endY: Optional[int] = Field(default=None, ge=-32768, le=32767)
    steps: int = Field(default=1, ge=-12, le=12)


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


class SearchFilesArgs(FileSelectionArgs):
    strategy: Literal["metadata", "keyword", "hybrid", "combined"] = "metadata"
    contentQuery: Optional[str] = Field(default=None, min_length=1, max_length=600,
                                        description="Content search terms or a natural-language description")
    contentKind: Optional[Literal["audio", "doc", "image", "pdf", "screenshot", "video", "code"]] = None
    includePassages: bool = Field(default=False, description="Return bounded retrieved text; requires disclosure approval")
    path: Optional[str] = Field(default=None, min_length=1, max_length=32760)
    query: Optional[str] = Field(default=None, max_length=120)
    extension: Optional[str] = Field(default=None, max_length=20)
    maxDepth: Optional[int] = Field(default=None, ge=1, le=8)
    match: Literal["partial", "exact", "tokens", "glob", "approximate"] = "partial"
    scope: Optional[str] = Field(default=None, max_length=64)
    volume: Optional[str] = Field(default=None, pattern=r"^volume_[a-f0-9]{20}$",
                                  description="Opaque volume key returned by storage discovery")
    kind: Optional[Literal["file", "folder"]] = None
    category: Optional[Literal["document", "spreadsheet", "presentation", "image", "audio", "video",
                               "archive", "source", "folder", "other"]] = None
    availability: Optional[Literal["available", "offline"]] = None
    minSize: Optional[int] = Field(default=None, ge=0, le=2**53-1, description="Minimum file size in bytes")
    maxSize: Optional[int] = Field(default=None, ge=0, le=2**53-1, description="Maximum file size in bytes")
    createdAfter: Optional[int] = Field(default=None, ge=0, le=2**53-1, description="Inclusive creation time in Unix milliseconds")
    createdBefore: Optional[int] = Field(default=None, ge=0, le=2**53-1, description="Inclusive creation time in Unix milliseconds")
    modifiedAfter: Optional[int] = Field(default=None, ge=0, le=2**53-1, description="Inclusive modification time in Unix milliseconds")
    modifiedBefore: Optional[int] = Field(default=None, ge=0, le=2**53-1, description="Inclusive modification time in Unix milliseconds")
    attributes: Optional[int] = Field(default=None, ge=0, le=2**32-1, description="Windows attribute bit mask, all specified bits must be present")
    directChildren: bool = False
    projectMarkers: bool = False
    sort: Literal["relevance", "name", "recent", "size"] = "relevance"
    groupBy: Optional[Literal["category", "extension", "parent", "scope"]] = None
    offset: int = Field(default=0, ge=0, le=10000)
    @model_validator(mode="after")
    def validate_ranges(self):
        if self.strategy != "metadata" and (not self.contentQuery or not self.contentQuery.strip()):
            raise ValueError("Content search requires contentQuery.")
        for start, end in ((self.minSize, self.maxSize), (self.createdAfter, self.createdBefore),
                           (self.modifiedAfter, self.modifiedBefore)):
            if start is not None and end is not None and start > end:
                raise ValueError("The lower filter bound must not exceed the upper bound.")
        return self
    limit: int = Field(default=40, ge=1, le=200)


class FileMetadataArgs(RequiredFileSelectionArgs):
    path: Optional[str] = Field(default=None, min_length=1, max_length=32760)


class ReadDocumentArgs(RequiredFileSelectionArgs):
    path: Optional[str] = Field(default=None, min_length=1, max_length=32760)
    maxChars: int = Field(default=8000, ge=500, le=20000)
    charOffset: int = Field(default=0, ge=0, le=299999, description="Continue the same extraction at nextCharOffset")
    startPage: Optional[int] = Field(default=None, ge=1, le=100000, description="PDF only, one-based starting page")
    pageLimit: Optional[int] = Field(default=None, ge=1, le=15, description="PDF only, maximum pages to extract")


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
