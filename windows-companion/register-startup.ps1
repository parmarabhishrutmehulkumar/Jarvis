#Requires -Version 5.1
param(
    [switch]$Minimized = $true,
    [switch]$IncludeWebApp = $true
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$TaskName = "ProjectXAlwaysAvailable"
$Launcher = Join-Path $Root "start-all.ps1"

if (-not (Test-Path $Launcher)) {
    Write-Error "Launcher script not found at $Launcher"
}

$argList = @(
    "-NoProfile",
    "-ExecutionPolicy", "Bypass",
    "-WindowStyle", $(if ($Minimized) { "Hidden" } else { "Normal" }),
    "-File", "`"$Launcher`""
)
if ($Minimized) { $argList += "-Minimized" }
if (-not $IncludeWebApp) { $argList += "-CompanionOnly" }

$action = New-ScheduledTaskAction `
    -Execute "powershell.exe" `
    -Argument ($argList -join " ") `
    -WorkingDirectory $Root

$currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit ([TimeSpan]::Zero)

# Ordinary user privilege (LeastPrivilege) — no UAC prompt required
$principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Limited

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $action `
    -Trigger $trigger `
    -Settings $settings `
    -Principal $principal `
    -Description "Starts PROJECT X Windows Companion, local Hey Jarvis wake-word monitor, and System Tray automatically at Windows user login." `
    -Force | Out-Null

Write-Host "Registered Windows logon auto-start task '$TaskName' for user '$currentUser' (LeastPrivilege, no UAC elevation)." -ForegroundColor Green
Write-Host "To remove auto-startup cleanly, run .\unregister-startup.ps1" -ForegroundColor Gray
