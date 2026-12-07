from __future__ import annotations

import uuid
from threading import RLock
from typing import Any

import psutil

from ..audit_db import AuditDatabase
from ..security import SecurityError, SecurityKernel

_WINDOW_MUTATION_LOCK = RLock()
_STATES = {'minimized': 6, 'maximized': 3, 'normal': 9}


def _state(user32: Any, hwnd: int) -> str:
    if not user32.IsWindow(hwnd):
        return 'missing'
    if user32.IsIconic(hwnd):
        return 'minimized'
    return 'maximized' if user32.IsZoomed(hwnd) else 'normal'


def change_window_state(user32: Any, target: dict, action: str, audit_db: AuditDatabase | None) -> dict:
    from .apps import _validate_app_window, _wait_for_window

    with _WINDOW_MUTATION_LOCK:
        hwnd = _validate_app_window(target, user32, None, None)
        expected = {'minimize': 'minimized', 'maximize': 'maximized', 'restore': 'normal'}[action]
        before = _state(user32, hwnd)
        undo_id = None
        if audit_db and before != expected:
            try:
                started = psutil.Process(target['pid']).create_time()
            except psutil.Error:
                started = None
            if started is not None:
                undo_id = f'undo_{uuid.uuid4().hex}'
                audit_db.record_undo_entry(undo_id=undo_id, action_type='window_state', source_path='Application window',
                                           before_state={'mode': before, 'target': target, 'processStarted': started})
        user32.ShowWindow(hwnd, _STATES[expected])
        verified = _wait_for_window(lambda: _state(user32, hwnd) == expected)
        if verified and undo_id:
            audit_db.confirm_undo_entry(undo_id, {'mode': expected})
        return {'verified': verified, **({'undoId': undo_id} if verified and undo_id else {})}


def restore_window_state(entry: dict, security: SecurityKernel, policy: dict) -> dict:
    from .apps import _validate_app_window, _wait_for_window, ctypes_win32

    with _WINDOW_MUTATION_LOCK:
        if not policy.get('allowGuiAutomation', True):
            raise SecurityError('GUI_AUTOMATION_DISABLED', 'GUI automation is disabled by privacy policy.', 403)
        before = entry['before']
        target = before['target']
        user32 = ctypes_win32()
        hwnd = _validate_app_window(target, user32, security, policy)
        try:
            same_process = before['processStarted'] == psutil.Process(target['pid']).create_time()
        except psutil.Error:
            same_process = False
        if not same_process or _state(user32, hwnd) != entry['after']['mode']:
            raise SecurityError('UNDO_STATE_CHANGED', 'The window identity or state changed after the original action.', 409)
        user32.ShowWindow(hwnd, _STATES[before['mode']])
        return {'verified': _wait_for_window(lambda: _state(user32, hwnd) == before['mode']), 'targetWindow': target}
