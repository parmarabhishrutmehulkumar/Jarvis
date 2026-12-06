#Requires -Version 5.1
param(
    [switch]$Minimized = $false,
    [switch]$NoTray = $false,
    [switch]$NoWakeWord = $false
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root

$venvPython = Join-Path $Root ".venv\Scripts\python.exe"
if (-not (Test-Path $venvPython)) {
    Write-Error "Virtual environment not found. Run .\setup.ps1 first."
}

$envFile = Join-Path $Root ".env"
if (-not (Test-Path $envFile)) {
    Write-Error "Missing .env file. Run .\setup.ps1 first."
}

# Load .env variables into current process only
Get-Content $envFile | ForEach-Object {
    $line = $_.Trim()
    if (-not $line -or $line.StartsWith("#")) { return }
    $idx = $line.IndexOf("=")
    if ($idx -gt 0) {
        $key = $line.Substring(0, $idx).Trim()
        $val = $line.Substring($idx + 1).Trim().Trim('"')
        [System.Environment]::SetEnvironmentVariable($key, $val, "Process")
    }
}

if ($NoTray) {
    [System.Environment]::SetEnvironmentVariable("COMPANION_TRAY_ENABLED", "false", "Process")
}
if ($NoWakeWord) {
    [System.Environment]::SetEnvironmentVariable("COMPANION_WAKE_WORD_ENABLED", "false", "Process")
}

Write-Host "Starting PROJECT X Secure Windows Companion on http://$($env:COMPANION_HOST):$($env:COMPANION_PORT)..." -ForegroundColor Cyan
if (-not $Minimized) {
    Write-Host "Press Ctrl+C to stop (or use the System Tray icon menu)." -ForegroundColor Gray
}

& $venvPython -m app.main
