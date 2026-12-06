# PROJECT X — Local Windows 11 & External OS Sandbox Verification Guide

This guide explains how to verify capabilities locally on **Windows 11** that cannot run inside the hosted Linux Cloud Run preview container (physical Windows UI Automation, Chromium desktop automation, local OCR, confined Windows file actions, and an independently attested OS-level sandbox for `executable_code` skills).

---

## 1. Environment Boundary: Hosted Linux vs. Local Windows 11

| Verification Scope | Verified in Hosted Container | Requires Local Windows 11 PC |
|---|---|---|
| Node.js backend, Context, Memory, Agentic Orchestrator, Dynamic Skills, Phase 9 Self-Healing & Recovery | Yes (`npm test`, `npm run lint`, `npm run build`) | Optional re-verification after export |
| Live Recovery SSE (`/api/recovery/events`), Health & Circuit Breakers (`/api/recovery/health`), Checkpoints, Idempotency & Skill Repair | Yes | Re-test alongside live companion disconnect/reconnect |
| Sandbox Security Audit (`PROJECT_X_VERIFIED_OS_SANDBOX=true` alone ignored; SSRF + HMAC-SHA256 attestation) | Yes (verified via `tests/phase9SelfHealing.test.ts` with ephemeral loopback runner) | Provisioning real Windows AppContainer / JobObject runner if executing untrusted code |
| Python Companion Security Kernel, Confinement, Undo Journal & Policy Validation | Core `unittest` suite verified via Python | Running live FastAPI + Playwright + UIA + OCR against desktop windows |
| Phase 10 Wake-Word, Mic Ownership, Sleep/Inactivity & Power/Device Recovery | State machine, self-trigger cooldown, sleep phrase detection & API/SSE verified (`tests/phase10Lifecycle.test.ts` + `windows-companion/tests/test_lifecycle.py`) | Real Windows 11 Task Scheduler logon, physical `sounddevice` + `openWakeWord` `"Hey Jarvis"` audio detection, `pystray` tray menu & hardware sleep/mic tests |

---

## 2. Setting Up & Verifying the Windows Companion on Windows 11

1. Export the repository ZIP from Google AI Studio and extract it to a local Windows 11 directory.
2. Copy `.env.example` to `.env` in the repository root and set `GEMINI_API_KEY` (and optional `GROQ_API_KEY`).
3. Install Node.js dependencies (`Node 20+`):
   ```powershell
   npm install
   ```
4. Set up the Python 3.11+ companion inside `windows-companion/`:
   ```powershell
   cd windows-companion
   .\setup.ps1
   ```
5. Copy the generated `COMPANION_SHARED_SECRET` from `windows-companion\.env` into the root `.env` as `WINDOWS_COMPANION_SECRET`. Ensure `WINDOWS_COMPANION_URL="http://127.0.0.1:8765"`.
6. Start the companion (standard user account — no Administrator/UAC prompt needed):
   ```powershell
   .\start.ps1
   ```
7. Run the full Windows Companion Python test suite:
   ```powershell
   .\.venv\Scripts\python.exe -m pytest -v
   ```
8. In a second terminal at the repository root, start PROJECT X:
   ```powershell
   npm run dev
   ```
9. Open `http://127.0.0.1:3000`:
   - Confirm the top bar transitions to **PC · ONLINE**.
   - Open **Skills → Companion & Privacy Policy** to test `Observe Environment` (active window + UIA tree), `Capture Screen` / `Local OCR` (opt-in disabled by default), `Dev Workspace Presets`, and Playwright browser control.
   - Stop `start.ps1` mid-run or trigger 3 consecutive companion failures to observe `windows_companion` circuit breaker state transitions (`CLOSED → OPEN → HALF_OPEN → CLOSED`) in **Settings → Self-Healing Circuit Breakers & Service Health**, then restart `start.ps1` and verify automatic recovery or manual **Resume Checkpoint** in **Tasks**.

---

## 3. Phase 10: Always-Available Wake-Word, System Tray & Windows Auto-Startup Verification

1. **Prepare Wake-Word Model (`Hey Jarvis`)**:
   ```powershell
   cd windows-companion
   .\.venv\Scripts\python.exe .\scripts\setup_wakeword_model.py
   ```
   Confirm `.venv` has `openwakeword`, `onnxruntime`, `sounddevice`, `pystray`, and `Pillow` installed (installed automatically by `.\setup.ps1`).
2. **Verify Coordinated Single-Instance Startup**:
   ```powershell
   .\start-all.ps1 -Minimized
   ```
   - Confirm PROJECT X (port `3000`) and Windows Companion (`127.0.0.1:8765`) start without spawning duplicate instances if `.\start-all.ps1` or `.\start.ps1` is run a second time (`SingleInstanceLock` + `ProcessLockGuard`).
