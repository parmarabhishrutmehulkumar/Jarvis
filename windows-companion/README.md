# PROJECT X — Secure Windows Companion (Local Agent Runtime)

Independently runnable Python 3.11+ local runtime for Windows 11 that gives **PROJECT X** verified desktop automation under a deterministic security and permission kernel.

## Security Boundaries
- **Loopback-only binding**: Refuses non-loopback hosts (`127.0.0.1`, `localhost`, `::1` only).
- **Authenticated bridge**: Node backend exchanges `COMPANION_SHARED_SECRET` via `POST /v1/auth/session` (timing-safe check) for a short-lived HMAC Bearer session token; strict `Origin` checks and sliding-window rate limiting protect every route and WebSocket (`/v1/ws`).
- **Least privilege**: Runs as your ordinary Windows user (no UAC elevation).
- **No raw shell execution**: Never exposes `cmd.exe`, `powershell.exe`, `eval`, `exec`, or arbitrary script execution.
- **Filesystem confinement**: Restricts folder/file actions to `Desktop`, `Documents`, `Downloads` (plus optional `COMPANION_ALLOWED_FOLDERS`), blocking `..` traversal, UNC paths, Windows reserved device names (`CON`, `NUL`, `COM1`, ...), symlinks, NTFS junctions/reparse points, and direct execution of `.exe`/`.bat`/`.ps1`/`.vbs` files.
- **SQLite audit & emergency stop**: Every call and verification outcome is logged in `data/companion.db` via parameterized queries. Emergency stop immediately cancels running tasks and blocks new execution until explicitly reset.

## Setup on Windows 11

```powershell
cd windows-companion
.\setup.ps1
```

1. Copy the generated `WINDOWS_COMPANION_SECRET` into the root PROJECT X `.env` file (`WINDOWS_COMPANION_URL=http://127.0.0.1:8765`, `WINDOWS_COMPANION_SECRET=<secret>`).
2. Start the companion:

```powershell
.\start.ps1
```

3. Start the PROJECT X Node backend + web UI in another terminal (`npm run dev`).

## Running Companion Tests

```powershell
cd windows-companion
.\.venv\Scripts\python.exe -m pytest -v
```
