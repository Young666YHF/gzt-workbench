<#
.SYNOPSIS
    Starts, pauses, resumes and reports the chat capture collector.
.DESCRIPTION
    Without a switch this script is the way the client is started:
      the pause marker is present: the watchdog does nothing; a user gets the client without capture;
      the collector already runs: nothing is started a second time;
      the client version is not on the supported list: the client is started without capture;
      the client already runs on its own: nothing is started, and the status says so;
      otherwise the collector is started hidden, and the collector starts the client.
    -Status   prints the content of the status file, or "none".
    -Pause    leaves the pause marker and stops the collector process, never the client.
    -Resume   renames the pause marker, then acts like a plain start.
    -Watchdog is given by the scheduled task that looks after the collector.
.PARAMETER Config
    The config file of the collector. Default: config.json next to this script.
#>
param(
    [string]$Config,
    [switch]$Status,
    [switch]$Pause,
    [switch]$Resume,
    [switch]$Watchdog
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

# When this file is dot-sourced (by tests) only the functions are loaded.
# $PSScriptRoot is the folder of this file for as long as this file runs, wherever it is dot-sourced from.
$script:LauncherDir = $PSScriptRoot
$script:LauncherRoot = (Resolve-Path -LiteralPath (Join-Path $script:LauncherDir '..\..')).Path
$script:Utf8 = New-Object System.Text.UTF8Encoding($false)

# Everything here that touches the system goes through this table: starting and stopping a
# process, the process table, the Node lookup on PATH and the version resource of a file.
# A test replaces the entries after loading this file; no cmdlet is ever shadowed by a function.
$script:LauncherApi = @{
    StartProcess = {
        param([string]$File, [string[]]$Arguments, [string]$Folder, [bool]$Hidden)
        if ($Hidden) { Start-Process -FilePath $File -ArgumentList $Arguments -WorkingDirectory $Folder -WindowStyle Hidden | Out-Null }
        else { Start-Process -FilePath $File -WorkingDirectory $Folder | Out-Null }
    }
    StopProcess = {
        param([int]$Id)
        Stop-Process -Id $Id -ErrorAction Stop
    }
    ProcessesNamed = {
        param([string]$Name)
        Get-CimInstance -ClassName Win32_Process -Filter ("Name='" + $Name.Replace("'", "''") + "'") -ErrorAction SilentlyContinue
    }
    FindOnPath = {
        param([string]$Name)
        Get-Command -Name $Name -ErrorAction SilentlyContinue | Select-Object -First 1
    }
    VersionInfoOf = {
        param([string]$Path)
        (Get-Item -LiteralPath $Path).VersionInfo
    }
}

# The status file holds Chinese text. When the output is redirected, send it as UTF-8.
try { if ([Console]::IsOutputRedirected) { [Console]::OutputEncoding = $script:Utf8 } } catch {}

function Get-ConfigValue {
    param($Object, [string]$Name, $Default)
    if ($null -eq $Object) { return $Default }
    $property = $Object.PSObject.Properties[$Name]
    if ($null -eq $property -or $null -eq $property.Value) { return $Default }
    return $property.Value
}

# A relative path in the config is relative to the collector folder, wherever it is installed.
function Resolve-CollectorPath {
    param([string]$Value)
    $full = [string]$Value
    if (-not [System.IO.Path]::IsPathRooted($full)) { $full = Join-Path $script:LauncherDir $full }
    return [System.IO.Path]::GetFullPath($full)
}

function Read-LauncherConfig {
    param([string]$Path)
    $text = Get-Content -LiteralPath $Path -Raw -Encoding UTF8
    if ([string]::IsNullOrWhiteSpace($text)) { throw 'The config file is empty.' }
    $value = $text | ConvertFrom-Json
    if ($null -eq $value -or $value -is [System.Array]) { throw 'The config is not a JSON object.' }
    return $value
}

# A file version is supported when it equals a listed prefix or continues after a dot:
# 3.17.2.1 is fine for 3.17.2, while 3.17.20.0 and 3.18.0.0 are not.
function Test-ClientVersion {
    param([string]$FileVersion, [string[]]$Prefixes)
    $version = ([string]$FileVersion).Trim()
    if ([string]::IsNullOrEmpty($version)) { return $false }
    foreach ($listed in @($Prefixes)) {
        $prefix = ([string]$listed).Trim()
        if ([string]::IsNullOrEmpty($prefix)) { continue }
        if ($version -eq $prefix) { return $true }
        if ($version.StartsWith($prefix + '.', [System.StringComparison]::Ordinal)) { return $true }
    }
    return $false
}

function Get-SupportedPrefixes {
    param([string]$Path)
    $prefixes = @()
    if (Test-Path -LiteralPath $Path -PathType Leaf) {
        try {
            $list = Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
            foreach ($client in @(Get-ConfigValue $list 'clients' @())) {
                $prefix = [string](Get-ConfigValue $client 'fileVersionPrefix' '')
                if (-not [string]::IsNullOrWhiteSpace($prefix)) { $prefixes += $prefix.Trim() }
            }
        } catch { $prefixes = @() }
    }
    return , $prefixes
}

# The file version of the client, in dotted form, or an empty string when it cannot be read.
function Get-ClientFileVersion {
    param([string]$Path)
    try {
        if ([string]::IsNullOrEmpty($Path)) { return '' }
        $text = [string](& $script:LauncherApi.VersionInfoOf $Path).FileVersion
        $match = [regex]::Match($text, '^\s*(\d+(?:\.\d+)*)')
        if ($match.Success) { return $match.Groups[1].Value }
    } catch {}
    return ''
}

# Node is looked up in this order: the path in config\node.txt, runtime\node\node.exe, PATH.
function Resolve-NodePath {
    param([string]$Root)
    $note = Join-Path $Root 'config\node.txt'
    if (Test-Path -LiteralPath $note -PathType Leaf) {
        $first = ''
        foreach ($line in @(Get-Content -LiteralPath $note -Encoding UTF8)) {
            if (-not [string]::IsNullOrWhiteSpace($line)) { $first = $line.Trim(); break }
        }
        if ($first -and (Test-Path -LiteralPath $first -PathType Leaf)) { return $first }
        Write-Host '[qmx] config\node.txt does not name an existing node.exe; looking in runtime\node and on PATH.'
    }
    $bundled = Join-Path $Root 'runtime\node\node.exe'
    if (Test-Path -LiteralPath $bundled -PathType Leaf) { return $bundled }
    $onPath = & $script:LauncherApi.FindOnPath 'node.exe'
    if ($null -ne $onPath) { return [string](Get-ConfigValue $onPath 'Source' '') }
    return $null
}

function Test-SameFile {
    param([string]$Left, [string]$Right)
    if ([string]::IsNullOrEmpty($Left) -or [string]::IsNullOrEmpty($Right)) { return $false }
    try {
        return [string]::Equals([System.IO.Path]::GetFullPath($Left), [System.IO.Path]::GetFullPath($Right), [System.StringComparison]::OrdinalIgnoreCase)
    } catch { return $false }
}

# Processes whose image file is the given file.
function Get-ProcessByImage {
    param([string]$Image)
    $name = [System.IO.Path]::GetFileName([System.IO.Path]::GetFullPath($Image))
    return @(@(& $script:LauncherApi.ProcessesNamed $name) | Where-Object { Test-SameFile ([string](Get-ConfigValue $_ 'ExecutablePath' '')) $Image })
}

# The Node processes that run this collector: the sidecar script is named in their command line by full path.
function Get-CollectorProcess {
    param([string]$SidecarPath)
    $full = [System.IO.Path]::GetFullPath($SidecarPath)
    $pattern = '(^|\s|")' + [regex]::Escape($full) + '("|\s|$)'
    return @(@(& $script:LauncherApi.ProcessesNamed 'node.exe') | Where-Object {
        $line = [string](Get-ConfigValue $_ 'CommandLine' '')
        (-not [string]::IsNullOrEmpty($line)) -and ($line -imatch $pattern)
    })
}

# The sentences shown to the user live in status-reasons.json, next to this script.
function Get-ReasonText {
    param([string]$Key, [string]$Version)
    $text = ''
    try {
        $table = Get-Content -LiteralPath (Join-Path $script:LauncherDir 'status-reasons.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        $text = [string](Get-ConfigValue $table $Key '')
    } catch { $text = '' }
    if ([string]::IsNullOrEmpty($Version)) { $Version = '?' }
    return $text.Replace('{version}', $Version)
}

function Ensure-Folder {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Container)) { [void](New-Item -ItemType Directory -Path $Path -Force) }
}

