<#
.SYNOPSIS
    Install, inspect or uninstall the GztWorkbench Windows Scheduled Task.
.DESCRIPTION
    The task keeps the gzt workbench running in the current interactive logon
    session, without admin rights:
      - at logon, after a 30 second delay, and
      - every 5 minutes from installation on.
    Each run starts scripts\start-hidden.vbs, which checks the health endpoint
    and starts the workbench only when it is not answering.
    Battery restrictions are off and there is no execution time limit.
.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\register-tasks.ps1 -Action install
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\register-tasks.ps1 -Action status
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\register-tasks.ps1 -Action uninstall
#>
param(
    [ValidateSet("install", "uninstall", "status")]
    [string]$Action = "status",
    [string]$TaskName = "GztWorkbench"
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$vbs = Join-Path $PSScriptRoot "start-hidden.vbs"
$user = "$env:USERDOMAIN\$env:USERNAME"

function Show-TaskStatus {
    $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $t) {
        Write-Output "Task '$TaskName': NOT INSTALLED"
        return
    }
    $info = Get-ScheduledTaskInfo -TaskName $TaskName
    Write-Output "TaskName            : $($t.TaskName)"
    Write-Output "State               : $($t.State)"
    Write-Output "LastRunTime         : $($info.LastRunTime)"
    Write-Output "LastTaskResult      : $($info.LastTaskResult)"
    Write-Output "NextRunTime         : $($info.NextRunTime)"
    Write-Output "Action              : $($t.Actions[0].Execute) $($t.Actions[0].Arguments)"
    Write-Output "ExecutionTimeLimit  : $($t.Settings.ExecutionTimeLimit)"
    Write-Output "MultipleInstances   : $($t.Settings.MultipleInstances)"
    Write-Output "Batteries           : DisallowStartIfOnBatteries=$($t.Settings.DisallowStartIfOnBatteries), StopIfGoingOnBatteries=$($t.Settings.StopIfGoingOnBatteries)"
    foreach ($trigger in $t.Triggers) {
        Write-Output "Trigger             : $($trigger.CimClass.CimClassName) Delay=$($trigger.Delay) Interval=$($trigger.Repetition.Interval)"
    }
}

switch ($Action) {
    "install" {
        if (-not (Test-Path -LiteralPath $vbs)) {
            throw "start-hidden.vbs not found at $vbs"
        }
        $act = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$vbs`"" -WorkingDirectory $root

        # At logon: once, 30 seconds later.
        $triggerLogon = New-ScheduledTaskTrigger -AtLogOn -User $user
        $triggerLogon.Delay = "PT30S"
        # Every 5 minutes from now on, so the watch also runs in a session that
        # was already logged on when the task was installed.
        $triggerOnce = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(1)) `
            -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 3650)

        # ExecutionTimeLimit zero means no limit. The default limit would end
        # the task every few days.
        $settings = New-ScheduledTaskSettingsSet `
            -AllowStartIfOnBatteries `
            -DontStopIfGoingOnBatteries `
            -StartWhenAvailable `
            -MultipleInstances IgnoreNew `
            -ExecutionTimeLimit ([TimeSpan]::Zero)

        $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited

        Register-ScheduledTask -TaskName $TaskName -Action $act -Trigger @($triggerLogon, $triggerOnce) `
            -Settings $settings -Principal $principal `
            -Description "gzt workbench: start at logon and keep it running (health check every 5 minutes)." `
            -Force | Out-Null

        Write-Output "Installed scheduled task '$TaskName'."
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
    "status" {
        Show-TaskStatus
    }
}
