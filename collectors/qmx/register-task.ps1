<#
.SYNOPSIS
    Installs, removes or reports the two scheduled tasks of the chat capture collector.
.DESCRIPTION
    GztQmxArchive   every minute: the archive script reads what the collector wrote.
    GztQmxWatchdog  every 5 minutes: the launcher looks after the collector.
    Both run in the interactive session of the current user, with limited rights, without
    battery limits, and never two instances at a time.
.PARAMETER Action
    install, uninstall or status.
.PARAMETER PythonW
    pythonw.exe of the installed runtime. Default: runtime\python\pythonw.exe under the root.
.PARAMETER Node
    node.exe of the installed runtime. Default: runtime\node\node.exe under the root. When it
    is elsewhere and config\node.txt does not exist yet, it is written there, because that is
    the first place the launcher looks.
.PARAMETER Root
    The installation root. Default: two levels above this script.
.PARAMETER TaskSuffix
    What is appended to the names of both tasks (GztQmxArchive and GztQmxWatchdog): letters, digits,
    underscore, dot and dash, 64 characters at most. A second installation beside the first gives its
    own, so that each reaches its own tasks and never the other's. Default: nothing.
#>
param(
    [ValidateSet('install', 'uninstall', 'status')][string]$Action = 'status',
    [string]$PythonW,
    [string]$Node,
    [string]$Root,
    [string]$TaskSuffix = ''
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

# When this file is dot-sourced (by tests) only the functions are loaded.
$script:TaskFolder = $PSScriptRoot
$script:TaskNames = @('GztQmxArchive', 'GztQmxWatchdog')
$script:Suffix = ''
$script:Utf8 = New-Object System.Text.UTF8Encoding($false)

# Every call that changes or asks the Task Scheduler goes through this table. A test replaces
# the entries after loading this file; no cmdlet is ever shadowed by a function, so a test can
# never reach the real Task Scheduler.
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
}

function Test-SameFile {
    param([string]$Left, [string]$Right)
    if ([string]::IsNullOrEmpty($Left) -or [string]::IsNullOrEmpty($Right)) { return $false }
    try {
        return [string]::Equals([System.IO.Path]::GetFullPath($Left), [System.IO.Path]::GetFullPath($Right), [System.StringComparison]::OrdinalIgnoreCase)
    } catch { return $false }
}

# The name of a task as the Task Scheduler knows it: the name of this collector's task with the suffix after it.
function Get-TaskFullName {
    param([string]$Base)
    return ($Base + $script:Suffix)
}

function Show-Tasks {
    foreach ($base in $script:TaskNames) {
        $name = Get-TaskFullName $base
        $task = & $script:TaskApi.Get $name
        if ($null -eq $task) { Write-Host ('[qmx] scheduled task ' + $name + ': NOT INSTALLED'); continue }
        $info = & $script:TaskApi.Info $name
        $action = @($task.Actions)[0]
        Write-Host ('[qmx] scheduled task ' + $name + ': ' + $task.State + ', ' + $action.Execute + ' ' + $action.Arguments + ', last run ' + $info.LastRunTime + ', result ' + $info.LastTaskResult)
    }
}

