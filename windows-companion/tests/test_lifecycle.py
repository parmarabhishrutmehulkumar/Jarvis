from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

COMPANION_ROOT = Path(__file__).resolve().parent.parent
if str(COMPANION_ROOT) not in sys.path:
    sys.path.insert(0, str(COMPANION_ROOT))

from app.lifecycle import (
    AudioOwnershipManager,
    CompanionLifecycleService,
    DuplicateInstanceError,
    PowerAndHealthWatcher,
    SingleInstanceLock,
    WakeWordConfig,
    WakeWordEngine,
)


class TestPhase10WindowsLifecycle(unittest.TestCase):
    def test_single_instance_lock_blocks_live_duplicate_and_releases(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lock_path = Path(tmp) / "companion.lock"
            # Simulate an active lock held by another live PID
            live_other_pid = os.getppid() if os.getppid() > 0 and os.getppid() != os.getpid() else 1
            lock_path.write_text(json.dumps({"pid": live_other_pid}), encoding="utf-8")

            blocked_lock = SingleInstanceLock(
                name="Local\\ProjectXTestBlockedMutex",
                lock_path=lock_path,
            )
            with self.assertRaises(DuplicateInstanceError):
                blocked_lock.acquire()

            # Stale lockfile can be reclaimed and cleanly released
            lock_path.write_text(json.dumps({"pid": 999999}), encoding="utf-8")
            lock = SingleInstanceLock(
                name="Local\\ProjectXTestOwnedMutex",
                lock_path=lock_path,
            )
            lock.acquire()
            self.assertTrue(lock.is_acquired())
            self.assertTrue(lock_path.exists())
            if os.name == "nt":
                duplicate = SingleInstanceLock(name=lock.name, lock_path=lock_path)
                with self.assertRaises(DuplicateInstanceError):
                    duplicate.acquire()
            lock.release()
            self.assertFalse(lock.is_acquired())
            self.assertFalse(lock_path.exists())

    def test_audio_ownership_exclusivity(self) -> None:
        ownership = AudioOwnershipManager()
        self.assertEqual(ownership.owner, "none")

        self.assertTrue(ownership.claim_companion_wake())
        self.assertEqual(ownership.owner, "companion_wake_word")

        self.assertEqual(ownership.grant_browser_live(), "browser_live_audio")
        # Companion must NOT reclaim mic while browser holds live session
        self.assertFalse(ownership.claim_companion_wake())
        self.assertEqual(ownership.owner, "browser_live_audio")

        self.assertEqual(ownership.release_browser_live(hand_back_to_wake=True), "companion_wake_word")

    def test_wake_word_engine_sensitivity_self_speech_and_debounce(self) -> None:
        ownership = AudioOwnershipManager()
        ownership.claim_companion_wake()
        events = []
        cfg = WakeWordConfig(
            enabled=True,
            phrase="hey jarvis",
            sensitivity=0.55,
            debounce_seconds=1.5,
            post_speech_cooldown_ms=1000,
        )
        engine = WakeWordEngine(
            cfg,
            ownership,
            on_wake=lambda res: events.append(res),
            score_fn=lambda _samples: 0.9,
        )

        # Silence RMS gate drops idle audio cleanly before ML inference
        silent = engine.process_frame([0, 0, 0, 0], now_mono=10.0)
        self.assertFalse(silent.triggered)
        self.assertEqual(silent.reason, "below_rms_silence_gate")

        # Confidence below threshold rejected
        low = engine.process_frame(rms_override=0.2, override_score=0.40, now_mono=11.0)
        self.assertFalse(low.triggered)
        self.assertIn("below_threshold", low.reason)

        # Assistant speaking suppresses wake trigger completely
        engine.set_assistant_speaking(True, cooldown_ms=1000, now_mono=12.0)
        suppressed_speaking = engine.process_frame(rms_override=0.3, override_score=0.95, now_mono=12.2)
        self.assertFalse(suppressed_speaking.triggered)
        self.assertEqual(suppressed_speaking.reason, "suppressed_self_speech_or_state")

        # Post-speech cooldown suppresses residual tail
        engine.set_assistant_speaking(False, cooldown_ms=1000, now_mono=13.0)
        suppressed_cooldown = engine.process_frame(rms_override=0.3, override_score=0.95, now_mono=13.5)
        self.assertFalse(suppressed_cooldown.triggered)

        # After cooldown elapses, valid Hey Jarvis triggers once & transfers mic ownership
        triggered = engine.process_frame(rms_override=0.3, override_score=0.92, now_mono=14.5)
        self.assertTrue(triggered.triggered)
        self.assertEqual(len(events), 1)
        self.assertEqual(ownership.owner, "browser_live_audio")

        # Immediate duplicate frame is rejected (browser holds mic + debounce)
        dup = engine.process_frame(rms_override=0.3, override_score=0.95, now_mono=14.6)
        self.assertFalse(dup.triggered)

    def test_power_watcher_clock_jump_and_lifecycle_commands(self) -> None:
        watcher = PowerAndHealthWatcher(
            on_suspend=lambda _msg: None,
            on_resume=lambda _msg: None,
            jump_threshold_seconds=12.0,
        )
        # Normal 2s loop tick -> no sleep jump
        self.assertFalse(watcher.check_clock_jump(2.01, 2.0))
        # Wall clock advanced 45s while monotonic timer advanced 2s -> OS resume!
        self.assertTrue(watcher.check_clock_jump(45.0, 2.0))

        async def run_commands() -> None:
            published = []

            async def pub(ev):
                published.append(ev)

            svc = CompanionLifecycleService(
                wake_config=WakeWordConfig(enabled=True, sensitivity=0.5),
                publish_async=pub,
                score_fn=lambda _s: 0.0,
            )
            svc.ownership.claim_companion_wake(force=True)
            st1 = await svc.handle_command("mute", {})
            self.assertTrue(st1["muted"])
            self.assertEqual(st1["micOwner"], "none")

            st2 = await svc.handle_command("unmute", {})
            self.assertFalse(st2["muted"])
            self.assertEqual(st2["micOwner"], "companion_wake_word")

            st3 = await svc.handle_command("speech_state", {"speaking": True, "cooldownMs": 800})
            self.assertTrue(st3["assistantSpeaking"])
            self.assertTrue(st3["suppressed"])

            st4 = await svc.handle_command("release_mic", {})
            self.assertEqual(st4["micOwner"], "browser_live_audio")

            st5 = await svc.handle_command("standby", {"handBackMic": True})
            self.assertEqual(st5["micOwner"], "companion_wake_word")
            svc.shutdown()
            self.assertGreaterEqual(len(published), 4)

        asyncio.run(run_commands())


if __name__ == "__main__":
    unittest.main(verbosity=2)
