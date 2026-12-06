# PROJECT X — Secure Windows Companion (Local Agent Runtime)

Independently runnable Python 3.11+ local runtime (**Protocol `1.1.0`**, **36 capabilities**) for Windows 11 that gives **PROJECT X** verified desktop awareness, structured UI/browser automation, confined document workflows, and workspace diagnostics under a deterministic security and permission kernel.

## Security & Privacy Boundaries
- **Loopback-only binding**: Refuses non-loopback hosts (`127.0.0.1`, `localhost`, `::1` only).
- **Authenticated bridge**: Node backend exchanges `COMPANION_SHARED_SECRET` via `POST /v1/auth/session` (timing-safe check) for a short-lived HMAC Bearer session token; strict `Origin` checks and sliding-window rate limiting protect every route and WebSocket (`/v1/ws`).
- **Least privilege & Privacy Policy**: Runs as your ordinary Windows user (no UAC elevation). `allowScreenCapture` and `allowCloudVisualDisclosure` default to `false` (no continuous screenshot streaming); sensitive apps (`1Password`, `Bitwarden`, `KeePass`, `cmd`, `powershell`, `regedit`) and password/OTP/credential fields are strictly blocked.
- **No raw shell execution**: Never exposes `cmd.exe`, `powershell.exe`, `eval`, `exec`, or arbitrary script execution. Dev presets (`win_run_dev_preset`) allow only fixed read/check commands (`list_scripts`, `git_status`, `npm_test`, `npm_build`, `tsc_check`, `pytest_check`).
- **Filesystem confinement & Undo journal**: Restricts folder/file actions to `Desktop`, `Documents`, `Downloads` (plus optional `COMPANION_ALLOWED_FOLDERS`), blocking `..` traversal, UNC paths, Windows reserved device names (`CON`, `NUL`, `COM1`, ...), symlinks, NTFS junctions/reparse points, `.env` reads, and direct execution/creation of `.exe`/`.bat`/`.ps1`/`.vbs` files. Reversibly logs writes/renames/copies/moves in SQLite `undo_journal`.
- **SQLite audit & emergency stop**: Every call and verification outcome is logged in `data/companion.db` via parameterized queries. Emergency stop immediately cancels running tasks and blocks new execution until explicitly reset.
- **Local wake-word privacy & single-instance lock**: Background `"Hey Jarvis"` listening (`openWakeWord` + RMS silence pre-gate) runs 100% locally in RAM with zero standby cloud audio streaming, pauses automatically during active browser live audio (`AudioOwnershipManager`) and assistant speech cooldowns, and uses `CreateMutexW` + PID lockfiles (`SingleInstanceLock`) to block duplicate instances.

## Setup on Windows 11

```powershell
cd windows-companion
.\setup.ps1
```

1. `setup.ps1` creates a Python 3.11 environment, installs the hashed `requirements-win311.lock`, verifies the local ONNX models, and configures the shared secret in both private `.env` files.
2. Optional for `win_local_ocr`: install **Tesseract OCR** (`winget install UB-Mannheim.TesseractOCR`).
3. Use `.\setup.ps1 -ProviderKeys` for masked Gemini and Groq key entry. Playwright uses an isolated Microsoft Edge session when bundled Chromium is absent. Use `.\setup.ps1 -InstallBundledChromium` to install the bundled browser.
4. Start both services and the native tray after building the dashboard with `npm.cmd run build`:

```powershell
.\start-all.ps1 -Minimized
```

Or start the companion alone (`.\start.ps1 [-Minimized] [-NoTray] [-NoWakeWord]`) and run `npm run dev` from the repo root.

5. Optional: Register automatic startup after Windows login (`LeastPrivilege` Task Scheduler entry — no UAC prompt):

```powershell
.\register-startup.ps1
# Remove anytime:
.\unregister-startup.ps1
```

## Running Companion Tests

```powershell
cd windows-companion
.\.venv\Scripts\python.exe -m pytest -v
```

Or run the dependency-free security, filesystem, workspace, and lifecycle unit tests with stdlib `unittest`:

```bash
python3 -m unittest discover -s tests -v
```

