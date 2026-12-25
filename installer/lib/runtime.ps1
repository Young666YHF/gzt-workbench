# The three things beside the workbench that it runs on: Node, the embedded Python, and the one Python package the
# collector of WeCom needs. Each is fetched as the list says, told by its hash, unzipped into its place, and checked
# before its hash is written down as installed.
#
# ASCII only: Windows PowerShell 5.1 misreads BOM-less files with non-ASCII text.

# The parts of the runtime: the row of the list each is named by, where it is unzipped to, and what must be there
# afterwards. They are taken in this order: the package goes into the Python.
$script:runtimeParts = @(
    @{ Name = 'node'; Where = 'runtime\node'; There = 'runtime\node\node.exe'; Folder = $false },
    @{ Name = 'python'; Where = 'runtime\python'; There = 'runtime\python\python.exe'; Folder = $false },
    @{ Name = 'pycryptodome'; Where = 'runtime\python\Lib\site-packages'; There = 'runtime\python\Lib\site-packages\Crypto'; Folder = $true }
)

function Get-DownloadsFolder {
    return (Join-Path $script:Root '.gzt-setup\downloads')
}

# What was installed and checked: the hash of each part, as the list had it. A file that is missing or cannot be
# read is as good as empty.
function Read-InstalledFile {
    $installed = @{ Schema = 1; Components = @{} }
    $read = Read-JsonFile (Join-Path $script:Root '.gzt-setup\installed.json')
    if ($null -eq $read) { return $installed }
    if ([int](Get-Field $read 'schema') -ne 1) { return $installed }
    $parts = Get-Field $read 'components'
    if ($null -eq $parts) { return $installed }
    foreach ($one in $parts.PSObject.Properties) {
        $installed.Components[$one.Name] = @{ Version = [string](Get-Field $one.Value 'version'); Sha256 = ([string](Get-Field $one.Value 'sha256')).ToLowerInvariant(); At = [string](Get-Field $one.Value 'at') }
    }
    return $installed
}

function Save-InstalledFile {
    param([Parameter(Mandatory = $true)]$Installed)
    $parts = @{}
    foreach ($name in $Installed.Components.Keys) {
        $one = $Installed.Components[$name]
        # Names in small letters in the file, as the file is read.
        $parts[$name] = @{ version = $one.Version; sha256 = $one.Sha256; at = $one.At }
    }
    Put-JsonFile -Path (Join-Path $script:Root '.gzt-setup\installed.json') -Value @{ schema = 1; components = $parts }
}

function Get-RuntimeLabel {
    param([Parameter(Mandatory = $true)][string]$Name, [Parameter(Mandatory = $true)][string]$Version)
    $label = $Name
    switch ($Name) {
        'node' { $label = Msg 'runtime.name.node' $Version }
        'python' { $label = Msg 'runtime.name.python' $Version }
        'pycryptodome' { $label = Msg 'runtime.name.pycryptodome' $Version }
    }
    return $label
}

# The embedded Python looks for its modules where python312._pth says. The file is written as the workbench needs it:
# its own zip and the folder it is in, the folder of the packages, and the two closing lines of the original.
function Set-PythonSearchPath {
    $python = Join-Path $script:Root 'runtime\python'
    $files = @(Get-ChildItem -LiteralPath $python -File -Filter 'python*._pth')
    if ($files.Length -ne 1) { throw ('the embedded Python has no single ._pth file: ' + $files.Length + ' found') }
    $kept = @()
    foreach ($line in @(Get-Content -LiteralPath $files[0].FullName)) {
        $text = $line.Trim()
        if ($text -eq '' -or $text.StartsWith('#') -or $text -eq 'import site') { continue }
        if ($text -ieq 'Lib\site-packages') { continue }
        $kept += $text
    }
    if ($kept.Length -eq 0) { throw 'the ._pth file of the embedded Python says nothing' }
    $lines = @($kept) + @('Lib\site-packages') + @('# Uncomment to run site.main() automatically', 'import site')
    [IO.File]::WriteAllText($files[0].FullName, (($lines -join "`r`n") + "`r`n"), [Text.Encoding]::ASCII)
}

