# PROJECT X

Futuristic JARVIS-inspired personal AI assistant built with **React 19**, **TypeScript**, **Three.js**, **Node.js / Express / WebSockets**, and an independently runnable **Python 3.11+ Secure Windows Companion**.

---

## Core Capabilities

- **Multilingual Conversational Voice & Text**: Native comprehension, generation, and automatic switching across **English, Hindi, Gujarati, Hinglish, and Gujlish** via Gemini Live (`gemini-4-live`), live/batch transcription (`gemini-3.5-transcribe-live`, `gemini-3.5-transcribe`), and streaming Gemini / Groq APIs.
- **Context Engineering & Persistent Memory**: Working, short-term, semantic, episodic, and procedural memory with durable local storage (`data/project-x-store.json`), relevance ranking, deduplication, conflict resolution, and cloud privacy filtering (`[private]` entries withheld from cloud models).
- **Agentic Orchestration & Dynamic Capability Registry**: Multi-step objective planning, schema validation, confirmation gates, bounded retries/replanning, cancellation, and rollback across workspace tools, math evaluator, document export, isolated file processing, and web research.
- **Secure Windows Companion (`windows-companion/`)**: Authenticated loopback FastAPI + WebSocket local runtime providing 11 verified Windows 11 capabilities (app discovery/launching, running process checks, approved HTTPS website opening, confined Desktop/Documents/Downloads folder actions, active/open window inspection, and CPU/RAM/battery/disk telemetry).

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
2. `setup.ps1` creates `.venv`, installs pinned dependencies (`FastAPI`, `Uvicorn`, `Pydantic`, `psutil`, `pywin32`, `uiautomation`, `pytest`), and generates a random `COMPANION_SHARED_SECRET` inside `windows-companion/.env`.
3. Copy that exact secret into your root `.env` as:
   ```env
   WINDOWS_COMPANION_URL="http://127.0.0.1:8765"
   WINDOWS_COMPANION_SECRET="<paste-secret-here>"
   ```
4. Launch the companion (runs under your normal Windows user account — no Administrator/UAC needed):
   ```powershell
   .\start.ps1
   ```

### 3. Start PROJECT X
In another terminal at the repository root:
```powershell
npm run dev
```
Open `http://127.0.0.1:3000`. The top bar will show **PC · ONLINE**, and the **Skills** view will list all 11 live Windows capabilities with per-tool enable and confirmation toggles.

---

## Security Safeguards
- **Loopback & Session Auth**: Companion refuses non-loopback hosts, verifies `COMPANION_SHARED_SECRET` with constant-time comparison, mints short-lived HMAC session tokens, enforces strict `Origin` headers, and applies sliding-window rate limiting. Secrets stay strictly server-side and are never sent to the browser.
- **No Raw Shell Execution & Folder Confinement**: Exposes zero `cmd.exe`, `powershell.exe`, `eval`, or `exec` endpoints. File/folder operations are restricted to `Desktop`, `Documents`, `Downloads` (plus optional `COMPANION_ALLOWED_FOLDERS`), blocking `..` traversal, UNC paths, reserved device names, symlinks, NTFS junctions/reparse points, and executable/script launches.
- **SQLite Audit, Confirmation Gates & Emergency Stop**: Every companion call, argument payload, verification flag, and error is recorded in SQLite via parameterized queries, with per-tool confirmation toggles and an instant **Emergency Stop** in the UI.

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
