# Change the gzt workbench's mail client password, for a console that runs PowerShell.
# The double-click way is scripts\set-secret.cmd; both run the same program.
# ASCII only on purpose: Windows PowerShell 5.1 misreads BOM-less files that
# contain non-ASCII text.
#
# The password is typed twice at a hidden prompt. It is never taken from an
# argument or an environment variable, so nothing is passed on from here.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
. (Join-Path $PSScriptRoot 'node-path.ps1')
$node = Resolve-NodeExe -Root $root
if (-not $node) { Write-Host 'node.exe was not found: nothing was changed.'; exit 1 }
& $node --disable-warning=ExperimentalWarning src\cli\set-secret.js
exit $LASTEXITCODE
