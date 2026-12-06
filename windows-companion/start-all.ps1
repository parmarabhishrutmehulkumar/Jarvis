#Requires -Version 5.1
param([switch]$Minimized, [switch]$CompanionOnly)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
if ($CompanionOnly) {
    & (Join-Path $PSScriptRoot 'start.ps1') -Minimized:$Minimized
    exit $LASTEXITCODE
}

Push-Location $projectRoot
$originalRunAsNode = $env:ELECTRON_RUN_AS_NODE
try {
    $output = & node.exe -p "require('electron')"
    $electron = $output | Select-Object -Last 1
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $electron -PathType Leaf)) {
        throw 'Electron is unavailable. Run npm.cmd ci in the project directory first.'
    }
    $entryPoint = Join-Path $projectRoot 'desktop\main.cjs'
    Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
    Start-Process -FilePath $electron -ArgumentList ('"{0}"' -f $entryPoint) -WorkingDirectory $projectRoot -WindowStyle Hidden
} finally {
    if ($null -ne $originalRunAsNode) { $env:ELECTRON_RUN_AS_NODE = $originalRunAsNode }
    Pop-Location
}
