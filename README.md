# PROJECT X

Futuristic JARVIS-inspired personal AI assistant built with **React 19**, **TypeScript**, **Three.js**, **Node.js / Express / WebSockets**, and an independently runnable **Python 3.11+ Secure Windows Companion**.

---

## Core Capabilities

- **Multilingual Conversational Voice & Text**: Native comprehension, generation, and automatic switching across **English, Hindi, Gujarati, Hinglish, and Gujlish** via Gemini Live (`gemini-4-live`), live/batch transcription (`gemini-3.5-transcribe-live`, `gemini-3.5-transcribe`), and streaming Gemini / Groq APIs.
- **Context Engineering & Persistent Memory**: Working, short-term, semantic, episodic, and procedural memory with durable local storage (`data/project-x-store.json`), relevance ranking, deduplication, conflict resolution, and cloud privacy filtering (`[private]` entries withheld from cloud models).
- **Agentic Orchestration & Dynamic Capability Registry**: Multi-step objective planning, schema validation, confirmation gates, bounded retries/replanning, cancellation, and rollback across workspace tools, math evaluator, document export, isolated file processing, and web research.
- **Dynamic Skill & Workflow Acquisition (Phase 8)**: Capability gap diagnostics (`companion_disconnected` vs `missing_capability`), declarative workflow composition across existing tools with procedural memory storage, static security checks, isolated dry-run workflow tests, SHA-256 approval-bound activation/revocation/rollback, fail-closed attested OS-sandbox gating for executable code, and SSE lifecycle streaming (`/api/skills/events`).
- **Self-Healing Intelligence & Autonomous Recovery (Phase 9)**: Evidence-based root-cause diagnosis, bounded retries with exponential backoff and provider failover, per-service circuit breakers (`gemini`, `groq`, `windows_companion`), idempotency protection preventing duplicate side effects, persistent execution checkpoints with `PARTIALLY_COMPLETED` reporting and safe resumption, controlled workflow repair requiring renewed user approval, procedural recovery memory, and real-time recovery diagnostics (`/api/recovery/health`, `/api/recovery/events`). See [`LOCAL_VERIFICATION.md`](./LOCAL_VERIFICATION.md) for Windows 11 companion and optional attested OS sandbox setup.
- **Always-Available Assistant & Windows Lifecycle (Phase 10)**: Local background `"Hey Jarvis"` wake-word detection (`openWakeWord`, zero standby cloud audio streaming), exclusive microphone ownership handoff, self-trigger speech/echo suppression, activation chimes, multi-turn follow-up listening, configurable inactivity auto-standby, natural multilingual sleep commands (*"Jarvis, go to sleep"*), `pystray` system tray controls, single-instance enforcement, Windows Task Scheduler logon startup (`register-startup.ps1`), and sleep/resume + mic/network recovery.
- **Secure Windows Companion (`windows-companion/`, Protocol `1.1.0`)**: Authenticated loopback FastAPI + WebSocket local runtime providing **36 verified Windows 11 capabilities**:
  - **Environmental Awareness**: Active window & open window detection, Windows UI Automation accessibility trees, detected dev workspaces, and opt-in on-demand screen capture + local Tesseract OCR / gated Gemini multimodal screen analysis.
  - **Controlled GUI & Browser Automation**: Semantic UIA click/type/scroll/window controls (password & OTP fields strictly blocked) plus Playwright DOM-first web navigation, search, page reading, tabs, downloads, CAPTCHA halts, and submission approval gates.
  - **Confined Documents & Dev Workspaces**: Search, SHA-256 metadata, `.docx`/`.xlsx`/`.pdf`/text reading with secret redaction, overwrite-protected writes, rename/copy/move with SQLite undo journal, workspace structure/log inspection, and allowlisted dev presets.

---

## Running Locally on Windows 11 (Exported from Google AI Studio)

Hosted cloud previews (e.g., Cloud Run / Google AI Studio container) cannot connect to your personal Windows laptop's loopback (`127.0.0.1:8765`). To enable live Windows control:

### 1. Export & Install the Main App
1. Export/download this repository from Google AI Studio as a ZIP and extract it on your Windows 11 PC.
2. Copy `.env.example` to `.env` and fill in your `GEMINI_API_KEY` (and optional `GROQ_API_KEY`).
3. Install Node.js dependencies (`Node 20+`):
   ```powershell
   npm install
   ```

### 2. Set Up & Start the Secure Windows Companion
1. Open PowerShell in `windows-companion/`:
   ```powershell
   cd windows-companion
   .\setup.ps1
   ```
2. `setup.ps1` creates `.venv`, installs pinned dependencies (`FastAPI`, `Uvicorn`, `Pydantic`, `psutil`, `Pillow`, `mss`, `pytesseract`, `playwright`, `openpyxl`, `python-docx`, `pypdf`, `pywin32`, `uiautomation`, `openwakeword`, `sounddevice`, `pystray`, `pytest`), downloads the `"Hey Jarvis"` wake-word model (`scripts/setup_wakeword_model.py`), installs Playwright Chromium (`playwright install chromium`), and generates a random `COMPANION_SHARED_SECRET` inside `windows-companion/.env`.
3. Optional for `win_local_ocr`: install **Tesseract OCR** on Windows (`winget install UB-Mannheim.TesseractOCR`) so `pytesseract` can extract screen text offline.
4. Copy that exact secret into your root `.env` as:
   ```env
   WINDOWS_COMPANION_URL="http://127.0.0.1:8765"
   WINDOWS_COMPANION_SECRET="<paste-secret-here>"
   ```
5. Launch both PROJECT X and the companion together in single-instance mode (runs under your normal Windows user account — no Administrator/UAC needed):
   ```powershell
   .\start-all.ps1 -Minimized
   ```
   *(Or run `.\start.ps1` for the companion alone and `npm run dev` in a second terminal.)*
6. Optional: Register automatic background startup after Windows user login (`LeastPrivilege`, no UAC required):
   ```powershell
   .\register-startup.ps1
   ```
   *(Remove anytime with `.\unregister-startup.ps1`.)*

### 3. Verify Live Status
Open `http://127.0.0.1:3000` (or click **Open Settings** in the system tray). The top bar will show **PC · ONLINE** and **WAKE · READY**, and **Settings → Always-Available Assistant & Windows Lifecycle** exposes wake-word sensitivity, inactivity timeouts, echo cooldown, mute/pause controls, and lifecycle diagnostics.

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