# Whether a part does what it is there for, asked of the binary itself and with nothing else on the PATH: the workbench
# runs without a Node or a Python of the machine.
function Test-RuntimePart {
    param([Parameter(Mandatory = $true)]$Part, [Parameter(Mandatory = $true)][string]$Version)
    $root = $script:Root
    $alone = @{ PATH = (Join-Path $env:SystemRoot 'System32') }
    switch ($Part.Name) {
        'node' {
            $run = Invoke-Program -File (Join-Path $root $Part.There) -ArgumentList @('--version') -Environment $alone
            if ($run.Code -ne 0 -or $run.Text.Trim() -ne ('v' + $Version)) { return @{ Ok = $false; Detail = ('--version answered "' + (Hide-Private $run.Text).Trim() + '" with code ' + $run.Code) } }
        }
        'python' {
            $run = Invoke-Program -File (Join-Path $root $Part.There) -ArgumentList @('-c', 'import sqlite3, winreg, msvcrt, ctypes') -Environment $alone
            if ($run.Code -ne 0) { return @{ Ok = $false; Detail = ('the import line answered "' + (Hide-Private $run.Text).Trim() + '" with code ' + $run.Code) } }
        }
        'pycryptodome' {
            $run = Invoke-Program -File (Join-Path $root 'runtime\python\python.exe') -ArgumentList @('-c', 'import sqlite3, winreg, msvcrt, ctypes; from Crypto.Cipher import AES') -Environment $alone
            if ($run.Code -ne 0) { return @{ Ok = $false; Detail = ('the import line with Crypto answered "' + (Hide-Private $run.Text).Trim() + '" with code ' + $run.Code) } }
        }
    }
    return @{ Ok = $true; Detail = '' }
}

function Test-RuntimePartThere {
    param([Parameter(Mandatory = $true)]$Part)
    $where = Join-Path $script:Root $Part.There
    if ($Part.Folder) { return (Test-IsFolder $where) }
    return (Test-IsFile $where)
}

# Installs the parts the list names and this root does not have yet. Answers what a step answers; a part that was
# there and is the list's is left alone.
function Invoke-Runtime {
    param($Manifest)
    $root = $script:Root
    $downloads = Get-DownloadsFolder
    $installed = Read-InstalledFile
    $stamp = Get-Stamp
    $work = Join-Path $root ('.gzt-setup\extract-' + $stamp)
    $left = Join-Path $root ('.gzt-setup\left-' + $stamp)

    foreach ($part in $script:runtimeParts) {
        $row = $Manifest.Components[$part.Name]
        $label = Get-RuntimeLabel -Name $part.Name -Version $row.Version
        $known = ''
        if ($installed.Components.ContainsKey($part.Name)) { $known = ([string]$installed.Components[$part.Name].Sha256).ToLowerInvariant() }
        if ($known -eq $row.Sha256 -and (Test-RuntimePartThere $part)) {
            Say (Msg 'runtime.have' $label)
            continue
        }

        $got = Get-ListedFile -Row $row -Mirrors $Manifest.Mirrors[$part.Name] -Folder $downloads
        if (-not $got.Ok) {
            if ($got.Reason -eq 'hash') { return (Fail (Msg 'runtime.hash.refused' $label)) }
            $detail = $got.Detail
            if ($detail -eq '') { $detail = 'no address could be reached' }
            return (Fail (Msg 'runtime.download.failed' $label (Hide-Private $detail)))
        }
        if ($got.Fetched) { Say (Msg 'runtime.fetched' $label) } else { Say (Msg 'runtime.cached' $label) }

        # Unzipped into a folder of its own, then moved to where it belongs. What stood there before (a part that was
        # never checked, or an older one) is moved aside and stays.
        Say (Msg 'runtime.extract' $label)
        $inside = Join-Path $work $part.Name
        Expand-ListedFile -Zip $got.File -Folder $inside
        $source = Get-ZipSource -Zip $got.File -Folder $inside
        $where = Join-Path $root $part.Where
        Make-Folder (Split-Path -Parent $where)
        if (Test-Path -LiteralPath $where) {
            Make-Folder $left
            if (Test-IsFolder $where) { [IO.Directory]::Move($where, (Join-Path $left $part.Name)) } else { [IO.File]::Move($where, (Join-Path $left $part.Name)) }
            Say (Msg 'runtime.aside' $label ('.gzt-setup\left-' + $stamp + '\' + $part.Name))
        }
        [IO.Directory]::Move($source, $where)

        if ($part.Name -eq 'python') { Set-PythonSearchPath }
        $check = Test-RuntimePart -Part $part -Version $row.Version
        if (-not $check.Ok) { return (Fail (Msg 'runtime.verify.failed' $label $check.Detail)) }

        # Only now that it does what it is there for.
        $installed.Components[$part.Name] = @{ Version = $row.Version; Sha256 = $row.Sha256; At = (Get-TimeText) }
        Save-InstalledFile $installed
        Say (Msg 'runtime.installed' $label)
    }
    return (Ok (Msg 'runtime.ok') 'deps')
}

function Invoke-StepRuntime {
    try {
        $manifest = Read-Manifest -Path (Join-Path $script:Root '.gzt-setup\RELEASES.md')
    } catch {
        return (Fail (Msg 'check.manifest.broken' $_.Exception.Message))
    }
    # What stands is written down by the dispatcher, as for every step.
    return (Invoke-Runtime $manifest)
}
