<#
.SYNOPSIS
    Installs, removes, triggers or reports the scheduled task of the local-DB chat archive collector.
.DESCRIPTION
    GztQmxArchive   every IntervalMinutes (default: 1): reads the chat client's local databases
                    read-only into the local archive, silently with pythonw.exe.
    Runs in the interactive session of the current user, with limited rights, without battery limits,
    and never two instances at a time. Never starts, stops or touches the chat client process.
    When an earlier release left a legacy GztQmxWatchdog task behind, install and uninstall both
    remove that legacy task cleanly.
.PARAMETER Action
    install, uninstall, status or run-now.
.PARAMETER PythonW
    pythonw.exe of the installed runtime. Default: runtime\python\pythonw.exe under the root.
.PARAMETER Node
    Accepted for backward compatibility with earlier callers; not required by the local-DB collector.
.PARAMETER Root
    The installation root. Default: two levels above this script.
.PARAMETER TaskSuffix
    Suffix appended to the task name (letters, digits, underscore, dot and dash, 64 characters at most).
.PARAMETER IntervalMinutes
    How often the task runs, in minutes. Default: 1.
#>
param(
    [ValidateSet('install', 'uninstall', 'status', 'run-now')][string]$Action = 'status',
    [string]$PythonW,
    [string]$Node,
    [string]$Root,
    [string]$TaskSuffix = '',
    [int]$IntervalMinutes = 1
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

# When this file is dot-sourced (by tests) only the functions are loaded.
$script:TaskFolder = $PSScriptRoot
$script:TaskNameBase = 'GztQmxArchive'
$script:LegacyWatchdogBase = 'GztQmxWatchdog'
$script:Suffix = ''

# Every call that changes or asks the Task Scheduler goes through this table. A test replaces
# the entries after loading this file; no cmdlet is ever shadowed by a function.
$script:TaskApi = @{
    Register = {
        param([string]$TaskName, $Action, $Trigger, $Settings, $Principal, [string]$Description)
        Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Principal $Principal -Description $Description -Force | Out-Null
    }
    Unregister = {
        param([string]$TaskName)
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    }
    Get = {
        param([string]$TaskName)
        Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    }
    Info = {
        param([string]$TaskName)
        Get-ScheduledTaskInfo -TaskName $TaskName
    }
    Start = {
        param([string]$TaskName)
        Start-ScheduledTask -TaskName $TaskName
    }
}

function Get-TaskFullName {
    param([string]$Base)
    return ($Base + $script:Suffix)
}

function Remove-LegacyWatchdogIfPresent {
    $legacy = Get-TaskFullName $script:LegacyWatchdogBase
    if ($null -ne (& $script:TaskApi.Get $legacy)) {
        & $script:TaskApi.Unregister $legacy
        Write-Host ('[qmx] removed legacy scheduled task ' + $legacy + '.')
    }
}

function Show-Tasks {
    $name = Get-TaskFullName $script:TaskNameBase
    $task = & $script:TaskApi.Get $name
    if ($null -eq $task) {
        Write-Host ('[qmx] scheduled task ' + $name + ': NOT INSTALLED')
        return
    }
    $info = & $script:TaskApi.Info $name
    $action = @($task.Actions)[0]
    Write-Host ('[qmx] scheduled task ' + $name + ': ' + $task.State + ', ' + $action.Execute + ' ' + $action.Arguments + ', last run ' + $info.LastRunTime + ', result ' + $info.LastTaskResult)
}

function Install-Tasks {
    param([string]$PythonW, [int]$Interval)
    if ($Interval -lt 1 -or $Interval -gt 1440) {
        Write-Host '[qmx] IntervalMinutes must be between 1 and 1440.'
        return 1
    }
    if (-not (Test-Path -LiteralPath $PythonW -PathType Leaf)) {
        Write-Host ('[qmx] not found: ' + $PythonW)
        return 1
    }
    $syncScript = Join-Path $script:TaskFolder 'archiver\sync.py'
    if (-not (Test-Path -LiteralPath $syncScript -PathType Leaf)) {
        Write-Host ('[qmx] missing: ' + $syncScript)
        return 1
    }

    Remove-LegacyWatchdogIfPresent

    $name = Get-TaskFullName $script:TaskNameBase
    $principal = New-ScheduledTaskPrincipal -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
    $rep = New-TimeSpan -Minutes $Interval
    $dur = New-TimeSpan -Days 3650
    $trigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(1)) -RepetitionInterval $rep -RepetitionDuration $dur
    $action = New-ScheduledTaskAction -Execute $PythonW -Argument ('-X utf8 "{0}"' -f $syncScript) -WorkingDirectory (Split-Path -Parent $syncScript)
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
    $description = 'Reads the chat client local databases read-only into the local archive, silently.'

    & $script:TaskApi.Register $name $action $trigger $settings $principal $description
    Write-Host ('[qmx] installed scheduled task ' + $name + ' (every ' + $Interval + ' minute' + $(if ($Interval -eq 1) { '' } else { 's' }) + ').')
    Show-Tasks
    return 0
}

function Uninstall-Tasks {
    $name = Get-TaskFullName $script:TaskNameBase
    if ($null -eq (& $script:TaskApi.Get $name)) {
        Write-Host ('[qmx] scheduled task ' + $name + ' was not installed.')
    } else {
        & $script:TaskApi.Unregister $name
        Write-Host ('[qmx] removed scheduled task ' + $name + '.')
    }
    Remove-LegacyWatchdogIfPresent
    return 0
}

function Invoke-TaskSetup {
    if ([string]::IsNullOrWhiteSpace($Root)) { $Root = (Resolve-Path -LiteralPath (Join-Path $script:TaskFolder '..\..')).Path }
    if ([string]::IsNullOrWhiteSpace($PythonW)) { $PythonW = Join-Path $Root 'runtime\python\pythonw.exe' }
    if ($TaskSuffix -notmatch '^[A-Za-z0-9_.-]{0,64}$') {
        Write-Host '[qmx] the task suffix may hold letters, digits, underscore, dot and dash only, 64 characters at most; nothing was done.'
        return 1
    }
    $script:Suffix = $TaskSuffix
    switch ($Action) {
        'install' { return (Install-Tasks -PythonW $PythonW -Interval $IntervalMinutes) }
        'uninstall' { return (Uninstall-Tasks) }
        'status' { Show-Tasks; return 0 }
        'run-now' {
            $name = Get-TaskFullName $script:TaskNameBase
            if ($null -eq (& $script:TaskApi.Get $name)) {
                Write-Host ('[qmx] scheduled task ' + $name + ': NOT INSTALLED')
                return 1
            }
            & $script:TaskApi.Start $name
            Show-Tasks
            return 0
        }
    }
    return 1
}

if ($MyInvocation.InvocationName -ne '.') {
    try {
        exit (Invoke-TaskSetup)
    } catch {
        try { Write-Host ('[qmx] the task setup stopped: ' + $_.Exception.Message) } catch {}
        exit 1
    }
}
