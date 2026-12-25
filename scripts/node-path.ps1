# Where node.exe is found, for every script of the workbench that starts it. In this order:
#   1. the path written on the first line of config\node.txt (a machine that keeps its Node elsewhere names it there);
#   2. the copy installed beside the workbench: runtime\node\node.exe;
#   3. whatever node.exe comes first on PATH.
# Dot-source this file and call Resolve-NodeExe -Root <the workbench's directory>. It answers with the full path of
# node.exe, or with nothing when there is none to be found. It starts nothing and writes nothing.
#
# ASCII only: Windows PowerShell 5.1 misreads BOM-less files with non-ASCII text.
function Resolve-NodeExe {
    param([Parameter(Mandatory = $true)][string]$Root)

    $hint = Join-Path $Root 'config\node.txt'
    if (Test-Path -LiteralPath $hint -PathType Leaf) {
        $named = Get-Content -LiteralPath $hint -TotalCount 1
        if ($null -ne $named) { $named = $named.Trim().Trim('"') }
        if ($named -and (Test-Path -LiteralPath $named -PathType Leaf)) { return (Resolve-Path -LiteralPath $named).Path }
    }
    $bundled = Join-Path $Root 'runtime\node\node.exe'
    if (Test-Path -LiteralPath $bundled -PathType Leaf) { return (Resolve-Path -LiteralPath $bundled).Path }
    $onPath = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($null -ne $onPath) { return $onPath.Source }
    return $null
}
