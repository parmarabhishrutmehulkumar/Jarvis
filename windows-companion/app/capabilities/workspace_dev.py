from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional

from ..audit_db import AuditDatabase
from ..config import CompanionConfig
from ..security import SecurityError, SecurityKernel
from .apps import _resolve_launch_target
from .file_objects import scoped_object

ERROR_LINE_RE = re.compile(r"\b(error|exception|traceback|failed|fatal|syntaxerror|typeerror|referenceerror|enoent)\b", re.IGNORECASE)

PREDEFINED_DEV_PRESETS = {
    "list_scripts",
    "git_status",
    "npm_test",
    "npm_build",
    "tsc_check",
    "pytest_check",
}


def _visible_child(security: SecurityKernel, path: Path):
    try:
        return scoped_object(security, path, require_local_data=True)
    except SecurityError:
        return None


def _bounded_workspace_text(security: SecurityKernel, path: Path, *, tail: bool = False) -> str:
    item = scoped_object(security, path, require_local_data=True)
    security.validate_safe_file_read(item.path)
    with item.path.open("rb") as stream:
        actual = os.fstat(stream.fileno())
        if not item.identity or (actual.st_dev, actual.st_ino) != item.identity[:2]:
            raise SecurityError("FILE_IDENTITY_UNVERIFIED", "The workspace file changed before it could be read.")
        if tail and actual.st_size > 256_000:
            stream.seek(-256_000, os.SEEK_END)
        return stream.read(256_000).decode("utf-8", errors="replace")


def _find_project_config_files(workspace_dir: Path, security: SecurityKernel) -> List[str]:
    candidates = [
        "package.json",
        "tsconfig.json",
        "vite.config.ts",
        "vite.config.js",
        "next.config.js",
        "next.config.mjs",
        "pyproject.toml",
        "requirements.txt",
        ".env.example",
        "README.md",
    ]
    return [name for name in candidates if (item := _visible_child(security, workspace_dir / name)) and not item.directory]


async def handle_inspect_workspace(
    args: Dict[str, Any],
    security: SecurityKernel,
) -> Dict[str, Any]:
    resolved_dir, root_key = security.resolve_confined_path(
        args["path"],
        default_root_key="desktop",
        allow_executable_target=True,
    )
    if not resolved_dir.is_dir():
        raise SecurityError("NOT_A_FOLDER", f"Workspace path '{resolved_dir}' is not a directory.", 404)

    def _inspect() -> Dict[str, Any]:
        scoped_object(security, resolved_dir, require_local_data=True)
        config_files = _find_project_config_files(resolved_dir, security)
        dependencies: Dict[str, Any] = {}
        scripts: Dict[str, str] = {}

        pkg_path = resolved_dir / "package.json"
        if "package.json" in config_files:
            try:
                pkg = json.loads(_bounded_workspace_text(security, pkg_path))
                dependencies["npmDependencies"] = list((pkg.get("dependencies") or {}).keys())[:40]
                dependencies["npmDevDependencies"] = list((pkg.get("devDependencies") or {}).keys())[:40]
                scripts = {k: str(v)[:120] for k, v in (pkg.get("scripts") or {}).items()}
            except Exception:
                pass

        req_path = resolved_dir / "requirements.txt"
        if "requirements.txt" in config_files:
            try:
                lines = [
                    ln.strip()
                    for ln in _bounded_workspace_text(security, req_path).splitlines()
                    if ln.strip() and not ln.strip().startswith("#")
                ]
                dependencies["pythonRequirements"] = lines[:40]
            except Exception:
                pass

        tree: List[Dict[str, str]] = []
        skip_dirs = {"node_modules", ".git", ".venv", "__pycache__", "dist", "build"}
        for root, dirs, files in os.walk(resolved_dir):
            dirs[:] = [d for d in sorted(dirs) if d not in skip_dirs and _visible_child(security, Path(root) / d)]
            rel_root = Path(root).relative_to(resolved_dir)
            if len(rel_root.parts) > 3:
                dirs[:] = []
                continue
            for fname in sorted(files)[:30]:
                fpath = Path(root) / fname
                if not _visible_child(security, fpath):
                    continue
                rel = str((rel_root / fname) if str(rel_root) != "." else fname)
                tree.append({"path": rel.replace("\\", "/"), "kind": "file"})
                if len(tree) >= 80:
                    break
            if len(tree) >= 80:
                break

        return {
            "verified": True,
            "workspaceName": resolved_dir.name,
            "path": str(resolved_dir),
            "rootKey": root_key,
            "configFiles": config_files,
            "dependencies": dependencies,
            "scripts": scripts,
            "sampleFiles": tree,
        }

    return await asyncio.to_thread(_inspect)


async def handle_open_dev_workspace(
    args: Dict[str, Any],
    config: CompanionConfig,
    security: SecurityKernel,
) -> Dict[str, Any]:
    resolved_dir, root_key = security.resolve_confined_path(
        args["path"],
        default_root_key="desktop",
        allow_executable_target=True,
    )
    if not resolved_dir.is_dir():
        raise SecurityError("NOT_A_FOLDER", f"Workspace '{resolved_dir}' is not a directory.", 404)

    if sys.platform != "win32":
        raise SecurityError(
            "WINDOWS_REQUIRED",
            f"Opening local dev workspace in IDE requires Windows ({sys.platform}).",
            501,
        )

    ide_name = str(args.get("ide", "vscode")).strip()
    target = await asyncio.to_thread(_resolve_launch_target, ide_name, config)
    exe = shutil.which(target["path"]) or target["path"]
    if not os.path.isfile(exe):
        proc = subprocess.Popen(["explorer.exe", str(resolved_dir)], shell=False)
        return {
            "opened": True,
            "verified": True,
            "ide": "File Explorer",
            "path": str(resolved_dir),
            "rootKey": root_key,
            "pid": proc.pid,
        }

    proc = subprocess.Popen([exe, str(resolved_dir)], shell=False)
    return {
        "opened": True,
        "verified": True,
        "ide": target["name"],
        "path": str(resolved_dir),
        "rootKey": root_key,
        "pid": proc.pid,
    }


