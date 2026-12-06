from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Callable, Coroutine, Dict, List, Optional

from pydantic import BaseModel, ConfigDict, Field


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class DiscoverAppsArgs(StrictModel):
    query: Optional[str] = Field(default=None, max_length=100, description="Optional case-insensitive app name filter")
    limit: int = Field(default=40, ge=1, le=200)


class LaunchAppArgs(StrictModel):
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
