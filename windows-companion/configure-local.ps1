#Requires -Version 5.1
param([switch]$ProviderKeys, [switch]$RotateCompanionSecret)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false)
$companionEnv = Join-Path $PSScriptRoot '.env'
$projectEnv = Join-Path (Split-Path -Parent $PSScriptRoot) '.env'

function Read-LocalConfiguration([string]$file) {
    if ([IO.File]::Exists($file)) { return [IO.File]::ReadAllText($file) }
    return ''
}

function Set-LocalValue([string]$content, [string]$name, [string]$value) {
    $lines = [regex]::Replace($content, '(?m)^[ \t]*(?:export[ \t]+)?' + $name + '[ \t]*=[^\r\n]*(?:\r?\n|$)', '')
    return $lines.TrimEnd() + "`r`n$name=$value`r`n"
}

function Write-PrivateConfiguration([string]$file, [string]$content) {
    if (-not [IO.File]::Exists($file)) { [IO.File]::WriteAllText($file, '', $utf8) }
    $currentUser = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = [IO.File]::GetAccessControl($file, [Security.AccessControl.AccessControlSections]::Access)
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($rule in $acl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier])) {
        $acl.RemoveAccessRuleSpecific($rule)
    }
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($currentUser, 'FullControl', 'Allow'))
    [IO.File]::SetAccessControl($file, $acl)
    [IO.File]::WriteAllText($file, $content, $utf8)
}

$companionConfig = Read-LocalConfiguration $companionEnv
if (-not $companionConfig) { $companionConfig = [IO.File]::ReadAllText((Join-Path $PSScriptRoot '.env.example')) }
$match = [regex]::Match($companionConfig, '(?m)^[ \t]*COMPANION_SHARED_SECRET[ \t]*=[ \t]*"?([^"\r\n]+)"?')
$secret = $match.Groups[1].Value.Trim()
if ($RotateCompanionSecret -or $secret.Length -lt 16 -or $secret -eq 'REPLACE_WITH_LONG_RANDOM_SECRET') {
    $bytes = [byte[]]::new(32)
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    $secret = [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()
}
if ($secret -match '[\s"''#]') { throw 'The existing companion secret cannot be safely copied. Use a random hexadecimal secret.' }
Write-PrivateConfiguration $companionEnv (Set-LocalValue $companionConfig 'COMPANION_SHARED_SECRET' $secret)

$projectConfig = Read-LocalConfiguration $projectEnv
if ($projectConfig -notmatch '(?m)^WINDOWS_COMPANION_URL\s*=') {
    $projectConfig = Set-LocalValue $projectConfig 'WINDOWS_COMPANION_URL' 'http://127.0.0.1:8765'
}
$projectConfig = Set-LocalValue $projectConfig 'WINDOWS_COMPANION_SECRET' $secret
if ($ProviderKeys) {
    foreach ($name in @('GEMINI_API_KEY', 'GROQ_API_KEY')) {
        $masked = Read-Host "$name (Enter to preserve existing value)" -AsSecureString
        if ($masked.Length -eq 0) { continue }
        $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($masked)
        try {
            $value = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer).Trim()
            if ($value -notmatch '^[A-Za-z0-9_-]+$') { throw "$name has unexpected characters." }
            $projectConfig = Set-LocalValue $projectConfig $name $value
        } finally {
            [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
            $masked.Dispose()
        }
    }
}
Write-PrivateConfiguration $projectEnv $projectConfig
Write-Host 'Local companion authentication configured. Environment files are restricted to the current Windows user.'
