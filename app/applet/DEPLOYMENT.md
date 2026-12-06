# PROJECT X — Production Deployment & Local Windows 11 Setup Guide

This guide details how to export, configure, launch, and maintain **PROJECT X** as a production-grade local assistant on Windows 11.

---

## 1. System Requirements

- **Operating System**: Windows 11 (64-bit).
- **Node.js**: v20.0.0 or higher (`node -v`).
- **Python**: v3.11 or higher (`python --version`).
- **Optional Tools**:
  - **Tesseract OCR**: For offline local screen OCR (`winget install UB-Mannheim.TesseractOCR`).
  - **Microphone**: Standard USB or Bluetooth microphone for live voice conversations and standby wake-word detection (`"Hey Jarvis"`).

---

## 2. Environment Configuration (`.env`)

Copy `.env.example` to `.env` in the repository root and fill in your keys:

```env
# Required AI Provider API Keys (at least one required)
GEMINI_API_KEY="AIzaSy..."
GROQ_API_KEY="gsk_..."

# Secure Windows Companion Bridge Configuration
WINDOWS_COMPANION_URL="http://127.0.0.1:8765"
WINDOWS_COMPANION_SECRET="<random-secure-secret-at-least-32-chars>"
```

---

## 3. Unified Setup (Windows PowerShell)

Open PowerShell as a **standard user** (no Administrator UAC elevation required) in the repository root:

### Step 1: Install Node.js Dependencies
```powershell
npm install
```

### Step 2: Set Up the Windows Companion & Python Environment
```powershell
cd windows-companion
.\setup.ps1
```
*`setup.ps1` creates `.venv`, installs pinned dependencies (`FastAPI`, `Uvicorn`, `Pydantic`, `psutil`, `Pillow`, `mss`, `pytesseract`, `playwright`, `openpyxl`, `python-docx`, `pypdf`, `pywin32`, `uiautomation`, `openwakeword`, `sounddevice`, `pystray`, `pytest`), downloads the local `"Hey Jarvis"` ONNX model, and installs Playwright Chromium.*

Copy the generated `WINDOWS_COMPANION_SECRET` from `windows-companion/.env` into your root `.env` file.

---

## 4. Running PROJECT X

### Recommended Unified Coordinated Startup (`start-all.ps1`)
From the repository root (or `windows-companion/`), launch both the backend/frontend and the Windows Companion together in single-instance mode with system tray integration:
```powershell
.\windows-companion\start-all.ps1 -Minimized
```
- **What it does**: Enforces single-instance execution (`CreateMutexW` + `ProcessLockGuard`), checks port `3000` and `8765`, starts the Python companion (with wake-word detection and system tray icon), starts PROJECT X (Node.js Express + Vite SPA), and opens `http://127.0.0.1:3000`.

### Standalone Development Startup
- Terminal 1 (Companion):
  ```powershell
  cd windows-companion
  .\.venv\Scripts\Activate.ps1
  python -m app.main
  ```
- Terminal 2 (PROJECT X):
  ```powershell
  npm run dev
  ```

---

## 5. Windows Auto-Startup & System Tray Integration

### Automatic Startup on Windows Logon (Least Privilege)
To run PROJECT X automatically in the background when you sign into Windows 11:
```powershell
cd windows-companion
.\register-startup.ps1
```
*(Removes anytime via `.\unregister-startup.ps1`).*

### System Tray Controls (`pystray`)
The tray icon provides instant access to:
- **Activate ("Hey Jarvis")**
- **Return to Standby**
- **Mute / Unmute Microphone**
- **Pause / Resume Wake-Word**
- **Open Settings** (`/#settings`)
- **Restart Companion**
- **Exit**

---

## 6. Automated Testing

- **Node.js Test Suite**:
  ```powershell
  npm test
  ```
- **Python Companion Test Suite**:
  ```powershell
  cd windows-companion
  .\.venv\Scripts\python.exe -m pytest -v
  ```
