#Requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root

Write-Host "==> PROJECT X Secure Windows Companion Setup" -ForegroundColor Cyan

# Check Python 3.11+
$pythonCmd = Get-Command python -ErrorAction SilentlyContinue
if (-not $pythonCmd) {
    $pythonCmd = Get-Command py -ErrorAction SilentlyContinue
}
if (-not $pythonCmd) {
    Write-Error "Python 3.11+ is required on Windows. Install it from https://www.python.org/downloads/windows/ and re-run setup.ps1."
}

$venvDir = Join-Path $Root ".venv"
if (-not (Test-Path $venvDir)) {
    Write-Host "Creating Python virtual environment at $venvDir..."
    if ($pythonCmd.Name -eq "py.exe" -or $pythonCmd.Name -eq "py") {
        & py -3.11 -m venv $venvDir
        if ($LASTEXITCODE -ne 0) { & py -3 -m venv $venvDir }
    } else {
        & python -m venv $venvDir
    }
}

$venvPython = Join-Path $venvDir "Scripts\python.exe"
if (-not (Test-Path $venvPython)) {
    Write-Error "Virtual environment python not found at $venvPython"
}

Write-Host "Upgrading pip and installing dependencies..."
& $venvPython -m pip install --upgrade pip
& $venvPython -m pip install -r (Join-Path $Root "requirements.txt")

Write-Host "Installing Playwright Chromium browser for structured web automation..."
try {
    & $venvPython -m playwright install chromium
} catch {
    Write-Warning "Playwright Chromium installation skipped or offline. Re-run: .\.venv\Scripts\python.exe -m playwright install chromium"
}

$envFile = Join-Path $Root ".env"
if (-not (Test-Path $envFile)) {
    $bytes = New-Object byte[] 32
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $generatedSecret = ([System.BitConverter]::ToString($bytes) -replace '-', '').ToLowerInvariant()

    $template = Get-Content (Join-Path $Root ".env.example") -Raw
    $content = $template -replace "COMPANION_SHARED_SECRET=REPLACE_WITH_LONG_RANDOM_SECRET", "COMPANION_SHARED_SECRET=$generatedSecret"
    Set-Content -Path $envFile -Value $content -Encoding UTF8

    Write-Host ""
    Write-Host "Generated .env with a secure random COMPANION_SHARED_SECRET." -ForegroundColor Green
    Write-Host "IMPORTANT: Copy this exact secret into your PROJECT X root .env as WINDOWS_COMPANION_SECRET:" -ForegroundColor Yellow
    Write-Host "WINDOWS_COMPANION_SECRET=$generatedSecret" -ForegroundColor White
    Write-Host ""
} else {
    Write-Host "Existing .env preserved at $envFile." -ForegroundColor Gray
}

Write-Host "Setting up local 'Hey Jarvis' openWakeWord model assets..."
try {
    & $venvPython (Join-Path $Root "scripts\setup_wakeword_model.py")
} catch {
    Write-Warning "Wake-word model setup skipped or offline. Re-run: .\.venv\Scripts\python.exe scripts\setup_wakeword_model.py"
}

Write-Host "Optional for local OCR (win_local_ocr): install Tesseract OCR via 'winget install UB-Mannheim.TesseractOCR'" -ForegroundColor DarkCyan
Write-Host "Setup complete. Start the companion with .\start.ps1 (or register Windows login startup with .\register-startup.ps1)" -ForegroundColor Green

