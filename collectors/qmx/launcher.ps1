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
    -Pause    leaves the pause marker and ends the collector process, never the client: the collector sees
              the marker, closes the client itself and ends; where it does not, it is stopped and the client
              exits by itself once the pipe is gone. Either way the client keeps its login, and what the
              instance left behind is ended (leftovers.ps1 next to this script).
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
# process, the process table, the Node lookup on PATH and the version resource of a file, the
# short wait of a pause, and the ending of what an instance of the client left behind.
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
    Wait = {
        param([int]$Milliseconds)
        Start-Sleep -Milliseconds $Milliseconds
    }
    EndLeftovers = {
        param([int]$MainId, [string]$ClientExe)
        $scriptFile = Join-Path $script:LauncherDir 'leftovers.ps1'
        $shell = Join-Path ([Environment]::GetFolderPath('System')) 'WindowsPowerShell\v1.0\powershell.exe'
        $null = & $shell -NoProfile -ExecutionPolicy Bypass -File $scriptFile -MainPid $MainId -ClientExe $ClientExe 2>&1
    }
}

# How long the collector is given at a pause to end by itself, and then how long the client is given to
# exit once the collector is gone. On a real machine both take a few seconds.
$script:pauseWaitSeconds = 40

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

# Whether a process is the client itself. Its helpers (renderer, graphics, utility, crash handler) carry
# --type=<part> in their command line, and one of them can outlive the client that made it: found on a machine where
# three were left over from three earlier runs, days old, and the launcher took them for a client running on its own.
# A command line that cannot be read is taken for the client itself: not starting the collector is better than
# starting a second client.
function Test-ClientMainProcess {
    param($Process)
    $line = [string](Get-ConfigValue $Process 'CommandLine' '')
    if ([string]::IsNullOrEmpty($line)) { return $true }
    return ($line -notmatch '(?:^|\s)--type=')
}

# Whether a process of the client's image is a worker of the client. The client runs parts of itself as plain workers
# with its own program file: no --type= on the command line, and after the program file the script it runs, a word that
# ends in .js (found on a real machine: six such processes below one main process). The main process has switches there,
# or nothing.
function Test-ClientWorker {
    param($Process)
    $line = [string](Get-ConfigValue $Process 'CommandLine' '')
    if ([string]::IsNullOrEmpty($line)) { return $false }
    $rest = $line.Trim()
    if ($rest.StartsWith('"')) {
        $end = $rest.IndexOf('"', 1)
        if ($end -lt 0) { return $false }
        $rest = $rest.Substring($end + 1)
    } else {
        $space = $rest.IndexOf(' ')
        if ($space -lt 0) { return $false }
        $rest = $rest.Substring($space + 1)
    }
    return ($rest -match '(?:^|\s)(?:"[^"]*\.js"|\S*\.js)(?=\s|$)')
}

# The processes that are the client itself; empty where only helpers of an earlier client are left.
# A process of the image is the client itself when its command line has no --type=, when it is not a worker, and when
# no process of the image is its parent: everything below a main process is a helper or a worker of that main process,
# and a main process that is gone leaves its workers behind as if they were clients of their own.
function Get-ClientMainProcesses {
    param([string]$Image)
    if ([string]::IsNullOrEmpty($Image)) { return @() }
    $mine = @(Get-ProcessByImage -Image $Image)
    $ids = New-Object 'System.Collections.Generic.HashSet[int]'
    foreach ($one in $mine) { [void]$ids.Add([int](Get-ConfigValue $one 'ProcessId' 0)) }
    return @($mine | Where-Object {
        (Test-ClientMainProcess $_) -and (-not (Test-ClientWorker $_)) -and (-not ($ids.Contains([int](Get-ConfigValue $_ 'ParentProcessId' 0))))
    })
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
        # The date as the collector writes it too, whatever calendar the person's Windows shows (found in review on
        # 2026-12-28: with the Buddhist calendar of th-TH this wrote the year 2569, which the installer read as a note from the future).
        at = (Get-Date).ToString('yyyy-MM-ddTHH:mm:sszzz', [Globalization.CultureInfo]::InvariantCulture)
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
        $collectors = @(Get-CollectorProcess -SidecarPath $sidecar)
        # The client the collector started: its main process is the one the collector is the parent of.
        $started = @()
        if (-not [string]::IsNullOrWhiteSpace($clientExe)) {
            foreach ($one in $collectors) {
                $started += @(Get-ClientMainProcesses -Image $clientExe | Where-Object { [int](Get-ConfigValue $_ 'ParentProcessId' 0) -eq [int]$one.ProcessId })
            }
        }
        if ($collectors.Count -gt 0) {
            # The collector sees the marker, closes the client the way the client closes from its own menu, and ends.
            # It is given time for that; where it is still there, it is stopped.
            $deadline = (Get-Date).AddSeconds($script:pauseWaitSeconds)
            while (@(Get-CollectorProcess -SidecarPath $sidecar).Count -gt 0 -and (Get-Date) -lt $deadline) { & $script:LauncherApi.Wait 500 }
            foreach ($process in @(Get-CollectorProcess -SidecarPath $sidecar)) {
                # Never the client itself. It closes on its own once the collector is gone, and keeps its login.
                if (Test-SameFile ([string](Get-ConfigValue $process 'ExecutablePath' '')) $clientExe) { continue }
                try {
                    & $script:LauncherApi.StopProcess ([int]$process.ProcessId)
                    Write-Host '[qmx] the collector did not end by itself and was stopped.'
                } catch { Write-Host '[qmx] the collector process could not be stopped.' }
            }
            # A process that was ended is gone a moment later, not at once: it is given five seconds for that before
            # what is still there is taken for a collector that goes on capturing (the pause did not hold, and the code
            # (2) says so). Found in review on 2026-12-28.
            $gone = (Get-Date).AddSeconds(5)
            while (@(Get-CollectorProcess -SidecarPath $sidecar).Count -gt 0 -and (Get-Date) -lt $gone) { & $script:LauncherApi.Wait 500 }
            if (@(Get-CollectorProcess -SidecarPath $sidecar).Count -gt 0) {
                Write-Host '[qmx] the collector is still running: the capture is not paused.'
                return 2
            }
            if ($started.Count -gt 0) {
                # The client exits by itself once the collector is gone. It is given time for that.
                $deadline = (Get-Date).AddSeconds($script:pauseWaitSeconds)
                while (@(Get-ClientMainProcesses -Image $clientExe).Count -gt 0 -and (Get-Date) -lt $deadline) { & $script:LauncherApi.Wait 500 }
                # What the instance left behind (a crash handler and renderers were found days old on a real machine).
                foreach ($one in $started) { & $script:LauncherApi.EndLeftovers ([int](Get-ConfigValue $one 'ProcessId' 0)) $clientExe }
            }
        }
        Write-CollectorStatus -ArchiveDir $archiveDir -State 'paused' -ClientVersion (Get-ClientFileVersion -Path $clientExe)
        # The client the collector started may still be open: it did not close by itself, or the machine is slow. The
        # capture is paused all the same (the collector is gone and the marker is there); the code (3) and the line say
        # that its window is still there, so that nobody is told it closed.
        if ($started.Count -gt 0 -and @(Get-ClientMainProcesses -Image $clientExe).Count -gt 0) {
            Write-Host '[qmx] capture is paused, but the client window is still open: it did not close by itself.'
            return 3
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
    $clientRunning = @(Get-ClientMainProcesses -Image $clientExe).Count -gt 0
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
