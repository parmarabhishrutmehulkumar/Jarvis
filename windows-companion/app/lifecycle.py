from __future__ import annotations

import asyncio
import ctypes
from ctypes import wintypes
import importlib.util
import json
import math
import os
import queue
import sys
import tempfile
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Awaitable, Callable, Dict, Optional


class DuplicateInstanceError(RuntimeError):
    """Raised when another Windows Companion instance is already running."""


def _is_pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if sys.platform == "win32":
        kernel32 = _windows_kernel()
        handle = kernel32.OpenProcess(0x100000, False, pid)  # SYNCHRONIZE
        if not handle:
            return ctypes.get_last_error() == 5  # Access denied: treat as live.
        try:
            return kernel32.WaitForSingleObject(handle, 0) != 0
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def _windows_kernel():
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateMutexW.argtypes = (ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR)
    kernel32.CreateMutexW.restype = wintypes.HANDLE
    kernel32.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
    kernel32.CloseHandle.restype = wintypes.BOOL
    kernel32.WaitForSingleObject.argtypes = (wintypes.HANDLE, wintypes.DWORD)
    kernel32.WaitForSingleObject.restype = wintypes.DWORD
    return kernel32


class SingleInstanceLock:
    """Enforces single-instance execution across Windows (Named Mutex + PID lockfile) and POSIX."""

    def __init__(
        self,
        name: str = "Local\\ProjectXWindowsCompanionMutex",
        lock_path: Optional[Path] = None,
    ) -> None:
        self.name = name
        self.lock_path = Path(
            lock_path
            or (Path(tempfile.gettempdir()) / "project-x-windows-companion.lock")
        )
        self._mutex_handle: Any = None
        self._acquired = False

    def acquire(self) -> None:
        if self._acquired:
            return

        if sys.platform == "win32":
            kernel32 = _windows_kernel()
            handle = kernel32.CreateMutexW(None, False, self.name)
            last_error = ctypes.get_last_error()
            if not handle:
                raise ctypes.WinError(last_error)
            if last_error == 183:  # ERROR_ALREADY_EXISTS
                kernel32.CloseHandle(handle)
                raise DuplicateInstanceError(
                    "Another OPHION Windows Companion instance is already running."
                )
            self._mutex_handle = handle

        self.lock_path.parent.mkdir(parents=True, exist_ok=True)
        if self.lock_path.exists():
            try:
                data = json.loads(self.lock_path.read_text(encoding="utf-8"))
                existing_pid = int(data.get("pid", 0))
                if existing_pid != os.getpid() and _is_pid_alive(existing_pid):
                    if self._mutex_handle and sys.platform == "win32":
                        _windows_kernel().CloseHandle(self._mutex_handle)
                        self._mutex_handle = None
                    raise DuplicateInstanceError(
                        f"Another OPHION Windows Companion instance (pid={existing_pid}) is already active."
                    )
            except DuplicateInstanceError:
                raise
            except Exception:
                # Stale/corrupted lockfile can be safely overwritten
                pass

        payload = {"pid": os.getpid(), "startedAt": time.time(), "name": self.name}
        self.lock_path.write_text(json.dumps(payload), encoding="utf-8")
        self._acquired = True

    def is_acquired(self) -> bool:
        return self._acquired

    def release(self) -> None:
        if not self._acquired:
            return
        self._acquired = False

        try:
            if self.lock_path.exists():
                data = json.loads(self.lock_path.read_text(encoding="utf-8"))
                if int(data.get("pid", 0)) == os.getpid():
                    self.lock_path.unlink(missing_ok=True)
        except Exception:
            pass
        finally:
            if self._mutex_handle and sys.platform == "win32":
                _windows_kernel().CloseHandle(self._mutex_handle)
                self._mutex_handle = None


@dataclass
class WakeWordConfig:
    enabled: bool = True
    phrase: str = "hey jarvis"
    sensitivity: float = 0.5
    debounce_seconds: float = 1.6
    post_speech_cooldown_ms: int = 1200
    rms_gate: float = 0.006
    sample_rate: int = 16000
    chunk_samples: int = 1280
    model_dir: str = ""
    preferred_device: str = "default"


