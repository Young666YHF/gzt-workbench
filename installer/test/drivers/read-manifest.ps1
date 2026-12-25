# Reads the list with installer\lib\manifest.ps1 and prints what it made of it, or the reason it was refused.
#   powershell -NoProfile -ExecutionPolicy Bypass -File read-manifest.ps1 -Lib <installer\lib> -File <RELEASES.md>
# A test helper: it starts nothing, writes nothing and changes nothing.
param(
    [Parameter(Mandatory = $true)][string]$Lib,
    [Parameter(Mandatory = $true)][string]$File
)
$ErrorActionPreference = 'Stop'
# As the installer itself runs its own files.
Set-StrictMode -Version 2.0
. (Join-Path $Lib 'manifest.ps1')
try {
    $manifest = Read-Manifest -Path $File
} catch {
    [Console]::Out.Write('ERROR: ' + $_.Exception.Message)
    exit 1
}
[Console]::Out.Write((ConvertTo-Json -InputObject $manifest -Depth 6 -Compress))
exit 0