function Install-Tasks {
    param([string]$PythonW, [string]$Node, [string]$Root)
    foreach ($file in @($PythonW, $Node)) {
        if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { Write-Host ('[qmx] not found: ' + $file); return 1 }
    }
    $syncScript = Join-Path $script:TaskFolder 'archiver\sync.py'
    $config = Join-Path $script:TaskFolder 'config.json'
    $starter = Join-Path $script:TaskFolder 'start-hidden.vbs'
    foreach ($file in @($syncScript, $config, $starter)) {
        if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { Write-Host ('[qmx] missing: ' + $file); return 1 }
    }
    # Without a local credential the collector cannot start, so the tasks would only fail.
    $ready = $false
    try {
        $cfg = Get-Content -LiteralPath $config -Raw -Encoding UTF8 | ConvertFrom-Json
        $ready = ([string]$cfg.token -match '^[A-Za-z0-9_-]{43}$')
    } catch { $ready = $false }
    if (-not $ready) { Write-Host '[qmx] the collector config has no local credential yet; run provision.js first.'; return 1 }

    # The launcher looks for Node in config\node.txt first.
    $nodeNote = Join-Path $Root 'config\node.txt'
    if (-not (Test-Path -LiteralPath $nodeNote -PathType Leaf) -and -not (Test-SameFile $Node (Join-Path $Root 'runtime\node\node.exe'))) {
        $configFolder = Split-Path -Parent $nodeNote
        if (-not (Test-Path -LiteralPath $configFolder -PathType Container)) { [void](New-Item -ItemType Directory -Path $configFolder -Force) }
        [System.IO.File]::WriteAllText($nodeNote, $Node + [char]10, $script:Utf8)
        Write-Host '[qmx] config\node.txt now names the Node to use.'
    }

    $principal = New-ScheduledTaskPrincipal -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
    $definitions = @(
        @{
            Name = (Get-TaskFullName 'GztQmxArchive'); Minutes = 1; LimitMinutes = 10; Execute = $PythonW
            Arguments = ('-X utf8 "{0}" --config "{1}"' -f $syncScript, $config)
            WorkingDirectory = (Split-Path -Parent $syncScript)
            Description = 'Reads what the chat capture collector wrote into the local archive, every minute.'
        },
        @{
            Name = (Get-TaskFullName 'GztQmxWatchdog'); Minutes = 5; LimitMinutes = 5; Execute = 'wscript.exe'
            Arguments = ('"{0}"' -f $starter)
            WorkingDirectory = $script:TaskFolder
            Description = 'Looks every five minutes after the chat capture collector and starts it through its launcher when needed.'
        }
    )
    foreach ($definition in $definitions) {
        $trigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(1)) -RepetitionInterval (New-TimeSpan -Minutes $definition.Minutes) -RepetitionDuration (New-TimeSpan -Days 3650)
        $action = New-ScheduledTaskAction -Execute $definition.Execute -Argument $definition.Arguments -WorkingDirectory $definition.WorkingDirectory
        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes $definition.LimitMinutes)
        & $script:TaskApi.Register $definition.Name $action $trigger $settings $principal $definition.Description
        Write-Host ('[qmx] installed scheduled task ' + $definition.Name + ' (every ' + $definition.Minutes + ' minute' + $(if ($definition.Minutes -eq 1) { '' } else { 's' }) + ').')
    }
    Show-Tasks
    return 0
}

function Uninstall-Tasks {
    foreach ($base in $script:TaskNames) {
        $name = Get-TaskFullName $base
        if ($null -eq (& $script:TaskApi.Get $name)) {
            Write-Host ('[qmx] scheduled task ' + $name + ' was not installed.')
            continue
        }
        & $script:TaskApi.Unregister $name
        Write-Host ('[qmx] removed scheduled task ' + $name + '.')
    }
    return 0
}

function Invoke-TaskSetup {
    if ([string]::IsNullOrWhiteSpace($Root)) { $Root = (Resolve-Path -LiteralPath (Join-Path $script:TaskFolder '..\..')).Path }
    if ([string]::IsNullOrWhiteSpace($PythonW)) { $PythonW = Join-Path $Root 'runtime\python\pythonw.exe' }
    if ([string]::IsNullOrWhiteSpace($Node)) { $Node = Join-Path $Root 'runtime\node\node.exe' }
    # Only what a task name can hold, and what another script that passes it on can carry as one word.
    if ($TaskSuffix -notmatch '^[A-Za-z0-9_.-]{0,64}$') {
        Write-Host '[qmx] the task suffix may hold letters, digits, underscore, dot and dash only, 64 characters at most; nothing was done.'
        return 1
    }
    $script:Suffix = $TaskSuffix
    switch ($Action) {
        'install' { return (Install-Tasks -PythonW $PythonW -Node $Node -Root $Root) }
        'uninstall' { return (Uninstall-Tasks) }
        'status' { Show-Tasks; return 0 }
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
