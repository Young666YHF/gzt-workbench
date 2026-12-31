<#
.SYNOPSIS
    Compatibility shim for earlier callers (0.1.1 -> 0.2.0 upgrade).
.DESCRIPTION
    Starting with 0.2.0, the QMX collector reads local databases read-only on a scheduled task and
    never launches, hijacks, pauses or closes the chat client. This file remains only so an update
    from 0.1.1 (whose update script invokes launcher.ps1 -Resume at the end) or a manual -Status
    check succeeds cleanly without touching any client process.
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

$script:LauncherDir = $PSScriptRoot
$script:LauncherRoot = (Resolve-Path -LiteralPath (Join-Path $script:LauncherDir '..\..')).Path
$script:Utf8 = New-Object System.Text.UTF8Encoding($false)

try { if ([Console]::IsOutputRedirected) { [Console]::OutputEncoding = $script:Utf8 } } catch {}

function Resolve-ArchiveDir {
    $fallback = Join-Path $script:LauncherDir 'archive'
    $cfgPath = $Config
    if ([string]::IsNullOrWhiteSpace($cfgPath)) { $cfgPath = Join-Path $script:LauncherDir 'config.json' }
    if (Test-Path -LiteralPath $cfgPath -PathType Leaf) {
        try {
            $cfg = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($null -ne $cfg -and $null -ne $cfg.PSObject.Properties['archiveDir'] -and -not [string]::IsNullOrWhiteSpace([string]$cfg.archiveDir)) {
                $val = [string]$cfg.archiveDir
                if ([IO.Path]::IsPathRooted($val)) { return [IO.Path]::GetFullPath($val) }
                return [IO.Path]::GetFullPath((Join-Path $script:LauncherDir $val))
            }
        } catch {}
    }
    return $fallback
}

function Invoke-LauncherShim {
    $archiveDir = Resolve-ArchiveDir
    $statusFile = Join-Path $archiveDir 'collector-status.json'
    $pausedFile = Join-Path $archiveDir 'collector-state.paused'
    $resumedFile = Join-Path $archiveDir 'collector-state.resumed'

    if ($Status) {
        if (Test-Path -LiteralPath $statusFile -PathType Leaf) {
            [Console]::Out.Write([IO.File]::ReadAllText($statusFile, [Text.Encoding]::UTF8))
        } else {
            [Console]::Out.WriteLine('none')
        }
        return 0
    }
    if ($Pause) {
        Write-Host '[qmx] the collector no longer manages the client process; disable GztQmxArchive to stop syncing.'
        return 0
    }
    if ($Resume) {
        if (Test-Path -LiteralPath $pausedFile -PathType Leaf) {
            try {
                if ([IO.File]::Exists($resumedFile)) { [IO.File]::Replace($pausedFile, $resumedFile, [NullString]::Value) }
                else { [IO.File]::Move($pausedFile, $resumedFile) }
            } catch {}
        }
        $python = Join-Path $script:LauncherRoot 'runtime\python\python.exe'
        $syncScript = Join-Path $script:LauncherDir 'archiver\sync.py'
        if ((Test-Path -LiteralPath $python -PathType Leaf) -and (Test-Path -LiteralPath $syncScript -PathType Leaf)) {
            $null = & $python -X utf8 $syncScript 2>&1
        }
        Write-Host '[qmx] local-DB collector is ready.'
        return 0
    }
    Write-Host '[qmx] the collector reads local databases directly; start the chat client normally.'
    return 0
}

if ($MyInvocation.InvocationName -ne '.') {
    try {
        exit (Invoke-LauncherShim)
    } catch {
        try { Write-Host ('[qmx] launcher shim stopped: ' + $_.Exception.Message) } catch {}
        exit 1
    }
}
