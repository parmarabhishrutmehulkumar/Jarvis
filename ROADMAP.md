# PROJECT X — Implementation Roadmap & Verification Matrix

This document summarizes the completed architecture across Phases 1–10 and explicitly distinguishes runtime behaviors verified in the current Node.js/Python test environment from hardware/OS-dependent behaviors requiring local verification on Windows 11 (detailed in [`LOCAL_VERIFICATION.md`](./LOCAL_VERIFICATION.md)).

---

## Completed Phases (Phases 1–10)

1. **Phase 1 — Reactive Holographic Core**: Three.js particle orb (`src/visualizer/OrbEngine.ts`), state machine (`STANDBY`, `LISTENING`, `THINKING`, `EXECUTING`, `SPEAKING`, `ERROR`), and `#000000` monochrome glass UI.
2. **Phase 2 — Multi-Provider AI Gateway & Real-Time Audio**: `@google/genai` (`gemini-4-hydrogen`, `gemini-4-live`, `gemini-3.5-transcribe*`) and `groq-sdk` (`llama-3.3-70b-versatile`) with streaming SSE, retries, fallback, latency/token metrics, and barge-in interruption handling.
3. **Phase 3 — Context Engineering**: Structured working memory (`data/context-sessions.json`), follow-up/anaphora resolution, rolling turn compression, Indic + Latin token budgeting, and server-side cloud privacy filtering (`server/context/privacy.ts`).
4. **Phase 4 — Persistent Memory & Personal Intelligence**: Working, short-term, semantic, episodic, and procedural memory tiers backed by atomic JSON persistence (`data/project-x-store.json`), relevance scoring (`gemini-embedding-2` + trigram cosine), deduplication, conflict resolution, and `[private]` local-only enforcement.
5. **Phase 5 — Agentic Intelligence & Autonomous Task Execution**: Iterative `Observe -> Plan -> Validate -> Execute -> Verify -> Replan` loop (`server/agent/orchestrator.ts`), governed `CapabilityRegistry`, confirmation gates (`AWAITING_APPROVAL`), rollback, and prompt-injection isolation.
6. **Phase 6 — Secure Windows Companion (`windows-companion/`)**: Independently runnable Python 3.11+ FastAPI + WebSocket bridge restricted to loopback (`127.0.0.1`), HMAC session tokens, SQLite audit log, emergency stop, and path confinement.
7. **Phase 7 — Advanced Computer Control & Environmental Awareness**: Companion Protocol `1.1.0` with `36` `win_*` capabilities covering Windows UI Automation accessibility trees, Playwright DOM-first browser automation, on-demand screen capture + local Tesseract OCR, gated Gemini multimodal fallback, confined `.docx`/`.xlsx`/`.pdf` workflows, SQLite undo journal, and dev workspace presets.
8. **Phase 8 — Dynamic Skill Acquisition & Capability Expansion**:
   - Capability gap diagnostics (`server/skills/gapDetector.ts`) separating disconnected companions, permission blocks, missing dependencies, invalid arguments, and transient failures from true capability gaps.
   - Declarative workflow composition (`server/skills/generator.ts`, `manager.ts`) + procedural memory sync.
   - Static analyzer, permission ceiling validation, and SHA-256 approval hash binding (`server/skills/validator.ts`).
   - Isolated dry-run workflow test runner and fail-closed OS sandbox boundary (`server/skills/sandbox.ts`).
   - Agent objective pause/approval/resume loop, `/api/skills/*` & `/api/skills/events` SSE stream, and full UI governance controls (`SkillsView.tsx`, `TasksView.tsx`).
9. **Phase 9 — Self-Healing Intelligence & Autonomous Recovery**:
   - Evidence-based root-cause diagnosis & alternative tool fallback (`server/recovery/classifier.ts`).
   - Jittered exponential backoff (`Retry-After` aware), provider failover, and policy-aware `CLOSED -> OPEN -> HALF_OPEN -> CLOSED` circuit breakers (`server/recovery/health.ts`) across `gemini`, `groq`, and `windows_companion`.
   - Durable execution checkpoints, `PARTIALLY_COMPLETED` reporting, idempotency protection preventing duplicate mutating side effects, and safe checkpoint resumption (`server/agent/orchestrator.ts`, `server/agent/registry.ts`, `server/storage.ts`).
   - Controlled declarative workflow repair (`server/recovery/skillRepair.ts`) with patch versioning, SHA-256 invalidation, and mandatory renewed user approval.
   - Hardened cryptographic OS sandbox attestation (`server/skills/sandbox.ts`): `PROJECT_X_VERIFIED_OS_SANDBOX=true` alone fails closed; requires loopback SSRF validation and live HMAC-SHA256 attestation.
   - Real-time recovery SSE stream (`/api/recovery/events`), circuit controls, and diagnostics across `TasksView.tsx`, `SkillsView.tsx`, and `SettingsView.tsx`.