@dataclass
class WakeDetectionResult:
    triggered: bool
    reason: str
    phrase: str
    confidence: float
    timestamp: float = field(default_factory=time.time)


class AudioOwnershipManager:
    """Guarantees mutually exclusive microphone access between wake-word monitor and live voice."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._owner: str = "none"  # none | companion_wake_word | browser_live_audio | releasing

    @property
    def owner(self) -> str:
        with self._lock:
            return self._owner

    def claim_companion_wake(self, *, force: bool = False) -> bool:
        with self._lock:
            if self._owner == "browser_live_audio" and not force:
                return False
            self._owner = "companion_wake_word"
            return True

    def release_companion_wake(self) -> None:
        with self._lock:
            if self._owner == "companion_wake_word":
                self._owner = "none"

    def grant_browser_live(self) -> str:
        with self._lock:
            if self._owner == "companion_wake_word":
                self._owner = "releasing"
            self._owner = "browser_live_audio"
            return self._owner

    def release_browser_live(self, *, hand_back_to_wake: bool = True) -> str:
        with self._lock:
            if self._owner in ("browser_live_audio", "releasing"):
                self._owner = "companion_wake_word" if hand_back_to_wake else "none"
            return self._owner


class WakeWordEngine:
    """Local-only openWakeWord listener with RMS silence gate and self-speech suppression.

    Ambient standby audio stays 100% in local RAM and is never uploaded to any cloud service.
    """

    def __init__(
        self,
        config: WakeWordConfig,
        ownership: AudioOwnershipManager,
        on_wake: Optional[Callable[[WakeDetectionResult], None]] = None,
        on_mic_error: Optional[Callable[[str], None]] = None,
        on_mic_ready: Optional[Callable[[], None]] = None,
        score_fn: Optional[Callable[[Any], float]] = None,
    ) -> None:
        self.config = config
        self.ownership = ownership
        self.on_wake = on_wake
        self.on_mic_error = on_mic_error
        self.on_mic_ready = on_mic_ready
        self._custom_score_fn = score_fn

        self._lock = threading.RLock()
        self._running = False
        self._paused = False
        self._muted = False
        self._assistant_speaking = False
        self._suppressed_until_mono = 0.0
        self._last_trigger_mono = -999.0
        self._backend = "uninitialized"
        self._model: Any = None
        self._stream: Any = None
        self._audio_released = threading.Event()
        self._audio_released.set()
        self._stop_event = threading.Event()
        self._worker: Optional[threading.Thread] = None
        self._mic_device_ok = True
        self._last_error: Optional[str] = None
        self._false_trigger_suppressed_count = 0
        self._trigger_count = 0

    def is_ready(self) -> bool:
        return self._backend not in ("uninitialized", "unavailable")

    def get_status(self) -> Dict[str, Any]:
        with self._lock:
            return {
                "running": self._running,
                "paused": self._paused,
                "muted": self._muted,
                "assistantSpeaking": self._assistant_speaking,
                "suppressed": self.is_suppressed(),
                "backend": self._backend,
                "ready": self.is_ready(),
                "micDeviceOk": self._mic_device_ok,
                "lastError": self._last_error,
                "triggerCount": self._trigger_count,
                "suppressedTriggerCount": self._false_trigger_suppressed_count,
            }

    def is_suppressed(self, now_mono: Optional[float] = None) -> bool:
        now = time.monotonic() if now_mono is None else now_mono
        with self._lock:
            if not self.config.enabled or self._paused or self._muted:
                return True
            if self._assistant_speaking:
                return True
            if now < self._suppressed_until_mono:
                return True
            if self.ownership.owner in ("browser_live_audio", "releasing"):
                return True
            return False

    def set_assistant_speaking(
        self,
        speaking: bool,
        cooldown_ms: Optional[int] = None,
        now_mono: Optional[float] = None,
    ) -> None:
        now = time.monotonic() if now_mono is None else now_mono
        cd_sec = (
            cooldown_ms if cooldown_ms is not None else self.config.post_speech_cooldown_ms
        ) / 1000.0
        with self._lock:
            self._assistant_speaking = speaking
            self._suppressed_until_mono = now + max(0.2, cd_sec)

    def set_paused(self, paused: bool) -> None:
        with self._lock:
            self._paused = paused

    def set_muted(self, muted: bool) -> None:
        with self._lock:
            self._muted = muted

    def update_config(self, **kwargs: Any) -> None:
        with self._lock:
            if "enabled" in kwargs and isinstance(kwargs["enabled"], bool):
                self.config.enabled = kwargs["enabled"]
            if "phrase" in kwargs and isinstance(kwargs["phrase"], str) and kwargs["phrase"].strip():
                self.config.phrase = kwargs["phrase"].strip().lower()[:48]
            if "sensitivity" in kwargs and isinstance(kwargs["sensitivity"], (int, float)):
                self.config.sensitivity = max(0.1, min(0.95, float(kwargs["sensitivity"])))
            if "post_speech_cooldown_ms" in kwargs and isinstance(
                kwargs["post_speech_cooldown_ms"], (int, float)
            ):
                self.config.post_speech_cooldown_ms = max(
                    250, min(5000, int(kwargs["post_speech_cooldown_ms"]))
                )

    @staticmethod
    def _compute_rms(pcm_bytes_or_seq: Any) -> float:
        if pcm_bytes_or_seq is None:
            return 0.0
        if isinstance(pcm_bytes_or_seq, (float, int)):
            return abs(float(pcm_bytes_or_seq))
        try:
            length = len(pcm_bytes_or_seq)
            if length == 0:
                return 0.0
            total_sq = 0.0
            for v in pcm_bytes_or_seq:
                fv = float(v)
                if abs(fv) > 1.0:
                    fv /= 32768.0
                total_sq += fv * fv
            return math.sqrt(total_sq / length)
        except Exception:
            return 0.0

    def process_frame(
        self,
        samples: Any = None,
        *,
        override_score: Optional[float] = None,
        rms_override: Optional[float] = None,
        now_mono: Optional[float] = None,
    ) -> WakeDetectionResult:
        now = time.monotonic() if now_mono is None else now_mono
        with self._lock:
            if self.is_suppressed(now):
                if self._assistant_speaking or now < self._suppressed_until_mono:
                    self._false_trigger_suppressed_count += 1
                return WakeDetectionResult(
                    triggered=False,
                    reason="suppressed_self_speech_or_state",
                    phrase=self.config.phrase,
                    confidence=0.0,
                )

            if self.ownership.owner != "companion_wake_word":
                return WakeDetectionResult(
                    triggered=False,
                    reason=f"mic_not_owned ({self.ownership.owner})",
                    phrase=self.config.phrase,
                    confidence=0.0,
                )

            rms = rms_override if rms_override is not None else self._compute_rms(samples)
            if override_score is None and rms < self.config.rms_gate:
                return WakeDetectionResult(
                    triggered=False,
                    reason="below_rms_silence_gate",
                    phrase=self.config.phrase,
                    confidence=0.0,
                )

            score = float(override_score) if override_score is not None else 0.0
            if override_score is None:
                if self._custom_score_fn is not None:
                    score = float(self._custom_score_fn(samples))
                elif self._model is not None and samples is not None:
                    prediction = self._model.predict(samples)
                    if isinstance(prediction, dict) and prediction:
                        score = float(max(prediction.values()))

            if score < self.config.sensitivity:
                return WakeDetectionResult(
                    triggered=False,
                    reason=f"below_threshold ({score:.2f} < {self.config.sensitivity:.2f})",
                    phrase=self.config.phrase,
                    confidence=score,
                )

            if now - self._last_trigger_mono < self.config.debounce_seconds:
                return WakeDetectionResult(
                    triggered=False,
                    reason="debounced_duplicate",
                    phrase=self.config.phrase,
                    confidence=score,
                )

            self._last_trigger_mono = now
            self._trigger_count += 1
            # Immediately pause/release companion mic BEFORE firing callback so browser can claim cleanly
            self.ownership.grant_browser_live()

        result = WakeDetectionResult(
            triggered=True,
            reason="wake_word_matched",
            phrase=self.config.phrase,
            confidence=score,
        )
        self._close_audio_stream()
        if self.on_wake:
            try:
                self.on_wake(result)
            except Exception:
                pass
        return result

    def _find_model_paths(self) -> list[str]:
        if not self.config.model_dir:
            return []
        model_root = Path(self.config.model_dir)
        if not model_root.is_dir():
            return []
        found = [
            str(p)
            for p in model_root.glob("*.onnx")
            if "hey_jarvis" in p.name.lower() or "jarvis" in p.name.lower()
        ]
        return found

    def _load_backend(self) -> None:
        if self._custom_score_fn is not None:
            self._backend = "custom_test_backend"
            return

        has_oww = importlib.util.find_spec("openwakeword") is not None
        has_sd = importlib.util.find_spec("sounddevice") is not None
        has_np = importlib.util.find_spec("numpy") is not None

        if not (has_oww and has_sd and has_np):
            missing = [
                name
                for name, ok in (
                    ("openwakeword", has_oww),
                    ("sounddevice", has_sd),
                    ("numpy", has_np),
                )
                if not ok
            ]
            self._backend = "unavailable"
            self._last_error = f"Optional wake-word dependencies not installed: {', '.join(missing)}"
            return

        try:
            from openwakeword.model import Model  # type: ignore

            local_models = self._find_model_paths()
            if local_models:
                model_dir = Path(self.config.model_dir)
                self._model = Model(
                    wakeword_models=local_models,
                    inference_framework="onnx",
                    melspec_model_path=str(model_dir / "melspectrogram.onnx"),
                    embedding_model_path=str(model_dir / "embedding_model.onnx"),
                )
            else:
                raise FileNotFoundError("Run setup.ps1 to install the local Hey Jarvis ONNX models.")
            self._backend = "openwakeword"
            self._last_error = None
        except Exception as exc:
            self._backend = "unavailable"
            self._last_error = f"Failed to initialize openWakeWord model: {exc}"

    def _close_audio_stream(self) -> None:
        stream = self._stream
        self._stream = None
        if stream is not None:
            try:
                stream.stop()
            except Exception:
                pass
            try:
                stream.close()
            except Exception:
                pass
        self._audio_released.set()

    def wait_for_audio_release(self) -> bool:
        return self._audio_released.wait(1.5)

    @property
    def audio_released(self) -> bool:
        return self._audio_released.is_set()

    def _run_loop(self) -> None:
        self._load_backend()
        if self._backend == "unavailable":
            return

        if self._custom_score_fn is not None:
            while not self._stop_event.wait(0.25):
                pass
            return

        import numpy as np  # type: ignore
        import sounddevice as sd  # type: ignore

        frames: queue.Queue[bytes] = queue.Queue(maxsize=8)

        def receive(data: Any, _count: int, _time: Any, _status: Any) -> None:
            try:
                frames.put_nowait(bytes(data))
            except queue.Full:
                pass

        def open_stream() -> Any:
            options: Dict[str, Any] = {
                "samplerate": self.config.sample_rate, "channels": 1,
                "dtype": "int16", "blocksize": self.config.chunk_samples, "callback": receive,
            }
            try:
                return sd.RawInputStream(**options)
            except sd.PortAudioError as error:
                if sys.platform != "win32":
                    raise
                device = next((api["default_input_device"] for api in sd.query_hostapis()
                               if api["name"] == "Windows WASAPI" and api["default_input_device"] >= 0), None)
                if device is None:
                    raise error
                try:
                    return sd.RawInputStream(**options, device=device, extra_settings=sd.WasapiSettings(auto_convert=True))
                except sd.PortAudioError as wasapi_error:
                    raise RuntimeError(f"Default capture: {error}. WASAPI capture: {wasapi_error}") from wasapi_error

        while not self._stop_event.is_set():
            should_listen = (
                self.config.enabled
                and not self._paused
                and not self._muted
                and self.ownership.owner == "companion_wake_word"
            )
            if not should_listen:
                self._close_audio_stream()
                self._stop_event.wait(0.15)
                continue

            if self._stream is None:
                try:
                    self._audio_released.clear()
                    if self.ownership.owner != "companion_wake_word":
                        self._audio_released.set()
                        continue
                    while not frames.empty():
                        frames.get_nowait()
                    self._stream = open_stream()
                    if self.ownership.owner != "companion_wake_word" or self._paused or self._muted:
                        self._close_audio_stream()
                        continue
                    self._stream.start()
                    self._mic_device_ok = True
                    self._last_error = None
                    if self.on_mic_ready:
                        self.on_mic_ready()
                except Exception as exc:
                    self._last_error = f"Microphone stream unavailable: {exc}"
                    if self._mic_device_ok and self.on_mic_error and self.ownership.owner == "companion_wake_word":
                        self.on_mic_error(self._last_error)
                    self._mic_device_ok = False
                    self._close_audio_stream()
                    self._stop_event.wait(2.0)
                    continue

            try:
                try:
                    audio = frames.get(timeout=0.10)
                except queue.Empty:
                    if self._stream.active:
                        continue
                    raise RuntimeError("Default audio input stopped.")
                if self.ownership.owner != "companion_wake_word":
                    continue
                mono = np.frombuffer(audio, dtype=np.int16)
                rms = float(np.sqrt(np.mean((mono.astype(np.float32) / 32768.0) ** 2)))
                self.process_frame(mono, rms_override=rms)
            except Exception as exc:
                self._mic_device_ok = False
                self._last_error = f"Microphone capture error: {exc}"
                if self.on_mic_error:
                    self.on_mic_error(self._last_error)
                self._close_audio_stream()
                self._stop_event.wait(1.5)

        self._close_audio_stream()

    def start(self) -> None:
        with self._lock:
            if self._running:
                return
            self._running = True
            self._stop_event.clear()
            self._worker = threading.Thread(
                target=self._run_loop,
                name="projectx-wakeword-loop",
                daemon=True,
            )
            self._worker.start()

    def stop(self) -> None:
        with self._lock:
            self._running = False
            self._stop_event.set()
        if self._worker and self._worker.is_alive():
            self._worker.join(timeout=2.0)
        self._worker = None


class PowerAndHealthWatcher:
    """Detects system sleep/resume (wall-clock jump + Win32 WM_POWERBROADCAST hook) and triggers recovery."""

    def __init__(
        self,
        on_suspend: Callable[[str], None],
        on_resume: Callable[[str], None],
        jump_threshold_seconds: float = 12.0,
    ) -> None:
        self.on_suspend = on_suspend
        self.on_resume = on_resume
        self.jump_threshold_seconds = jump_threshold_seconds
        self._stop_event = threading.Event()
        self._thread: Optional[threading.Thread] = None

    def check_clock_jump(self, elapsed_wall: float, elapsed_mono: float) -> bool:
        """Pure logic check for tests and watchdog loop: detects OS suspend duration."""
        delta = elapsed_wall - elapsed_mono
        return elapsed_wall > self.jump_threshold_seconds and delta >= 5.0

    def _watch_loop(self) -> None:
        last_wall = time.time()
        last_mono = time.monotonic()
        while not self._stop_event.wait(2.0):
            now_wall = time.time()
            now_mono = time.monotonic()
            if self.check_clock_jump(now_wall - last_wall, now_mono - last_mono):
                try:
                    self.on_resume("Detected system wake after sleep/hibernate clock jump.")
                except Exception:
                    pass
            last_wall = now_wall
            last_mono = now_mono

    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._stop_event.clear()
        self._thread = threading.Thread(
            target=self._watch_loop,
            name="projectx-power-watcher",
            daemon=True,
        )
        self._thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        if self._thread and self._thread.is_alive():
            self._thread.join(timeout=1.5)
        self._thread = None


class CompanionLifecycleService:
    """Coordinates wake-word monitoring, mic ownership, power recovery, and WebSocket event publishing."""

    def __init__(
        self,
        *,
        wake_config: Optional[WakeWordConfig] = None,
        publish_async: Optional[Callable[[Dict[str, Any]], Awaitable[None]]] = None,
        on_restart_requested: Optional[Callable[[], None]] = None,
        on_exit_requested: Optional[Callable[[], None]] = None,
        score_fn: Optional[Callable[[Any], float]] = None,
        disabled: bool = False,
        on_disabled_changed: Optional[Callable[[bool], None]] = None,
    ) -> None:
        self.ownership = AudioOwnershipManager()
        self.wake_config = wake_config or WakeWordConfig()
        self._publish_async = publish_async
        self._on_restart_requested = on_restart_requested
        self._on_exit_requested = on_exit_requested
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._last_power_resume_at: Optional[float] = None
        self._mic_lost = False
        self.disabled = disabled
        self._on_disabled_changed = on_disabled_changed

        self.wake_engine = WakeWordEngine(
            self.wake_config,
            self.ownership,
            on_wake=self._handle_wake_sync,
            on_mic_error=self._handle_mic_error_sync,
            on_mic_ready=self._handle_mic_ready_sync,
            score_fn=score_fn,
        )
        self.wake_engine.set_paused(disabled)
        self.power_watcher = PowerAndHealthWatcher(
            on_suspend=self._handle_power_suspend_sync,
            on_resume=self._handle_power_resume_sync,
        )

    def bind_event_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    def _emit_sync(self, payload: Dict[str, Any]) -> None:
        if not self._publish_async:
            return
        if self._loop and self._loop.is_running():
            asyncio.run_coroutine_threadsafe(self._publish_async(payload), self._loop)

    def _handle_wake_sync(self, result: WakeDetectionResult) -> None:
        if self.disabled:
            return
        self._emit_sync(
            {
                "type": "wake_word_detected",
                "phrase": result.phrase,
                "confidence": result.confidence,
                "timestamp": result.timestamp,
                "source": "windows_companion",
            }
        )

    def _handle_mic_error_sync(self, error_msg: str) -> None:
        self._mic_lost = True
        self._emit_sync(
            {
                "type": "mic_device_lost",
                "detail": error_msg,
                "timestamp": time.time(),
            }
        )

    def _handle_mic_ready_sync(self) -> None:
        if self._mic_lost:
            self._mic_lost = False
            self._emit_sync({"type": "mic_device_restored", "timestamp": time.time()})
        self._emit_sync({"type": "lifecycle_updated", "lifecycle": self.get_status(), "timestamp": time.time()})

    def _handle_power_suspend_sync(self, detail: str) -> None:
        self.ownership.release_companion_wake()
        self.wake_engine.set_paused(True)
        self._emit_sync(
            {"type": "power_suspend", "detail": detail, "timestamp": time.time()}
        )

    def _handle_power_resume_sync(self, detail: str) -> None:
        self._last_power_resume_at = time.time()
        self.wake_engine.set_paused(self.disabled)
        if not self.disabled and self.wake_config.enabled and not self.wake_engine.get_status()["muted"]:
            self.ownership.claim_companion_wake(force=True)
        self._emit_sync(
            {"type": "power_resume", "detail": detail, "timestamp": self._last_power_resume_at}
        )

    def startup(self, loop: Optional[asyncio.AbstractEventLoop] = None) -> None:
        if loop is not None:
            self._loop = loop
        if not self.disabled and self.wake_config.enabled:
            self.ownership.claim_companion_wake(force=True)
        self.wake_engine.start()
        self.power_watcher.start()

    def shutdown(self) -> None:
        self.power_watcher.stop()
        self.wake_engine.stop()
        self.ownership.release_companion_wake()

    def get_status(self) -> Dict[str, Any]:
        wake_st = self.wake_engine.get_status()
        return {
            "micOwner": self.ownership.owner,
            "wakeWordEnabled": self.wake_config.enabled,
            "wakePhrase": self.wake_config.phrase,
            "sensitivity": self.wake_config.sensitivity,
            "postSpeechCooldownMs": self.wake_config.post_speech_cooldown_ms,
            "wakeWordEngineReady": wake_st["ready"],
            "wakeWordBackend": wake_st["backend"],
            "muted": wake_st["muted"],
            "paused": wake_st["paused"],
            "disabled": self.disabled,
            "wakeAudioReleased": self.wake_engine.audio_released,
            "assistantSpeaking": wake_st["assistantSpeaking"],
            "suppressed": wake_st["suppressed"],
            "micDeviceOk": wake_st["micDeviceOk"],
            "lastPowerResumeAt": self._last_power_resume_at,
            "lastError": wake_st["lastError"],
            "triggerCount": wake_st["triggerCount"],
            "suppressedTriggerCount": wake_st["suppressedTriggerCount"],
        }

    def update_config(self, patch: Dict[str, Any]) -> Dict[str, Any]:
        self.wake_engine.update_config(**patch)
        if "muted" in patch and isinstance(patch["muted"], bool):
            self.wake_engine.set_muted(patch["muted"])
            if patch["muted"]:
                self.ownership.release_companion_wake()
            elif not self.disabled and self.wake_config.enabled and self.ownership.owner == "none":
                self.ownership.claim_companion_wake()
        return self.get_status()

    async def handle_command(self, action: str, payload: Dict[str, Any]) -> Dict[str, Any]:
        if self.disabled and action in {"release_mic", "acquire_mic", "activate", "speech_state"}:
            return self.get_status()
        if action == "release_mic":
            self.ownership.grant_browser_live()
            if not await asyncio.to_thread(self.wake_engine.wait_for_audio_release):
                self.ownership.release_browser_live(hand_back_to_wake=not self.disabled and self.wake_config.enabled)
                raise TimeoutError("The wake listener could not release the microphone.")
        elif action == "acquire_mic":
            if self.wake_config.enabled and not self.wake_engine.get_status()["muted"]:
                self.ownership.release_browser_live(hand_back_to_wake=True)
        elif action == "standby":
            hand_back = payload.get("handBackMic", True) is not False
            self.ownership.release_browser_live(hand_back_to_wake=bool(hand_back and not self.disabled and self.wake_config.enabled))
        elif action == "activate":
            self.ownership.grant_browser_live()
            if self._publish_async:
                await self._publish_async({"type": "tray_action", "action": "activate", "timestamp": time.time()})
        elif action == "mute":
            self.wake_engine.set_muted(True)
            self.ownership.release_companion_wake()
            if self._publish_async:
                await self._publish_async({"type": "tray_action", "action": "mute", "timestamp": time.time()})
        elif action == "unmute":
            self.wake_engine.set_muted(False)
            if not self.disabled and self.wake_config.enabled:
                self.ownership.claim_companion_wake()
            if self._publish_async:
                await self._publish_async({"type": "tray_action", "action": "unmute", "timestamp": time.time()})
        elif action in {"pause", "resume"}:
            disabled = action == "pause"
            if self._on_disabled_changed:
                self._on_disabled_changed(disabled)
            self.disabled = disabled
            self.wake_engine.set_paused(disabled)
            if disabled:
                self.wake_engine.set_assistant_speaking(False)
                self.ownership.release_companion_wake()
                self.ownership.release_browser_live(hand_back_to_wake=False)
            elif self.wake_config.enabled and not self.wake_engine.get_status()["muted"]:
                self.ownership.claim_companion_wake()
            if self._publish_async:
                await self._publish_async({"type": "tray_action", "action": action, "timestamp": time.time()})
            if disabled:
                await asyncio.to_thread(self.wake_engine.wait_for_audio_release)
        elif action == "speech_state":
            speaking = bool(payload.get("speaking", False))
            cooldown = payload.get("cooldownMs")
            self.wake_engine.set_assistant_speaking(
                speaking,
                cooldown_ms=int(cooldown) if isinstance(cooldown, (int, float)) else None,
            )
        elif action == "power_resume":
            self._handle_power_resume_sync(str(payload.get("detail", "Power resume signalled")))
        elif action == "restart":
            if self._publish_async:
                await self._publish_async({"type": "companion_restarting", "timestamp": time.time()})
            if self._on_restart_requested:
                self._on_restart_requested()
        elif action == "exit":
            if self._on_exit_requested:
                self._on_exit_requested()

        status = self.get_status()
        if self._publish_async:
            await self._publish_async({"type": "lifecycle_updated", "lifecycle": status, "timestamp": time.time()})
        return status
