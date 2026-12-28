# The steps that have to do with the workbench running: starting it, starting it again (after a setting of it
# changed), stopping it, and taking the tasks away. The processes that are ended are this root's own, and no other.
#
# ASCII only: Windows PowerShell 5.1 misreads BOM-less files with non-ASCII text.

# What the watchdog wrote last, for a sentence; what the script itself wrote where the watchdog wrote nothing.
function Get-WatchdogLine {
    param([string]$Fallback)
    $tail = @(Get-FileTail -Path (Join-Path $script:Root 'logs\watchdog.log') -Count 1 -Width 300)
    if ($tail.Length -gt 0 -and $tail[0] -ne '') { return $tail[0] }
    $last = Get-LastLine $Fallback
    if ($last -ne '') { return $last }
    return (Msg 'watchdog.nothing')
}

# Starts the workbench through its watchdog and looks whether it answers.
function Start-Workbench {
    $run = Invoke-WorkbenchScript -RelativePath 'scripts\ensure.ps1'
    if ($run.Code -ne 0) { return (Fail (Msg 'start.failed' (Get-WatchdogLine $run.Text))) }
    $port = Get-PortNumber
    if (-not (Test-Health $port)) { return (Fail (Msg 'start.not.healthy' $port)) }
    return $null
}

# A setting of the workbench is read when it starts. Where the workbench is running, it is stopped and started again
# so that the setting takes effect; where it is not, nothing is started.
# Answers @{ Ran = <whether it was running and so started again>; Answer = <a failure, or nothing> }.
function Restart-WorkbenchIfRunning {
    $running = @(@(Get-OwnWorkbenchProcess) | Where-Object { $null -ne $_ }).Count -gt 0
    if (-not $running) { return @{ Ran = $false; Answer = $null } }
    Say (Msg 'restart.restarting')
    $null = Stop-Workbench
    $answer = Start-Workbench
    return @{ Ran = $true; Answer = $answer }
}

# ---------------------------------------------------------------- start

function Invoke-StepStart {
    $set = $false
    try { $set = Test-PassphraseSet }
    catch { return (Fail (Msg 'signin.db.failed' (Get-ErrorText $_))) }
    if (-not $set) { return (Fail (Msg 'start.no.passphrase')) }
    # After a stop the task is disabled: starting the workbench by hand is also asking for it to keep running.
    $name = Get-TaskName 'workbench'
    if ((Get-TaskState $name) -eq 'disabled') {
        Enable-Task $name
        Say (Msg 'start.task.enabled' $name)
    }
    Say (Msg 'start.starting')
    $notHealthy = Start-Workbench
    if ($null -ne $notHealthy) { return $notHealthy }
    $port = Get-PortNumber
    Open-WorkbenchPage ('http://127.0.0.1:' + $port + '/')
    $message = Msg 'start.ok' $port
    # With -WithQmx the capture of the chat client's channel is started again after the workbench (it was stopped
    # together with it). Where that is for the person to do, the workbench is running all the same, and it is said.
    if ($WithQmx) {
        $qmx = Invoke-StartQmx
        if ($qmx.Status -ne 'ok') { return (New-Result $qmx.Status ((Msg 'start.qmx.not.resumed') + ' ' + $qmx.Message) '') }
        $message = $message + ' ' + (Msg 'start.qmx.resumed')
    }
    return (Ok $message 'mail')
}

# ---------------------------------------------------------------- stop and uninstall

# Disables the tasks named, where they are: the workbench's and the WeCom collector's unless others are named.
# Answers how many were (Count), and the first that could not be (Failure, or nothing).
function Disable-Tasks {
    param([string[]]$Which = @('workbench', 'wecom'))
    $count = 0
    foreach ($one in $Which) {
        $name = Get-TaskName $one
        if ((Get-TaskState $name) -eq 'absent') { continue }
        try {
            Disable-Task $name
            $count++
            Say (Msg 'stop.task.disabled' $name)
        } catch {
            return @{ Count = $count; Failure = (Fail (Msg 'stop.failed' $name (Get-ErrorText $_))) }
        }
    }
    return @{ Count = $count; Failure = $null }
}