function Write-TextFile {
    param([string]$Path, [string]$Text)
    Ensure-Folder (Split-Path -Parent $Path)
    [System.IO.File]::WriteAllText($Path, $Text, $script:Utf8)
}

# Writes a file whole: to a temporary name first, then into place, so that no reader sees half of it.
function Write-JsonAtomically {
    param([string]$Path, [string]$Json)
    Ensure-Folder (Split-Path -Parent $Path)
    $temp = $Path + '.' + $PID + '.tmp'
    [System.IO.File]::WriteAllText($temp, $Json, $script:Utf8)
    try {
        # [NullString]::Value is a real null where PowerShell would otherwise pass an empty path
        if ([System.IO.File]::Exists($Path)) { [System.IO.File]::Replace($temp, $Path, [NullString]::Value) }
        else { [System.IO.File]::Move($temp, $Path) }
    } catch {
        [System.IO.File]::WriteAllText($Path, $Json, $script:Utf8)
    }
}

function Write-CollectorStatus {
    param([string]$ArchiveDir, [string]$State, [string]$ReasonKey = '', [string]$ClientVersion = '')
    if ([string]::IsNullOrEmpty($ReasonKey)) { $ReasonKey = $State }
    $record = [ordered]@{
        schema = 1
        channel = 'qmx'
        state = $State
        reason = (Get-ReasonText -Key $ReasonKey -Version $ClientVersion)
        clientVersion = $ClientVersion
        at = (Get-Date).ToString('yyyy-MM-ddTHH:mm:sszzz')
    }
    $json = ConvertTo-Json -InputObject $record -Compress
    Write-JsonAtomically -Path (Join-Path $ArchiveDir 'collector-status.json') -Json ($json + [char]10)
}

