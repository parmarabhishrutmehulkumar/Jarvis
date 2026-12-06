#Requires -Version 5.1
param(
    [switch]$Minimized = $false,
    [switch]$CompanionOnly = $false
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$CompanionRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectRoot = Split-Path -Parent $CompanionRoot

$lockFile = Join-Path ([System.IO.Path]::GetTempPath()) "project-x-windows-companion.lock"
if (Test-Path $lockFile) {
    try {
        $lockData = Get-Content $lockFile -Raw | ConvertFrom-Json
        if ($lockData.pid) {
            $proc = Get-Process -Id ([int]$lockData.pid) -ErrorAction SilentlyContinue
            if ($proc) {
                Write-Host "PROJECT X Windows Companion is already running (PID $($lockData.pid)). Single-instance policy preserved." -ForegroundColor Yellow
                exit 0
            }
        }
    } catch {
        # Stale lockfile; companion will clean it up
    }
}

if (-not $CompanionOnly) {
    $nodeListening = $false
    try {
        $conn = Test-NetConnection -ComputerName "127.0.0.1" -Port 3000 -InformationLevel Quiet -WarningAction SilentlyContinue
        $nodeListening = [bool]$conn
    } catch {
        $nodeListening = $false
    }

    if (-not $nodeListening) {
        $npmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
        if (-not $npmCmd) { $npmCmd = Get-Command npm -ErrorAction SilentlyContinue }
        if ($npmCmd) {
            Write-Host "Starting PROJECT X Node.js server in background on http://127.0.0.1:3000..." -ForegroundColor Cyan
            $windowStyle = if ($Minimized) { "Hidden" } else { "Minimized" }
            Start-Process -FilePath $npmCmd.Source `
                -ArgumentList "run", "dev" `
                -WorkingDirectory $ProjectRoot `
                -WindowStyle $windowStyle
        } else {
            Write-Warning "npm not found; starting Windows Companion only."
        }
    } else {
        Write-Host "PROJECT X Node.js server already active on port 3000." -ForegroundColor Gray
    }
}

$startScript = Join-Path $CompanionRoot "start.ps1"
if ($Minimized) {
    & $startScript -Minimized
} else {
    Start-Process "http://127.0.0.1:3000" -ErrorAction SilentlyContinue
    & $startScript
}
