from __future__ import annotations

import json
import sqlite3
import threading
import time
from contextvars import ContextVar
from pathlib import Path
from typing import Any, Dict, List, Optional


undo_execution: ContextVar[tuple[str, str] | None] = ContextVar('undo_execution', default=None)



def _encode_audit_json(value: Any, limit: int) -> str:
    """Keep the audit size limit without storing malformed JSON or raw previews."""
    encoded = json.dumps(value, default=str)
    if len(encoded) <= limit:
        return encoded
    return json.dumps({"_audit_truncated": True, "originalChars": len(encoded)})


def _decode_audit_json(value: Optional[str], default: Any) -> Any:
    """Tolerate legacy truncated audit records without modifying their contents."""
    if not value:
        return default
    try:
        return json.loads(value)
    except (ValueError, TypeError):
        return {"_audit_invalid_json": True}


class AuditDatabase:
    """Thread-safe SQLite store for audit logs, permission overrides, and pending approvals."""

    def __init__(self, db_path: str) -> None:
        self.db_path = db_path
        if db_path != ":memory:":
            Path(db_path).parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._conn = sqlite3.connect(db_path, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._init_schema()

    def _init_schema(self) -> None:
        with self._lock:
            self._conn.execute("PRAGMA journal_mode=WAL;")
            self._conn.execute(
                """
                CREATE TABLE IF NOT EXISTS audit_logs (
                    id TEXT PRIMARY KEY,
                    request_id TEXT NOT NULL,
                    tool_name TEXT NOT NULL,
                    status TEXT NOT NULL,
                    summary TEXT NOT NULL,
                    args_json TEXT NOT NULL,
                    result_json TEXT,
                    error_code TEXT,
                    error_message TEXT,
                    verified INTEGER NOT NULL DEFAULT 0,
                    duration_ms INTEGER NOT NULL DEFAULT 0,
                    created_at INTEGER NOT NULL
                );
                """
            )
            self._conn.execute(
                """
                CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at
                ON audit_logs (created_at DESC);
                """
            )
            self._conn.execute(
                """
                CREATE TABLE IF NOT EXISTS permission_overrides (
                    tool_name TEXT PRIMARY KEY,
                    enabled INTEGER NOT NULL,
                    require_confirmation INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );
                """
            )
            self._conn.execute(
                """
                CREATE TABLE IF NOT EXISTS pending_approvals (
                    approval_id TEXT PRIMARY KEY,
                    request_id TEXT NOT NULL,
                    tool_name TEXT NOT NULL,
                    args_json TEXT NOT NULL,
                    reason TEXT NOT NULL,
                    status TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    resolved_at INTEGER,
                    context_session TEXT
                );
                """
            )
            if "context_session" not in {column[1] for column in self._conn.execute("PRAGMA table_info(pending_approvals)")}:
                self._conn.execute("ALTER TABLE pending_approvals ADD COLUMN context_session TEXT")
            self._conn.execute(
                """
                CREATE TABLE IF NOT EXISTS policy_settings (
                    policy_key TEXT PRIMARY KEY,
                    value_json TEXT NOT NULL,
                    updated_at INTEGER NOT NULL
                );
                """
            )
            self._conn.execute(
                """
                CREATE TABLE IF NOT EXISTS undo_journal (
                    undo_id TEXT PRIMARY KEY,
                    action_type TEXT NOT NULL,
                    source_path TEXT NOT NULL,
                    target_path TEXT,
                    backup_content TEXT,
                    undone INTEGER NOT NULL DEFAULT 0,
                    created_at INTEGER NOT NULL
                );
                """
            )
            undo_columns = {row['name'] for row in self._conn.execute('PRAGMA table_info(undo_journal)')}
            for column in ('before_json', 'after_json', 'request_id', 'tool_name'):
                if column not in undo_columns:
                    self._conn.execute(f'ALTER TABLE undo_journal ADD COLUMN {column} TEXT')
            self._conn.commit()

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    def record_audit(
        self,
        *,
        entry_id: str,
        request_id: str,
        tool_name: str,
        status: str,
        summary: str,
        args: Dict[str, Any],
        result: Optional[Dict[str, Any]] = None,
        error_code: Optional[str] = None,
        error_message: Optional[str] = None,
        verified: bool = False,
        duration_ms: int = 0,
        created_at: Optional[int] = None,
    ) -> Dict[str, Any]:
        ts = created_at if created_at is not None else int(time.time() * 1000)
        args_json = _encode_audit_json(args, 4000)
        result_json = _encode_audit_json(result, 8000) if result is not None else None

        with self._lock:
            self._conn.execute(
                """
                INSERT INTO audit_logs (
                    id, request_id, tool_name, status, summary, args_json, result_json,
                    error_code, error_message, verified, duration_ms, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    entry_id,
                    request_id,
                    tool_name,
                    status,
                    summary[:500],
                    args_json,
                    result_json,
                    error_code,
                    error_message[:500] if error_message else None,
                    1 if verified else 0,
                    int(duration_ms),
                    ts,
                ),
            )
            self._conn.commit()

        return {
            "id": entry_id,
            "requestId": request_id,
            "toolName": tool_name,
            "status": status,
            "summary": summary[:500],
            "errorCode": error_code,
            "errorMessage": error_message[:500] if error_message else None,
            "verified": verified,
            "durationMs": int(duration_ms),
            "createdAt": ts,
        }

    def list_audit(self, limit: int = 100) -> List[Dict[str, Any]]:
        safe_limit = max(1, min(500, int(limit)))
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT id, request_id, tool_name, status, summary, args_json, result_json,
                       error_code, error_message, verified, duration_ms, created_at
                FROM audit_logs
                ORDER BY created_at DESC
                LIMIT ?
                """,
                (safe_limit,),
            ).fetchall()

        entries: List[Dict[str, Any]] = []
        for row in rows:
            entries.append(
                {
                    "id": row["id"],
                    "requestId": row["request_id"],
                    "toolName": row["tool_name"],
                    "status": row["status"],
                    "summary": row["summary"],
                    "args": _decode_audit_json(row["args_json"], {}),
                    "result": _decode_audit_json(row["result_json"], None),
                    "errorCode": row["error_code"],
                    "errorMessage": row["error_message"],
                    "verified": bool(row["verified"]),
                    "durationMs": int(row["duration_ms"]),
                    "createdAt": int(row["created_at"]),
                }
            )
        return entries

    def get_permission_override(self, tool_name: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            row = self._conn.execute(
                """
                SELECT tool_name, enabled, require_confirmation, updated_at
                FROM permission_overrides
                WHERE tool_name = ?
                """,
                (tool_name,),
            ).fetchone()
        if not row:
            return None
        return {
            "toolName": row["tool_name"],
            "enabled": bool(row["enabled"]),
            "requireConfirmation": bool(row["require_confirmation"]),
            "updatedAt": int(row["updated_at"]),
        }

    def list_permission_overrides(self) -> Dict[str, Dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT tool_name, enabled, require_confirmation, updated_at
                FROM permission_overrides
                """
            ).fetchall()
        return {
            row["tool_name"]: {
                "toolName": row["tool_name"],
                "enabled": bool(row["enabled"]),
                "requireConfirmation": bool(row["require_confirmation"]),
                "updatedAt": int(row["updated_at"]),
            }
            for row in rows
        }

    def set_permission_override(
        self, tool_name: str, enabled: bool, require_confirmation: bool
    ) -> Dict[str, Any]:
        return self.set_permission_overrides([(tool_name, enabled, require_confirmation)])[0]

    def set_permission_overrides(self, changes: list[tuple[str, bool, bool]]) -> list[Dict[str, Any]]:
        ts = int(time.time() * 1000)
        with self._lock, self._conn:
            self._conn.executemany(
                """
                INSERT INTO permission_overrides (tool_name, enabled, require_confirmation, updated_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(tool_name) DO UPDATE SET
                    enabled = excluded.enabled,
                    require_confirmation = excluded.require_confirmation,
                    updated_at = excluded.updated_at
                """,
                [(name, int(enabled), int(confirm), ts) for name, enabled, confirm in changes],
            )
        return [{
            "toolName": name,
            "enabled": enabled,
            "requireConfirmation": confirm,
            "updatedAt": ts,
        } for name, enabled, confirm in changes]

    def save_pending_approval(
        self, *, approval_id: str, request_id: str, tool_name: str, args: Dict[str, Any], reason: str,
        context_session: Optional[str] = None,
    ) -> Dict[str, Any]:
        ts = int(time.time() * 1000)
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO pending_approvals (
                    approval_id, request_id, tool_name, args_json, reason, status, created_at, context_session
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (approval_id, request_id, tool_name, json.dumps(args, default=str), reason, "pending", ts, context_session),
            )
            self._conn.commit()
        return {
            "approvalId": approval_id,
            "requestId": request_id,
            "toolName": tool_name,
            "args": args,
            "reason": reason,
            "status": "pending",
            "createdAt": ts,
        }

    def get_pending_approval(self, approval_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            row = self._conn.execute(
                """
                SELECT approval_id, request_id, tool_name, args_json, reason, status, created_at, resolved_at, context_session
                FROM pending_approvals
                WHERE approval_id = ?
                """,
                (approval_id,),
            ).fetchone()
        if not row:
            return None
        return {
            "approvalId": row["approval_id"],
            "requestId": row["request_id"],
            "toolName": row["tool_name"],
            "args": json.loads(row["args_json"]) if row["args_json"] else {},
            "reason": row["reason"],
            "status": row["status"],
            "createdAt": int(row["created_at"]),
            "resolvedAt": int(row["resolved_at"]) if row["resolved_at"] is not None else None,
            "contextSession": row["context_session"],
        }

    def list_pending_approvals(self) -> List[Dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT approval_id, request_id, tool_name, args_json, reason, status, created_at
                FROM pending_approvals
                WHERE status = 'pending'
                ORDER BY created_at DESC
                """
            ).fetchall()
        return [
            {
                "approvalId": row["approval_id"],
                "requestId": row["request_id"],
                "toolName": row["tool_name"],
                "args": json.loads(row["args_json"]) if row["args_json"] else {},
                "reason": row["reason"],
                "status": row["status"],
                "createdAt": int(row["created_at"]),
            }
            for row in rows
        ]

    def resolve_pending_approval(self, approval_id: str, approved: bool) -> Optional[Dict[str, Any]]:
        ts = int(time.time() * 1000)
        next_status = "approved" if approved else "rejected"
        with self._lock:
            write = self._conn.execute(
                """
                UPDATE pending_approvals
                SET status = CASE WHEN created_at <= ? THEN 'rejected' ELSE ? END, resolved_at = ?
                WHERE approval_id = ? AND status = 'pending'
                """,
                (ts - 120_000, next_status, ts, approval_id),
            )
            self._conn.commit()
            if write.rowcount != 1:
                return None
        return self.get_pending_approval(approval_id)

    def get_policy_map(self) -> Dict[str, Any]:
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT policy_key, value_json
                FROM policy_settings
                """
            ).fetchall()
        out: Dict[str, Any] = {}
        for row in rows:
            try:
                out[row["policy_key"]] = json.loads(row["value_json"])
            except Exception:
                continue
        return out

    def set_policy_values(self, patch: Dict[str, Any]) -> Dict[str, Any]:
        ts = int(time.time() * 1000)
        with self._lock:
            for key, val in patch.items():
                self._conn.execute(
                    """
                    INSERT INTO policy_settings (policy_key, value_json, updated_at)
                    VALUES (?, ?, ?)
                    ON CONFLICT(policy_key) DO UPDATE SET
                        value_json = excluded.value_json,
                        updated_at = excluded.updated_at
                    """,
                    (key, json.dumps(val), ts),
                )
            self._conn.commit()
        return self.get_policy_map()

    def record_undo_entry(
        self,
        *,
        undo_id: str,
        action_type: str,
        source_path: str,
        target_path: Optional[str] = None,
        backup_content: Optional[str] = None,
        before_state: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        ts = int(time.time() * 1000)
        request_id, tool_name = undo_execution.get() or (None, None)
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO undo_journal (
                    undo_id, action_type, source_path, target_path, backup_content, undone, created_at, before_json, request_id, tool_name
                ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
                """,
                (undo_id, action_type, source_path, target_path, backup_content, ts,
                 json.dumps(before_state) if before_state is not None else None, request_id, tool_name),
            )
            self._conn.commit()
        return {
            "undoId": undo_id,
            "actionType": action_type,
            "sourcePath": source_path,
            "targetPath": target_path,
            "undone": False,
            "createdAt": ts,
        }

    def confirm_undo_entry(self, undo_id: str, after_state: Dict[str, Any]) -> None:
        with self._lock:
            self._conn.execute('UPDATE undo_journal SET after_json = ? WHERE undo_id = ?', (json.dumps(after_state), undo_id))
            self._conn.commit()

    def list_undo_entries(self, limit: int = 30) -> List[Dict[str, Any]]:
        safe_limit = max(1, min(100, int(limit)))
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT undo_id, action_type, source_path, target_path, undone, created_at, request_id, after_json
                FROM undo_journal
                ORDER BY rowid DESC
                LIMIT ?
                """,
                (safe_limit,),
            ).fetchall()
        return [
            {
                "undoId": row["undo_id"],
                "actionType": row["action_type"],
                "sourcePath": row["source_path"],
                "targetPath": row["target_path"],
                "undone": bool(row["undone"]),
                "createdAt": int(row["created_at"]),
                "requestId": row["request_id"],
                "reversible": bool(row["after_json"] and not row["undone"]),
            }
            for row in rows
        ]

    def get_latest_undoable_entry(self, undo_id: Optional[str] = None, *, files_only: bool = False) -> Optional[Dict[str, Any]]:
        with self._lock:
            if undo_id:
                row = self._conn.execute(
                    """
                    SELECT *
                    FROM undo_journal
                    WHERE undo_id = ? AND undone = 0 AND after_json IS NOT NULL
                      AND (? = 0 OR action_type IN ('create_folder', 'create_file', 'overwrite_file', 'copy', 'move', 'rename'))
                    """,
                    (undo_id, files_only),
                ).fetchone()
            else:
                row = self._conn.execute(
                    """
                    SELECT *
                    FROM undo_journal
                    WHERE undone = 0 AND after_json IS NOT NULL
                      AND (? = 0 OR action_type IN ('create_folder', 'create_file', 'overwrite_file', 'copy', 'move', 'rename'))
                    ORDER BY rowid DESC
                    LIMIT 1
                    """, (files_only,)
                ).fetchone()
        if not row:
            return None
        return {
            "undoId": row["undo_id"],
            "actionType": row["action_type"],
            "sourcePath": row["source_path"],
            "targetPath": row["target_path"],
            "backupContent": row["backup_content"],
            "before": json.loads(row["before_json"]) if row["before_json"] else {},
            "after": json.loads(row["after_json"]),
            "requestId": row["request_id"],
            "toolName": row["tool_name"],
            "undone": bool(row["undone"]),
            "createdAt": int(row["created_at"]),
        }

    def mark_undo_applied(self, undo_id: str) -> None:
        with self._lock:
            self._conn.execute(
                """
                UPDATE undo_journal
                SET undone = 1
                WHERE undo_id = ?
                """,
                (undo_id,),
            )
            self._conn.commit()