# Resuming turns the pause marker into the resumed marker. A previous resumed marker is replaced;
# nothing is ever deleted, so a failure in between cannot lose the fact that capturing was paused.
function Rename-PauseMarker {
    param([string]$Paused, [string]$Resumed)
    if (-not (Test-Path -LiteralPath $Paused -PathType Leaf)) { return $false }
    if ([System.IO.File]::Exists($Resumed)) { [System.IO.File]::Replace($Paused, $Resumed, [NullString]::Value) }
    else { [System.IO.File]::Move($Paused, $Resumed) }
    return $true
}

function Start-ClientAlone {
    param([string]$ClientExe)
    & $script:LauncherApi.StartProcess $ClientExe @() (Split-Path -Parent $ClientExe) $false
}

function Invoke-Launcher {
    $configPath = $Config
    if ([string]::IsNullOrWhiteSpace($configPath)) { $configPath = Join-Path $script:LauncherDir 'config.json' }
    $configPath = [System.IO.Path]::GetFullPath($configPath)

    if ($Status) {
        $file = $null
        if (Test-Path -LiteralPath $configPath -PathType Leaf) {
            try {
                $cfg = Read-LauncherConfig -Path $configPath
                $file = Join-Path (Resolve-CollectorPath ([string](Get-ConfigValue $cfg 'archiveDir' 'archive'))) 'collector-status.json'
            } catch { $file = $null }
        }
        if ($null -ne $file -and (Test-Path -LiteralPath $file -PathType Leaf)) {
            [Console]::Out.Write([System.IO.File]::ReadAllText($file, [System.Text.Encoding]::UTF8))
        } else {
            [Console]::Out.WriteLine('none')
        }
        return 0
    }

    if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) {
        Write-Host '[qmx] the config file is missing. Run the installer first.'
        return 1
    }
    $cfg = $null
    try { $cfg = Read-LauncherConfig -Path $configPath } catch { Write-Host '[qmx] the config file cannot be read as a JSON object.'; return 1 }
    $archiveDir = Resolve-CollectorPath ([string](Get-ConfigValue $cfg 'archiveDir' 'archive'))
    $clientExe = [string](Get-ConfigValue $cfg 'clientExe' '')
    if (-not [string]::IsNullOrWhiteSpace($clientExe)) { $clientExe = Resolve-CollectorPath $clientExe }
    $pausedFile = Join-Path $archiveDir 'collector-state.paused'
    $resumedFile = Join-Path $archiveDir 'collector-state.resumed'
    $sidecar = Join-Path $script:LauncherDir 'collector\sidecar.js'

    if ($Pause) {
        # The marker comes first: from this moment the watchdog leaves everything as it is.
        Write-TextFile -Path $pausedFile -Text ((Get-Date).ToString('o') + [char]10)
        Write-CollectorStatus -ArchiveDir $archiveDir -State 'paused' -ClientVersion (Get-ClientFileVersion -Path $clientExe)
        foreach ($process in @(Get-CollectorProcess -SidecarPath $sidecar)) {
            # Never the client itself. It closes on its own once the collector is gone, and keeps its login.
            if (Test-SameFile ([string](Get-ConfigValue $process 'ExecutablePath' '')) $clientExe) { continue }
            try {
                & $script:LauncherApi.StopProcess ([int]$process.ProcessId)
                Write-Host '[qmx] the collector was stopped.'
            } catch { Write-Host '[qmx] the collector process could not be stopped.' }
        }
        Write-Host '[qmx] capture is paused.'
        return 0
    }
    if ($Resume) { [void](Rename-PauseMarker -Paused $pausedFile -Resumed $resumedFile) }

    if ([string]::IsNullOrWhiteSpace($clientExe)) {
        Write-CollectorStatus -ArchiveDir $archiveDir -State 'error' -ReasonKey 'error_config'
        Write-Host '[qmx] the config names no client executable.'
        return 1
    }
    if (-not (Test-Path -LiteralPath $clientExe -PathType Leaf)) {
        Write-CollectorStatus -ArchiveDir $archiveDir -State 'error' -ReasonKey 'error_client'
        Write-Host '[qmx] the client executable is not where the config says.'
        return 1
    }
    if (@(Get-CollectorProcess -SidecarPath $sidecar).Count -gt 0) { return 0 }   # already managed: the collector writes the status itself
    $clientRunning = @(Get-ProcessByImage -Image $clientExe).Count -gt 0
    $paused = Test-Path -LiteralPath $pausedFile -PathType Leaf
    $version = Get-ClientFileVersion -Path $clientExe

    if ($paused) {
        if (-not $Watchdog -and -not $clientRunning) {
            Start-ClientAlone -ClientExe $clientExe
            Write-Host '[qmx] capture is paused; the client was started without it.'
        }
        Write-CollectorStatus -ArchiveDir $archiveDir -State 'paused' -ClientVersion $version
        return 0
    }
    $supported = Test-ClientVersion -FileVersion $version -Prefixes (Get-SupportedPrefixes -Path (Join-Path $script:LauncherDir 'supported-clients.json'))
    if (-not $supported) {
        # The user keeps a working client; only the capture is left out.
        if (-not $clientRunning) {
            Start-ClientAlone -ClientExe $clientExe
            Write-Host '[qmx] this client version is not on the supported list; the client was started without capture.'
        }
        Write-CollectorStatus -ArchiveDir $archiveDir -State 'unsupported_version' -ClientVersion $version
        return 0
    }
    if ($clientRunning) {
        Write-CollectorStatus -ArchiveDir $archiveDir -State 'not_managed' -ClientVersion $version
        Write-Host '[qmx] the client is already running on its own; nothing was started.'
        return 0
    }
    $node = Resolve-NodePath -Root $script:LauncherRoot
    if ([string]::IsNullOrEmpty($node)) {
        Write-CollectorStatus -ArchiveDir $archiveDir -State 'error' -ReasonKey 'error_config'
        Write-Host '[qmx] node.exe was not found.'
        return 1
    }
    # The launcher knows the file version; the collector passes it on to the status file.
    $env:GZT_QMX_CLIENT_VERSION = $version
    & $script:LauncherApi.StartProcess $node @(('"' + $sidecar + '"'), '--config', ('"' + $configPath + '"')) $script:LauncherDir $true
    Write-Host '[qmx] the collector was started.'
    return 0
}

if ($MyInvocation.InvocationName -ne '.') {
    try {
        exit (Invoke-Launcher)
    } catch {
        try { Write-Host ('[qmx] the launcher stopped: ' + $_.Exception.Message) } catch {}
        exit 1
    }
}