3. **Verify System Tray Menu (`pystray`)**:
   - Locate the monochrome PROJECT X orb icon in the Windows notification tray.
   - Verify controls: **Activate ("Hey Jarvis")**, **Return to Standby**, **Mute / Unmute Microphone**, **Pause / Resume Wake-Word**, **Open Settings** (opens `http://127.0.0.1:3000/#settings`), **Restart Companion**, and **Exit**.
4. **Verify Hands-Free Wake Word, Echo Suppression & Follow-Up Flow**:
   - With Chrome/Edge open at `http://127.0.0.1:3000` in `STANDBY`, say **"Hey Jarvis"**. Confirm the activation chime plays, microphone ownership hands off cleanly from `companion_wake_word` to `browser_live_audio`, and the orb transitions to `LISTENING`.
   - Ask a follow-up question without repeating *"Hey Jarvis"*; verify continuous multi-turn conversation works seamlessly.
   - Test **self-trigger suppression**: while PROJECT X is speaking (`SPEAKING`), say *"Hey Jarvis"* or play back assistant voice; confirm it does not falsely re-trigger during speech or within the post-speech cooldown window (`Settings → Always-Available Assistant`).
   - Say **"Jarvis, go to sleep"** (or *"so jao jarvis"* / wait for the configured inactivity timeout); confirm the live mic cleanly closes back to `STANDBY` and hands ownership back to `companion_wake_word`.
5. **Verify Sleep/Resume & Microphone Recovery**:
   - Put Windows 11 to Sleep for >15 seconds and wake it back up; verify `PowerAndHealthWatcher` detects resume and restores standby wake listening cleanly.
   - Unplug and replug your USB/Bluetooth microphone; verify graceful standby on loss and automatic re-arming when restored.
6. **Verify Windows Auto-Startup Registration (Standard User — No Admin UAC)**:
   ```powershell
   .\register-startup.ps1
   ```
   Sign out and sign back into Windows 11 (or test `Start-ScheduledTask -TaskName "ProjectX_AlwaysAvailable"`), confirm PROJECT X launches cleanly in the tray, then unregister anytime with:
   ```powershell
   .\unregister-startup.ps1
   ```

---

## 4. Verifying an Independently Attested OS Sandbox (Optional)

By design, **declarative workflows (`wf_*`)** run safely inside governed `CapabilityRegistry` steps and do **not** require an external sandbox.

If you choose to allow **generated `executable_code` skills (`skill_*`)**, setting `PROJECT_X_VERIFIED_OS_SANDBOX=true` alone is **strictly ignored** and keeps executable skills `DISABLED`. To authorize executable code skills on a workstation:

1. Run an external loopback isolation runner (e.g., Windows AppContainer + JobObject broker on Windows 11, or `nsjail` / `seccomp` / Firecracker microVM on Linux) bound strictly to `127.0.0.1` (`localhost` / `::1`).
2. Configure matching environment variables in `.env`:
   ```env
   PROJECT_X_SANDBOX_ENDPOINT="http://127.0.0.1:9001"
   PROJECT_X_SANDBOX_ATTESTATION_SECRET="<at-least-16-random-chars>"
   ```
3. Your loopback sandbox runner must implement:
   - `POST /v1/sandbox/attest` accepting `{ "nonce": "<hex>" }` and returning:
     - `ok: true`
     - `nonce` matching the request challenge
     - `isolationMechanism`: one of `windows_appcontainer_jobobject`, `linux_seccomp_nsjail`, or `firecracker_microvm`
     - `noNetworkAccess: true`, `noHostFilesystemWrite: true`, `noEnvInheritance: true`
     - `runnerVersion`: string (e.g. `"1.0.0"`)
     - `signature`: lowercase hex HMAC-SHA256 of `${nonce}|${isolationMechanism}|${noNetworkAccess}|${noHostFilesystemWrite}|${noEnvInheritance}|${runnerVersion}` keyed by `PROJECT_X_SANDBOX_ATTESTATION_SECRET`.
   - `POST /v1/sandbox/execute` verifying `X-Sandbox-Attestation-Secret` and returning `{ ok, data, summary }` after executing inside the OS-isolated environment.
4. Click **Verify Attestation** inside **Skills → Dynamic Skills & Workflows** (or call `POST /api/skills/sandbox/verify`) to validate the challenge response before testing or approving any `executable_code` skill.

---

## 5. Local Pre-Release Checklist

Run the full check suite locally before deploying:
```powershell
npm run lint
npm run build
npm test
python -m unittest discover -s windows-companion/tests -v
```