10. **Phase 10 — Always-Available Assistant & Windows Lifecycle Management**:
    - Centralized `LifecycleCoordinator` (`server/lifecycle/manager.ts`) enforcing exclusive microphone ownership (`companion_wake_word` vs `browser_live_audio` vs `releasing`), post-speech echo cooldown suppression, configurable inactivity auto-standby, multilingual natural sleep detection (*"Jarvis, go to sleep"*, *"so jao jarvis"*, *"jarvis sui ja"*), and clean `ProcessLockGuard` shutdown.
    - Local `openWakeWord` `"Hey Jarvis"` detection (`windows-companion/app/lifecycle.py`) with RMS silence pre-gate and zero standby cloud audio streaming, paired with `PowerAndHealthWatcher` sleep/resume and microphone loss/restore recovery.
    - Non-elevated Windows system tray (`windows-companion/app/tray.py`), model setup (`scripts/setup_wakeword_model.py`), coordinated single-instance launcher (`start-all.ps1`), and `LeastPrivilege` Task Scheduler logon scripts (`register-startup.ps1`, `unregister-startup.ps1`).
    - Browser live-voice auto-activation with synthesized chimes (`liveAudioSession.ts`), continuous multi-turn follow-up listening (`AssistantContext.tsx`), and monochrome lifecycle controls/diagnostics (`TopBar.tsx`, `SettingsView.tsx`).

---

## Reference Architecture Credit

Capability registry governance, confirmation-gated capability composition, and fail-closed boundary patterns were evaluated against open-source patterns from ProjectJarvisTech's [ULTRON](https://github.com/ProjectJarvisTech/ULTRON-main) (MIT License) during Phase 8 design. All runtime modules in this repository are implemented specifically for PROJECT X's TypeScript + Python Companion security model without bundling third-party unverified code.

---

## Verification Matrix (Hosted Container vs. Local Windows 11)

| Capability Area | Hosted Container Verification | Local Windows 11 Action / Verification Pending |
|---|---|---|
| Conversational Voice (`gemini-4-live`), Text Streaming, Context & Memory | Verified via build, automated tests, and server runtime | End-to-end microphone voice testing with browser audio permissions |
| Agentic Orchestration, Approvals, Rollback & Prompt-Injection Defense | Verified via Node automated tests (`npm test`) | Real-world multi-turn desktop workflows |
| Dynamic Skill Composition, SHA-256 Approval Integrity, Revocation & Rollback | Verified via `tests/phase8SkillAcquisition.test.ts` and live HTTP/SSE checks | Provisioning an attested external Windows AppContainer / JobObject runner if executing untrusted `executable_code` skills |
| Self-Healing Classification, Circuit Breakers, Idempotency, Checkpoints, Skill Repair & Fail-Closed Sandbox Attestation | Verified via `tests/phase9SelfHealing.test.ts` (including ephemeral HMAC loopback sandbox test) and live `/api/recovery/*` checks | Triggering live companion disconnect/reconnect circuit recovery and local Windows AppContainer sandbox attestation (`LOCAL_VERIFICATION.md`) |
| Always-Available Lifecycle, Mic Ownership, Sleep/Inactivity, Self-Trigger Cooldown & Lock Guards | Verified via `tests/phase10Lifecycle.test.ts`, `windows-companion/tests/test_lifecycle.py`, and `/api/lifecycle/*` SSE checks | Running `.\setup.ps1`, `.\start-all.ps1 -Minimized`, `.\register-startup.ps1`, physical `"Hey Jarvis"` wake-word detection, `pystray` tray controls, and hardware sleep/mic recovery (`LOCAL_VERIFICATION.md`) |
| Windows Companion Security Kernel, Confinement, Undo Journal & Policy Validation | Core Python unit tests verified via `python3 -m unittest` | Exporting repository and running `.\setup.ps1` + `.\start.ps1` on physical Windows 11 to test live UIA clicks, Playwright Chromium, Tesseract OCR, and physical `Desktop/Documents/Downloads` operations |