function Invoke-StepStop {
    $done = Disable-Tasks
    if ($null -ne $done.Failure) { return $done.Failure }
    $null = Stop-Workbench
    $null = Stop-Collector
    $extra = ''
    if ($WithQmx) {
        # The capture of the chat client's channel is paused through its own launcher: the collector ends and closes
        # the client, which keeps its login. What the answer says of the tasks is what happened to them, and what became
        # of the client is said as it is: closed, still open, or never touched because nothing was capturing.
        $qmx = Invoke-StopQmx
        if ($null -ne $qmx.Failure) { return $qmx.Failure }
        $extra = ' ' + (Get-QmxPauseSentence -Step 'stop')
    } elseif (@(Get-OwnQmxCollectorProcess).Count -gt 0) {
        # Nothing was asked of the chat client's channel; that it goes on capturing is said, whatever the setting says
        # (the collector may run while the channel is not switched on yet).
        $extra = ' ' + (Msg 'stop.qmx.kept')
    } elseif (Test-QmxTaskThere) {
        # Its tasks are there and nothing captures now. Both disabled: the capture is paused, as a stop with the switch
        # leaves it. At least one enabled: the watchdog starts the capture again within five minutes, and the client's
        # window with it (found in review on 2026-12-28, a second time).
        if (Test-QmxTasksDisabled) {
            $extra = ' ' + (Msg 'stop.qmx.paused.tasks')
        } else {
            $extra = ' ' + (Msg 'stop.qmx.left')
        }
    }
    # What the answer says of the tasks is what happened to them: none was disabled where none is registered.
    if ($done.Count -eq 0) { return (Ok ((Msg 'stop.ok.no.tasks') + $extra) '') }
    return (Ok ((Msg 'stop.ok') + $extra) '')
}

function Invoke-StepUninstall {
    $root = $script:Root
    $registered = 0
    foreach ($which in @('workbench', 'wecom')) {
        $name = Get-TaskName $which
        if ((Get-TaskState $name) -ne 'absent') { $registered++ }
    }
    $name = Get-TaskName 'workbench'
    $run = Invoke-WorkbenchScript -RelativePath 'scripts\register-tasks.ps1' -ArgumentList @('-Action', 'uninstall', '-TaskName', $name)
    if ($run.Code -ne 0) { return (Fail (Msg 'uninstall.failed' $name (Get-LastLine $run.Text))) }
    $name = Get-TaskName 'wecom'
    $register = Join-Path $root 'collectors\wecom\register-task.ps1'
    if (-not (Test-IsFile $register)) { return (Fail (Msg 'check.file.missing' 'collectors\wecom\register-task.ps1')) }
    $run = Invoke-Program -File 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $register, '-Action', 'uninstall', '-TaskName', $name) -Directory $root -Encoding oem
    if ($run.Code -ne 0) { return (Fail (Msg 'uninstall.failed' $name (Get-LastLine $run.Text))) }
    # The chat client's channel, where anything of it is there: its capture is paused first, so that the watchdog starts
    # nothing between the taking away of one task and of the other. A collector that runs with no task of it (what a
    # first run that failed in the middle can leave) is paused all the same (found in review on 2026-12-28).
    $extra = ''
    if (Test-QmxThere) {
        $paused = Pause-QmxCapture
        if ($null -ne $paused) { return $paused }
        if (Test-QmxTaskThere) {
            $name = Get-TaskName 'qmxArchive'
            $taken = Remove-QmxTasks
            if ($taken.Code -ne 0) { return (Fail (Msg 'uninstall.failed' $name (Get-LastLine $taken.Text))) }
            # What became of the client is said as it is, as by a stop.
            $extra = ' ' + (Get-QmxPauseSentence -Step 'uninstall')
        }
    }
    # What is still running is ended. Nothing else is removed: the program and the data stay where they are.
    $null = Stop-Workbench
    $null = Stop-Collector
    if ($registered -eq 0) { return (Ok ((Msg 'uninstall.ok.no.tasks') + $extra) '') }
    return (Ok ((Msg 'uninstall.ok') + $extra) '')
}
