<#
.SYNOPSIS
    Install, inspect, trigger, or uninstall the scheduled task that runs the WeCom archive collector.
.DESCRIPTION
    The task runs pythonw.exe silently (no console window) every IntervalMinutes minutes under the
    current interactive user logon session (the same session as the WeCom client; no admin rights
    needed), with battery restrictions disabled. The collector reads the client's memory read-only
    and keeps a local, user-only archive. See README.md next to this script.
.PARAMETER Action
    install | uninstall | status | run-now
.PARAMETER TaskName
    Name of the scheduled task. Default: GztWecomArchive.
.PARAMETER IntervalMinutes
    How often the task runs. Default: 15.
.PARAMETER PythonW
    Path of pythonw.exe. Default: runtime\python\pythonw.exe in the install root, which is two
    levels above this script.
.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File register-task.ps1 -Action status
.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File register-task.ps1 -Action install
.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File register-task.ps1 -Action run-now
.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File register-task.ps1 -Action uninstall
#>
param(
    [ValidateSet("install", "uninstall", "status", "run-now")]
    [string]$Action = "status",
    [string]$TaskName = "GztWecomArchive",
    [int]$IntervalMinutes = 15,
    [string]$PythonW = ""
)

$ErrorActionPreference = "Stop"

$ScriptPath = Join-Path $PSScriptRoot "wxwork_archive_sync.py"
if (-not $PythonW) {
    # <install root>\collectors\wecom\register-task.ps1 -> <install root>\runtime\python\pythonw.exe
    $InstallRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
    $PythonW = Join-Path $InstallRoot "runtime\python\pythonw.exe"
}

function Show-TaskStatus {
    $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $t) {
        Write-Output "Task '$TaskName': NOT INSTALLED"
        return
    }
    $info = Get-ScheduledTaskInfo -TaskName $TaskName
    Write-Output "TaskName       : $($t.TaskName)"
    Write-Output "State          : $($t.State)"
    Write-Output "LastRunTime    : $($info.LastRunTime)"
    Write-Output "LastTaskResult : $($info.LastTaskResult)"
    Write-Output "NextRunTime    : $($info.NextRunTime)"
    Write-Output "Action         : $($t.Actions[0].Execute) $($t.Actions[0].Arguments)"
    Write-Output "Batteries      : DisallowStartIfOnBatteries=$($t.Settings.DisallowStartIfOnBatteries), StopIfGoingOnBatteries=$($t.Settings.StopIfGoingOnBatteries)"
}

switch ($Action) {
    "install" {
        # Refuse before touching the task store.
        if (-not (Test-Path -LiteralPath $PythonW -PathType Leaf)) {
            throw "pythonw.exe not found at $PythonW"
        }
        if (-not (Test-Path -LiteralPath $ScriptPath -PathType Leaf)) {
            throw "sync script not found at $ScriptPath"
        }
        $act = New-ScheduledTaskAction -Execute $PythonW -Argument "-X utf8 `"$ScriptPath`"" -WorkingDirectory $PSScriptRoot

        # Two triggers: at logon and once a minute from now, both repeating every IntervalMinutes.
        $rep = New-TimeSpan -Minutes $IntervalMinutes
        $dur = New-TimeSpan -Days 3650
        $trigLogon = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
        $trigOnce  = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(1)) -RepetitionInterval $rep -RepetitionDuration $dur
        $trigLogon.Repetition = $trigOnce.Repetition

        $settings = New-ScheduledTaskSettingsSet `
            -AllowStartIfOnBatteries `
            -DontStopIfGoingOnBatteries `
            -StartWhenAvailable `
            -MultipleInstances IgnoreNew `
            -ExecutionTimeLimit (New-TimeSpan -Minutes 10)

        $principal = New-ScheduledTaskPrincipal `
            -UserId "$env:USERDOMAIN\$env:USERNAME" `
            -LogonType Interactive `
            -RunLevel Limited

        Register-ScheduledTask `
            -TaskName $TaskName `
            -Action $act `
            -Trigger @($trigLogon, $trigOnce) `
            -Settings $settings `
            -Principal $principal `
            -Description "Every ${IntervalMinutes} minutes, silently copies the logged-in WeCom user's local chat databases into the local archive. No window; stops itself after 10 minutes at most." `
            -Force | Out-Null

        Write-Output "Installed scheduled task '$TaskName' (every ${IntervalMinutes}m, silent pythonw, no battery limit)."
        Show-TaskStatus
    }
    "uninstall" {
        $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        if ($t) {
            Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
            Write-Output "Uninstalled scheduled task '$TaskName'."
        } else {
            Write-Output "Task '$TaskName' was not installed."
        }
    }
    "run-now" {
        $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        if (-not $t) {
            Write-Output "Task '$TaskName': NOT INSTALLED"
            break
        }
        Start-ScheduledTask -TaskName $TaskName
        Start-Sleep -Seconds 3
        Show-TaskStatus
    }
    "status" {
        Show-TaskStatus
    }
}
