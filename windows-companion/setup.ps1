#Requires -Version 5.1
param([switch]$ProviderKeys, [switch]$InstallBundledChromium)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$venv = Join-Path $PSScriptRoot '.venv'
$python = Join-Path $venv 'Scripts\python.exe'

if (-not (Test-Path -LiteralPath $python)) {
    & py.exe -3.11 -m venv $venv
    if ($LASTEXITCODE -ne 0) { throw 'Python 3.11 is required to create the companion virtual environment.' }
}
& $python -c 'import sys; sys.exit(sys.version_info[:2] != (3, 11))'
if ($LASTEXITCODE -ne 0) { throw 'The existing .venv uses another Python version. Create it with Python 3.11.' }

& (Join-Path $PSScriptRoot 'configure-local.ps1') -ProviderKeys:$ProviderKeys
$dependencyLock = Join-Path $PSScriptRoot 'requirements-win311.lock'
$uv = Get-Command uv -ErrorAction SilentlyContinue
if ($uv) {
    & $uv.Source pip sync --python $python --require-hashes $dependencyLock
} else {
    & $python -m pip install --timeout 45 --require-hashes -r $dependencyLock
}
if ($LASTEXITCODE -ne 0) { throw 'Installing the locked companion dependencies failed.' }

& $python (Join-Path $PSScriptRoot 'scripts\setup_wakeword_model.py')
if ($LASTEXITCODE -ne 0) { throw 'Installing the local wake-word model failed.' }

if ($InstallBundledChromium) {
    & $python -m playwright install chromium
    if ($LASTEXITCODE -ne 0) { throw 'Installing Playwright Chromium failed.' }
}

Write-Host 'Setup complete. Run start-all.ps1 to launch the native assistant.'
