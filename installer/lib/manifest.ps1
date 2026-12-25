# The list the installer works by: RELEASES.md at the root of the repository, written by the release tool and never
# edited by hand. Read-Manifest answers what the two tables of that file say:
#   Components  the first table, one row for each of gzt, node, python and pycryptodome: Version, Url and Sha256
#   Mirrors     the second table: for each of the four, the other addresses of the same file, in the file's order
# A list that lacks a row, or whose hash is not 64 hexadecimal characters, is refused: nothing is downloaded, and
# nothing is taken from a list that does not look whole.
#
# ASCII only: Windows PowerShell 5.1 misreads BOM-less files with non-ASCII text.

# The cells of one row of a table: what stands between the pipes, without the room at either end.
function Get-RowCells {
    param([string]$Line)
    $cells = @($Line -split '\|' | ForEach-Object { $_.Trim() })
    if ($cells.Length -lt 2) { return @() }
    return @($cells[1..($cells.Length - 2)])
}

# Whether a line is a row of a table at all.
function Test-IsRow {
    param([string]$Line)
    return ($Line.TrimStart().StartsWith('|'))
}

# An address a file may be taken from: https anywhere, or plain http from this machine alone, where a rehearsal of
# the installer serves its files. Anything else is not an address anything is downloaded from.
function Test-IsFileAddress {
    param([string]$Address)
    if ($Address -match '^https://') { return $true }
    return ($Address -match '^http://127\.0\.0\.1(:\d+)?/')
}

function Read-Manifest {
    param([Parameter(Mandatory = $true)][string]$Path)

    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw 'the list is not there' }
    $text = [IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8)
    $lines = @($text -split '\r?\n')
    if ($lines.Length -gt 0) { $lines[0] = $lines[0].TrimStart([char]0xFEFF) }

    # The first table begins at its header row.
    $first = -1
    for ($i = 0; $i -lt $lines.Length; $i++) {
        $cells = @(Get-RowCells $lines[$i])
        if ($cells.Length -eq 4 -and $cells[0] -ceq 'component' -and $cells[1] -ceq 'version' -and $cells[2] -ceq 'url' -and $cells[3] -ceq 'sha256') { $first = $i; break }
    }
    if ($first -lt 0) { throw 'the table of components is not in the list' }

    # Its rows: every line that is a row, until the first that is not. The line of dashes under the header is skipped.
    $components = @{}
    $i = $first + 1
    while ($i -lt $lines.Length -and (Test-IsRow $lines[$i])) {
        $cells = @(Get-RowCells $lines[$i])
        $i++
        if ($cells.Length -ne 4) { continue }
        if ($cells[0] -match '^-+$') { continue }
        if ($components.ContainsKey($cells[0])) { throw ('two rows for ' + $cells[0]) }
        $components[$cells[0]] = @{ Version = $cells[1]; Url = $cells[2]; Sha256 = $cells[3] }
    }

    # The second table, of mirrors: "for" and "url".
    $mirrors = @{}
    $second = -1
    for ($i = 0; $i -lt $lines.Length; $i++) {
        $cells = @(Get-RowCells $lines[$i])
        if ($cells.Length -eq 2 -and $cells[0] -ceq 'for' -and $cells[1] -ceq 'url') { $second = $i; break }
    }
    if ($second -ge 0) {
        $i = $second + 1
        while ($i -lt $lines.Length -and (Test-IsRow $lines[$i])) {
            $cells = @(Get-RowCells $lines[$i])
            $i++
            if ($cells.Length -ne 2) { continue }
            if ($cells[0] -match '^-+$') { continue }
            $name = $cells[0]
            if (-not $mirrors.ContainsKey($name)) { $mirrors[$name] = @() }
            $mirrors[$name] = @($mirrors[$name]) + $cells[1]
        }
    }

    # The four rows, each read for what it must be.
    $answer = @{ Components = @{}; Mirrors = @{} }
    foreach ($name in @('gzt', 'node', 'python', 'pycryptodome')) {
        if (-not $components.ContainsKey($name)) { throw ('the row ' + $name + ' is not in the list') }
        $row = $components[$name]
        if ($row.Version -eq '' -or $row.Version -match '\s') { throw ('the version of ' + $name + ' is not a version') }
        if (-not (Test-IsFileAddress $row.Url)) { throw ('the address of ' + $name + ' is not an https address') }
        if ($row.Sha256 -notmatch '^[0-9a-fA-F]{64}$') { throw ('the hash of ' + $name + ' is not 64 hexadecimal characters') }
        $answer.Components[$name] = @{ Version = $row.Version; Url = $row.Url; Sha256 = $row.Sha256.ToLowerInvariant() }
        $listed = @()
        if ($mirrors.ContainsKey($name)) { $listed = @($mirrors[$name]) }
        foreach ($address in $listed) {
            if (-not (Test-IsFileAddress $address)) { throw ('a mirror address of ' + $name + ' is not an https address') }
        }
        $answer.Mirrors[$name] = @($listed)
    }
    return $answer
}
