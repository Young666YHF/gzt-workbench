# Prints, for each line "first|second" of a file, whether Test-VersionAfter (lib\common.ps1) says the first comes
# after the second. A test helper: it starts nothing, writes nothing and changes nothing.
#   powershell -NoProfile -ExecutionPolicy Bypass -File versions.ps1 -Lib <installer\lib> -Pairs <file>
param(
    [Parameter(Mandatory = $true)][string]$Lib,
    [Parameter(Mandatory = $true)][string]$Pairs
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
. (Join-Path $Lib 'common.ps1')
foreach ($line in @(Get-Content -LiteralPath $Pairs -Encoding UTF8)) {
    if ($line.Trim() -eq '') { continue }
    $parts = $line.Split([char]124, 2)
    $after = Test-VersionAfter -First $parts[0] -Second $parts[1]
    [Console]::Out.WriteLine($line + '|' + $after)
}
exit 0