async def handle_read_dev_logs(
    args: Dict[str, Any],
    security: SecurityKernel,
) -> Dict[str, Any]:
    resolved_dir, root_key = security.resolve_confined_path(
        args["path"],
        default_root_key="desktop",
        allow_executable_target=True,
    )
    max_lines = max(10, min(200, int(args.get("maxLines", 60))))

    def _scan_logs() -> Dict[str, Any]:
        log_files: List[Path] = []
        if resolved_dir.is_file():
            security.validate_safe_file_read(resolved_dir)
            log_files = [resolved_dir]
        elif resolved_dir.is_dir():
            for root, dirs, files in os.walk(resolved_dir):
                dirs[:] = [d for d in dirs if d not in {"node_modules", ".git", ".venv"}
                           and _visible_child(security, Path(root) / d)]
                for f in files:
                    if f.lower().endswith((".log", ".err", ".out")) or "error" in f.lower():
                        cand = Path(root) / f
                        if _visible_child(security, cand):
                            log_files.append(cand)
                if len(log_files) >= 8:
                    break
        else:
            raise SecurityError("PATH_NOT_FOUND", f"Path '{resolved_dir}' does not exist.", 404)

        findings: List[Dict[str, Any]] = []
        for lf in log_files[:8]:
            try:
                raw_lines = _bounded_workspace_text(security, lf, tail=True).splitlines()
                tail = raw_lines[-max_lines:]
                error_lines = [
                    SecurityKernel.redact_sensitive_text(ln)
                    for ln in tail
                    if ERROR_LINE_RE.search(ln)
                ]
                findings.append(
                    {
                        "file": str(lf),
                        "sampledLines": len(raw_lines),
                        "errorLineCount": len(error_lines),
                        "errorLines": error_lines[:25],
                        "tailPreview": [SecurityKernel.redact_sensitive_text(ln) for ln in tail[-20:]],
                    }
                )
            except (OSError, SecurityError):
                continue

        return {
            "verified": True,
            "path": str(resolved_dir),
            "rootKey": root_key,
            "logsInspected": len(findings),
            "findings": findings,
        }

    return await asyncio.to_thread(_scan_logs)


async def handle_run_dev_preset(
    args: Dict[str, Any],
    security: SecurityKernel,
) -> Dict[str, Any]:
    preset = str(args["preset"]).strip()
    if preset not in PREDEFINED_DEV_PRESETS:
        raise SecurityError(
            "DEV_PRESET_NOT_ALLOWED",
            f"Preset '{preset}' is not allowed. Permitted presets: {', '.join(sorted(PREDEFINED_DEV_PRESETS))}.",
            403,
        )

    resolved_dir, root_key = security.resolve_confined_path(
        args["path"],
        default_root_key="desktop",
        allow_executable_target=True,
        write=preset not in {"git_status", "list_scripts"},
        allow_grants=preset == "list_scripts",
    )
    if not resolved_dir.is_dir():
        raise SecurityError("NOT_A_FOLDER", f"Workspace '{resolved_dir}' is not a directory.", 404)

    if preset == "list_scripts":
        return await handle_inspect_workspace({"path": str(resolved_dir)}, security)

    def _build_cmd() -> List[str]:
        if preset == "git_status":
            git_exe = shutil.which("git")
            if not git_exe:
                raise SecurityError("DEPENDENCY_MISSING", "git executable not found in PATH.", 404)
            return [git_exe, "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false",
                    "--no-optional-locks", "status", "--short", "--branch"]
        if preset in ("npm_test", "npm_build", "tsc_check"):
            npm_exe = shutil.which("npm.cmd" if sys.platform == "win32" else "npm")
            if not npm_exe:
                raise SecurityError("DEPENDENCY_MISSING", "npm executable not found in PATH.", 404)
            if preset == "npm_test":
                return [npm_exe, "test"]
            if preset == "npm_build":
                return [npm_exe, "run", "build"]
            return [npm_exe, "run", "lint"]
        py_exe = sys.executable
        return [py_exe, "-m", "pytest", "-q"]

    cmd = _build_cmd()

    def _run_sync() -> Dict[str, Any]:
        proc = subprocess.run(
            cmd,
            cwd=str(resolved_dir),
            shell=False,
            capture_output=True,
            text=True,
            timeout=25,
        )
        stdout = SecurityKernel.redact_sensitive_text(proc.stdout or "")[-4000:]
        stderr = SecurityKernel.redact_sensitive_text(proc.stderr or "")[-4000:]
        return {
            "verified": proc.returncode == 0,
            "preset": preset,
            "path": str(resolved_dir),
            "rootKey": root_key,
            "exitCode": proc.returncode,
            "stdoutTail": stdout,
            "stderrTail": stderr,
        }

    return await asyncio.to_thread(_run_sync)
