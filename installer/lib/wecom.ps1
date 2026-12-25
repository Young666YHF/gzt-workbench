# Connecting the WeCom channel: the task of its collector is registered, the collector is run once by hand, and what
# it wrote of that run decides whether the channel is switched on.
#
# What the collector prints is never shown: on success it names the account, on failure it prints a traceback with
# the paths of this machine. Its output goes into a file (.gzt-setup\wecom-run.log), and the facts come from the note
# it writes beside its archive (collectors\wecom\archive\collector-status.json), which has none of either.
#
# ASCII only: Windows PowerShell 5.1 misreads BOM-less files with non-ASCII text.

# How long the one run by hand may take before it is given up on.
$script:wecomRunSeconds = 600

# Where the collector of WeCom keeps its archive when it is run without a folder of its own.
function Get-WecomArchiveFolder {
    return (Join-Path $script:Root 'collectors\wecom\archive')
}

# The note of the collector, when it was written by the run that was just made: a note of a run before says nothing
# of this one (the collector may have been ended before it could write). Answers nothing where there is none.
function Read-WecomNote {
    param([DateTime]$NotBefore)
    $note = Read-JsonFile (Join-Path (Get-WecomArchiveFolder) 'collector-status.json')
    if ($null -eq $note) { return $null }
    $written = [DateTimeOffset]::MinValue
    $at = [string](Get-Field $note 'at')
    if ($at -ne '') {
        try { $written = [DateTimeOffset]::Parse($at, [Globalization.CultureInfo]::InvariantCulture) } catch { return $null }
    } else {
        return $null
    }
    # The clocks are the same; a second or two of room is for the rounding of a note to whole seconds.
    if ($written -lt $NotBefore.AddSeconds(-5)) { return $null }
    return $note
}

function Invoke-StepWecom {
    # Whether the task was there before this step: a channel that could not be connected leaves no recurring task behind.
    $name = Get-TaskName 'wecom'
    $hadTask = ((Get-TaskState $name) -ne 'absent')
    $answer = Invoke-StepWecomOnce
    if ($answer.Status -eq 'fail' -and -not $hadTask -and ((Get-TaskState $name) -ne 'absent')) {
        $register = Join-Path $script:Root 'collectors\wecom\register-task.ps1'
        $null = Invoke-Program -File 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $register, '-Action', 'uninstall', '-TaskName', $name) -Directory $script:Root -Encoding oem
        $answer = Fail ($answer.Message + ' ' + (Msg 'wecom.task.removed'))
    }
    return $answer
}

function Invoke-StepWecomOnce {
    $root = $script:Root
    $python = Get-PythonCommand -Root $root
    $pythonw = Join-Path $root 'runtime\python\pythonw.exe'
    $collector = Join-Path $root 'collectors\wecom\wxwork_archive_sync.py'
    $register = Join-Path $root 'collectors\wecom\register-task.ps1'
    if (-not (Test-IsFile $python.Exe) -or -not (Test-IsFile $pythonw)) { return (Fail (Msg 'wecom.python.missing')) }
    if (-not (Test-IsFile $collector)) { return (Fail (Msg 'wecom.script.missing')) }
    if (-not (Test-IsFile $register)) { return (Fail (Msg 'check.file.missing' 'collectors\wecom\register-task.ps1')) }

    # 1. The task, every 15 minutes.
    $name = Get-TaskName 'wecom'
    if ((Get-TaskState $name) -ne 'absent') { Say (Msg 'wecom.task.already' $name) }
    $run = Invoke-Program -File 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $register, '-Action', 'install', '-PythonW', $pythonw, '-TaskName', $name) -Directory $root -Encoding oem
    if ($run.Code -ne 0) { return (Fail (Msg 'wecom.register.failed' $name (Get-LastLine $run.Text))) }
    Say (Msg 'wecom.task.registered' $name)

    # 2. Once by hand, from the root, with what it prints kept in a file and never shown.
    Say (Msg 'wecom.running')
    $began = Get-Date
    $log = Join-Path $root '.gzt-setup\wecom-run.log'
    $arguments = @($python.Flags) + @($collector, '--verbose')
    $run = Invoke-Program -File $python.Exe -ArgumentList $arguments -Directory $root -LogFile $log -TimeoutSeconds $script:wecomRunSeconds
    if ($run.TimedOut) { return (Fail (Msg 'wecom.timed.out')) }
    if ($run.Code -eq -1) { return (Fail (Msg 'wecom.not.run' (Get-LastLine $run.Text))) }

    # 3. What it wrote of this run.
    $note = Read-WecomNote -NotBefore $began
    if ($null -eq $note) { return (Fail (Msg 'wecom.no.status')) }
    $state = [string](Get-Field $note 'state')
    $reason = [string](Get-Field $note 'reason')
    if ($state -eq 'ok') {
        $node = Get-NodeExe
        if (-not $node) { return (Fail (Msg 'node.missing')) }
        $written = Set-Setting -Node $node -Key 'wecom.enabled' -Value 'true' -Json
        if ($written.Code -ne 0) { return (Fail (Msg 'wecom.enable.failed' (Get-LastLine $written.Text))) }
        $restart = Restart-WorkbenchIfRunning
        if ($null -ne $restart.Answer) { return (Fail (Msg 'wecom.restart.failed' $restart.Answer.Message)) }
        $after = Msg 'wecom.ok.next'
        if ($restart.Ran) { $after = Msg 'wecom.ok.restarted' }
        return (Ok (Msg 'wecom.ok' $after) 'autostart')
    }
    if ($state -eq 'error') { return (Fail (Msg 'wecom.error' $reason)) }
    # The words of a client version the collector cannot read are passed on as they are.
    if ($reason.Contains((Msg 'wecom.unsupported'))) { return (Fail $reason) }
    if ($state -eq 'waiting_client' -or $state -eq 'no_account' -or $state -eq 'key_not_found') { return (NeedsUser (Msg 'wecom.waiting' $reason)) }
    return (Fail (Msg 'wecom.unknown.state' $state $reason))
}
