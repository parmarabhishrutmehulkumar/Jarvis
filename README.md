# OPHION

See [F1 filesystem intelligence](./FILESYSTEM_INTELLIGENCE.md) for local catalog controls, query behavior, permissions, and Windows fixture verification.

## Command Center

Open **Commands** in the desktop dashboard. Try `set volume to 40%`, `set brightness to 50%`, `calculate 18 * 7`, `remind me in 20 minutes to stretch`, or `run focus mode`. Recognized typed commands run locally with tool use enabled. Routines use the existing approval and task views. Custom routines support volume, brightness, mute, unmute, and launching an app by exact name.

Reminders and timers use the existing local profile. Overdue items stay in Commands until dismissed. Desktop alerts use Windows notifications when enabled. The notification shows a count and leaves reminder text in the dashboard.

The optional daily USD limit applies to new streamed text requests after recorded estimates reach the cap. Set per-million-token input and output rates in the local environment with `OPHION_PRICING_JSON='{"model-id":{"input":1,"output":4}}'`, replacing the example values with the rates for your configured model. Missing rates count as unpriced. Voice, compatibility endpoints, unsuccessful or unreported usage, and work already in flight fall outside the limit. The system check is local.

The Command Center API is loopback-only and write requests require the local browser origin. For existing non-loopback deployments, set `PROJECT_X_ALLOWED_HOSTS` to the comma-separated exact Host values, including ports where applicable. Local desktop use requires no additional setup.

Futuristic personal AI assistant built with **React 19**, **TypeScript**, **Three.js**, **Node.js / Express / WebSockets**, and an independently runnable **Python 3.11+ Secure Windows Companion**.

---

## Core Capabilities

- **Multilingual Conversational Voice & Text**: Native comprehension, generation, and automatic switching across **English, Hindi, Gujarati, Hinglish, and Gujlish** via Gemini Live (`gemini-4-live`), live/batch transcription (`gemini-3.5-transcribe-live`, `gemini-3.5-transcribe`), and streaming Gemini / Groq APIs.
- **Context Engineering & Persistent Memory**: Working, short-term, semantic, episodic, and procedural memory with durable local storage (`data/project-x-store.json`), relevance ranking, deduplication, conflict resolution, and cloud privacy filtering (`[private]` entries withheld from cloud models).
- **Agentic Orchestration & Dynamic Capability Registry**: Multi-step objective planning, schema validation, confirmation gates, bounded retries/replanning, cancellation, and rollback across workspace tools, math evaluator, document export, isolated file processing, and web research.
- **Dynamic Skill & Workflow Acquisition (Phase 8)**: Capability gap diagnostics (`companion_disconnected` vs `missing_capability`), declarative workflow composition across existing tools with procedural memory storage, static security checks, isolated dry-run workflow tests, SHA-256 approval-bound activation/revocation/rollback, fail-closed attested OS-sandbox gating for executable code, and SSE lifecycle streaming (`/api/skills/events`).
- **Self-Healing Intelligence & Autonomous Recovery (Phase 9)**: Evidence-based root-cause diagnosis, bounded retries with exponential backoff and provider failover, per-service circuit breakers (`gemini`, `groq`, `windows_companion`), idempotency protection preventing duplicate side effects, persistent execution checkpoints with `PARTIALLY_COMPLETED` reporting and safe resumption, controlled workflow repair requiring renewed user approval, procedural recovery memory, and real-time recovery diagnostics (`/api/recovery/health`, `/api/recovery/events`). See [`LOCAL_VERIFICATION.md`](./LOCAL_VERIFICATION.md) for Windows 11 companion and optional attested OS sandbox setup.
- **Always-Available Assistant & Windows Lifecycle (Phase 10)**: Local background `"Hey Jarvis"` wake-word detection (`openWakeWord`, zero standby cloud audio streaming), exclusive microphone ownership handoff, self-trigger speech/echo suppression, activation chimes, multi-turn follow-up listening, configurable inactivity auto-standby, natural multilingual sleep commands (*"Jarvis, go to sleep"*), `pystray` system tray controls, single-instance enforcement, Windows Task Scheduler logon startup (`register-startup.ps1`), and sleep/resume + mic/network recovery.
- **Secure Windows Companion (`windows-companion/`, Protocol `1.1.0`)**: Authenticated loopback FastAPI + WebSocket local runtime providing **46 Windows 11 capabilities**:
  - **Environmental Awareness**: Active window & open window detection, Windows UI Automation accessibility trees, detected dev workspaces, and opt-in on-demand screen capture + local Tesseract OCR / gated Gemini multimodal screen analysis.
  - **Controlled GUI & Browser Automation**: Semantic UIA click/type/scroll/window controls (password & OTP fields strictly blocked) plus Playwright DOM-first web navigation, search, page reading, tabs, downloads, CAPTCHA halts, and submission approval gates.
  - **Confined Documents & Dev Workspaces**: Search, SHA-256 metadata, `.docx`/`.xlsx`/`.pdf`/text reading with secret redaction, overwrite-protected writes, rename/copy/move with SQLite undo journal, workspace structure/log inspection, and allowlisted dev presets.

