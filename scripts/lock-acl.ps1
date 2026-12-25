# Lock the whole project tree to the current user, SYSTEM and Administrators.
# ASCII only on purpose: Windows PowerShell 5.1 misreads BOM-less files that
# contain non-ASCII text.
#
# Two steps, in this order. Doing it in one command with /T leaves every file
# with an empty ACL: files lose their inherited entries but do not receive the
# inheritable (OI)(CI) grant, so not even the owner can read them. Set the
# root first, then let every child inherit from it again.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
Write-Output "root: $root"
Write-Output "current user sid: $me"
icacls $root /inheritance:r /grant:r "*${me}:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" /Q
if ($LASTEXITCODE -ne 0) { throw "icacls grant on the root failed with exit code $LASTEXITCODE" }
icacls "$root\*" /reset /T /C /Q
if ($LASTEXITCODE -ne 0) { throw "icacls reset of the children failed with exit code $LASTEXITCODE" }
icacls $root
# Self-check: the current user must still be able to read the tree.
$probe = Get-ChildItem -LiteralPath $root -Recurse -File | Select-Object -First 1
if ($probe) {
    $null = Get-Content -LiteralPath $probe.FullName -TotalCount 1 -ErrorAction Stop
    Write-Output "self-check: can read $($probe.FullName)"
}