---

## Native Windows 11 assistant

Install Node.js 22.12+ and the 64-bit Python 3.11 launcher. From the repository root, run:

```powershell
npm.cmd ci
npm.cmd run build
.\windows-companion\setup.ps1 -ProviderKeys
.\windows-companion\start-all.ps1
```

Setup creates an isolated `.venv`, installs locked dependencies and wake-word assets, generates a shared companion secret, and prompts for provider keys without echoing them. Gemini is required for live voice. Groq is optional for text routing and fallback. The native tray starts with the orb hidden. Say **Hey Jarvis** or select **Activate OPHION** in the tray. Drag the orb to reposition it. Say **Go to sleep** or select **Return to standby** to hide it.

The native app keeps conversation and settings data under `%APPDATA%\OPHION\data`. It copies existing repository data on first launch.

Drag the orb’s lower-right corner to resize it from 150 to 500 pixels. It starts at 320 pixels and saves its size and position. Approval requests appear in a separate desktop dialog beside the orb. Review the action and its parameters before choosing **Approve** or **Reject**. Dismissing the dialog or waiting two minutes denies the request.

**Open dashboard** in the tray opens settings, the task history, and detailed approval views. **Open logs** opens the local service logs. Use `.\windows-companion\register-startup.ps1` to opt in to Windows logon startup and `.\windows-companion\unregister-startup.ps1` to remove it. Windows needs an interactive signed-in session for its tray, window, and microphone. Playwright uses an isolated Microsoft Edge session when bundled Chromium is absent. Tesseract is optional for offline OCR.

## Standalone dashboard and companion development

Run `.\windows-companion\start.ps1` and `npm.cmd run dev` in separate terminals, then open `http://127.0.0.1:3000`. Keep the native tray closed when running the standalone services. The app and companion use loopback by default. A hosted preview runs on a separate computer and cannot reach the Windows companion on your PC.

The top bar reports the companion and wake-word status. **Settings → Always-Available Assistant & Windows Lifecycle** includes wake-word sensitivity, inactivity timeout, echo cooldown, mute and pause controls, and lifecycle diagnostics.

### Live audio diagnostics

Quit OPHION before setting `$env:OPHION_AUDIO_DIAGNOSTICS = '1'` and launching it again. The tray’s **Open logs** action opens `server.log` and `audio-renderer.log`. For the standalone dashboard, look for `[ophion-audio]` in the browser’s developer console and in the server output. The trace records timestamps, PCM frame sizes and rates, capture levels, playback queue depth, underruns, Gemini activity and interruption events, and microphone handoffs. It excludes audio payloads, transcripts, and credentials.

---

## Security & Privacy Safeguards
See [`SECURITY.md`](./SECURITY.md) for full details:
- **Loopback & Session Auth**: Refuses non-loopback hosts, verifies `COMPANION_SHARED_SECRET` with constant-time comparison, mints short-lived HMAC session tokens, enforces strict `Origin` headers, and applies sliding-window rate limiting. Secrets stay strictly server-side.
- **No Raw Shell Execution & Folder Confinement**: Exposes zero `cmd.exe`, `powershell.exe`, `eval`, or arbitrary shell endpoints. File/folder operations are restricted to `Desktop`, `Documents`, `Downloads` (plus optional `COMPANION_ALLOWED_FOLDERS`), blocking `..` traversal, UNC paths, reserved device names, symlinks, NTFS junctions, `.env` reads, and executable creation/launches.
- **Local Wake-Word Privacy, Visual Privacy & Undo Journal**: Standby `"Hey Jarvis"` wake-word audio is processed 100% locally in RAM with zero background cloud streaming, and voice activation never bypasses approval gates (`APPROVAL_REQUIRED`). Screen capture and cloud multimodal screen analysis are both **off by default**; password/OTP/card inputs and sensitive apps (`1Password`, `Bitwarden`, `KeePass`, `cmd`, `powershell`) are blocked; untrusted web/document content is isolated against prompt injection; file edits record reversible entries in SQLite (`undo_journal`); and an instant **Emergency Stop** halts execution anytime.

---

## Automated Tests

- **Node.js backend, Context, Memory, Agentic Orchestrator & Companion Bridge tests**:
  ```bash
  npm test
  ```
- **Python Companion Security Kernel & API tests**:
  ```powershell
  cd windows-companion
  .\.venv\Scripts\python.exe -m pytest -v
  ```
  Or using Python stdlib `unittest` (no extra packages needed for core security/filesystem/workspace tests):
  ```bash
  python3 -m unittest discover -s windows-companion/tests -v
  ```

