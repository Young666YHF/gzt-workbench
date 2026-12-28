# Connecting the chat client's channel (qmx): its two tasks are registered, its collector is started through its own
# launcher, and what the collector says of itself decides whether the channel is switched on. The same launcher pauses
# the capture and starts it again, which is what stop, start and uninstall do with this channel.
#
# The collector is not a program that runs once. It is started by its launcher, it starts the client with a debugging
# pipe and holds the other end, and it keeps running: the client of this channel is started by the collector, and it
# exits when the collector ends. Three things follow from that, and the sentences say them to the person:
#   - the client must not be running on its own when the collector is to start; the launcher starts nothing then and
#     says so (not_managed);
#   - pausing the capture (launcher.ps1 -Pause) closes the client; the login stays;
#   - where the version of the client is not one the collector can read, the launcher opens the client without capture.
# What the collector writes of itself is collector-status.json in the folder of its archive (state, reason, at): no
# account, no message. Its config file holds a local credential: two fields of it are read here (the folder of the
# archive, the port) and nothing of it is ever shown.
#
# ASCII only: Windows PowerShell 5.1 misreads BOM-less files with non-ASCII text.

# How long the collector is given to say of itself whether it captures, in seconds. It writes its note every 30
# seconds; where nobody is logged in yet the person may be logging in in the window that just opened.
$script:qmxWaitSeconds = 120
# How old a note may be that is taken as what a running collector says now.
$script:qmxNoteSeconds = 120
# How long the launcher may take: at a pause it waits for the collector and the client to end by themselves.
$script:qmxLauncherSeconds = 180
# What became of the client at the last pause: see Pause-QmxCapture.
$script:qmxPause = 'paused'

function Get-QmxFolder {
    return (Join-Path $script:Root 'collectors\qmx')
}

function Get-QmxConfigPath {
    return (Join-Path (Get-QmxFolder) 'config.json')
}

# A field of the collector's config, or nothing where there is no config or no such field.
function Get-QmxConfigField {
    param([Parameter(Mandatory = $true)][string]$Name)
    return (Get-Field (Read-JsonFile (Get-QmxConfigPath)) $Name)
}

function Test-QmxEnabled {
    return ((Get-Field (Get-Field (Get-Settings) 'qmx') 'enabled') -eq $true)
}

# Whether anything of the chat client's channel is there on this root: one of its tasks, or its collector running.
# That, and not the setting, is what -WithQmx goes by (found in review on 2026-12-28: after a first run that waits for
# the person to log in, the tasks are there and the collector runs, and the channel is not switched on yet).
function Test-QmxThere {
    if (Test-QmxTaskThere) { return $true }
    return (@(Get-OwnQmxCollectorProcess).Count -gt 0)
}

# Whether both tasks of the chat client's channel are disabled: what a stop with -WithQmx leaves, and what a plain stop
# then says of the channel (found in review on 2026-12-28, a second time: it said the two tasks were still on).
function Test-QmxTasksDisabled {
    foreach ($which in @('qmxArchive', 'qmxWatchdog')) {
        if ((Get-TaskState (Get-TaskName $which)) -ne 'disabled') { return $false }
    }
    return $true
}

# Whether the collector of the chat client's channel was provisioned less than three minutes ago. Its archive is made
# by its task, which runs a minute after the step registered it: right after that step there may be none yet. Only while
# that task is enabled: a disabled task makes nothing (found in review on 2026-12-28, a second time).
function Test-QmxJustProvisioned {
    $config = Get-QmxConfigPath
    if (-not (Test-IsFile $config)) { return $false }
    $state = Get-TaskState (Get-TaskName 'qmxArchive')
    if ($state -eq 'absent' -or $state -eq 'disabled') { return $false }
    try {
        $minutes = ((Get-Date) - (Get-Item -LiteralPath $config).LastWriteTime).TotalMinutes
        return ($minutes -ge 0 -and $minutes -lt 3)
    } catch { return $false }
}

# The folder of the archive as the collector's config names it (a relative path is relative to the collector's folder),
# and the collector's own default where it names none.
function Get-QmxArchiveFolder {
    $named = [string](Get-QmxConfigField 'archiveDir')
    if ($named.Trim() -eq '') { return (Join-Path (Get-QmxFolder) 'archive') }
    if ([IO.Path]::IsPathRooted($named)) { return [IO.Path]::GetFullPath($named) }
    return [IO.Path]::GetFullPath((Join-Path (Get-QmxFolder) $named))
}

# The note of the collector when it was written not before $NotBefore: a note of before says nothing of now.
# Answers nothing where there is none that can be read.
function Read-QmxNote {
    param([DateTime]$NotBefore)
    $note = Read-JsonFile (Join-Path (Get-QmxArchiveFolder) 'collector-status.json')
    if ($null -eq $note) { return $null }
    $at = [string](Get-Field $note 'at')
    if ($at -eq '') { return $null }
    $written = [DateTimeOffset]::MinValue
    try { $written = [DateTimeOffset]::Parse($at, [Globalization.CultureInfo]::InvariantCulture) } catch { return $null }
    # The clocks are the same; one second of room is for the rounding of a note to whole seconds, and no more: the note
    # that says "paused" is the launcher's, written when the capture was paused, and a stop followed at once by a start
    # must not take it for what the collector says now. A note dated ahead of now says nothing of now either (the clock
    # was set back; found in review on 2026-12-28).
    if ($written -lt $NotBefore.AddSeconds(-1) -or $written -gt (Get-Date).AddSeconds(5)) { return $null }
    return $note
}

# The collector's launcher with the switches given. What it wrote is kept, and shown only as a last line where it failed.
function Invoke-QmxLauncher {
    param([string[]]$Switches = @())
    $launcher = Join-Path (Get-QmxFolder) 'launcher.ps1'
    return (Invoke-Program -File 'powershell.exe' -ArgumentList (@('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $launcher) + $Switches) -Directory $script:Root -Encoding oem -TimeoutSeconds $script:qmxLauncherSeconds)
}

# What the collector says of itself from now on: the first note written since $NotBefore that is neither "nobody is
# logged in yet" nor "paused", or the note there is when the time ran out (the person may still be logging in), or
# nothing where none came. A note that says "paused" is never the collector's answer to a start: the launcher writes it
# when the capture was paused (found in review on 2026-12-28: read right after a resume, before the collector that was
# started had written its own, it made the start fail).
function Wait-QmxNote {
    param([DateTime]$NotBefore)
    $deadline = (Get-Date).AddSeconds($script:qmxWaitSeconds)
    while ($true) {
        $note = Read-QmxNote -NotBefore $NotBefore
        $state = ''
        if ($null -ne $note) { $state = [string](Get-Field $note 'state') }
        if ($state -ne '' -and $state -ne 'waiting_login' -and $state -ne 'paused') { return $note }
        if ((Get-Date) -ge $deadline) { return $note }
        Start-Sleep -Seconds 2
    }
}

# The answer for a note of the collector, without what the step adds around it.
function Get-QmxAnswer {
    param($Note)
    if ($null -eq $Note) { return (Fail (Msg 'qmx.no.status')) }
    $state = [string](Get-Field $Note 'state')
    $reason = [string](Get-Field $Note 'reason')
    if ($state -eq 'ok') { return (Ok (Msg 'qmx.capturing') '') }
    if ($state -eq 'waiting_login') { return (NeedsUser (Msg 'qmx.waiting' $reason)) }
    # The words of a client version the collector cannot read are passed on as they are.
    if ($state -eq 'unsupported_version') { return (Fail (Msg 'qmx.unsupported' $reason)) }
    if ($state -eq 'not_managed') { return (NeedsUser (Msg 'qmx.client.running')) }
    return (Fail (Msg 'qmx.error' $state $reason))
}

# The port the local service of the collector listens on: nothing where the config names one that nothing else took
# meanwhile; the collector's default (17931) where that is free; another port, that nothing listens on, where both
# are taken. The collector takes one port of this machine's own, and another program may hold it.
function Get-QmxPort {
    $current = Get-QmxConfigField 'port'
    $number = 0
    if ($null -ne $current -and [int]::TryParse([string]$current, [Globalization.NumberStyles]::None, [Globalization.CultureInfo]::InvariantCulture, ([ref]$number)) -and $number -ge 1 -and $number -le 65535) {
        if (@(Get-PortOwner -Port $number).Count -eq 0) { return $null }
        Say (Msg 'qmx.port.taken' $number)
        return (Get-FreePortNumber)
    }
    if (@(Get-PortOwner -Port 17931).Count -eq 0) { return 17931 }
    Say (Msg 'qmx.port.taken' 17931)
    return (Get-FreePortNumber)
}

# The program file of the client as the command line names it: the file itself, the program a shortcut to it points
# to, or the one of that name in a folder. Answers the path, or nothing where it is not there.
function Resolve-QmxClientGiven {
    param([Parameter(Mandatory = $true)][AllowEmptyString()][string]$Given)
    $path = $Given.Trim().Trim('"')
    if ($path -eq '') { return '' }
    if (Test-IsFile $path) {
        # A shortcut, as "open file location" gives for an icon of the Start menu (found in review on 2026-12-28): what
        # is wanted is the program it points to, or the program of that name in the folder it points to. A shortcut to
        # nowhere, to what is not there, or to another shortcut names no client.
        if ([IO.Path]::GetExtension($path) -ieq '.lnk') {
            $target = Get-ShortcutTarget -Path $path
            if ($target -eq '' -or [IO.Path]::GetExtension($target) -ieq '.lnk') { return '' }
            if (Test-IsFolder $target) {
                $imageName = Get-ClientImageName 'qmx'
                $inside = Join-Path $target $imageName
                if ($imageName -eq '' -or -not (Test-IsFile $inside)) { return '' }
                return [IO.Path]::GetFullPath($inside)
            }
            if (-not (Test-IsFile $target)) { return '' }
            $path = $target
        }
        return [IO.Path]::GetFullPath($path)
    }
    if (Test-IsFolder $path) {
        $imageName = Get-ClientImageName 'qmx'
        $inside = Join-Path $path $imageName
        if ($imageName -ne '' -and (Test-IsFile $inside)) { return [IO.Path]::GetFullPath($inside) }
    }
    return ''
}

function Test-QmxTaskThere {
    foreach ($which in @('qmxArchive', 'qmxWatchdog')) {
        if ((Get-TaskState (Get-TaskName $which)) -ne 'absent') { return $true }
    }
    return $false
}

# Takes both tasks of the collector away through its own script. Answers what the program gave (Code, Text).
function Remove-QmxTasks {
    $register = Join-Path (Get-QmxFolder) 'register-task.ps1'
    return (Invoke-Program -File 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $register, '-Action', 'uninstall', '-TaskSuffix', $script:suffix) -Directory $script:Root -Encoding oem)
}

# Pauses the capture through the collector's own launcher: the collector closes the client and ends, and the client
# keeps its login. Answers a failure, or nothing. What became of the client is kept in $script:qmxPause, for the sentence
# of the step: 'paused' (the collector ran, and the client it started closed), 'paused.open' (the client did not close by
# itself: the capture is paused all the same, and the launcher ends with 3), 'not.captured' (nothing captured, and the
# client was left as it was). A collector that cannot be stopped ends the launcher with 2, and the pause has failed.
function Pause-QmxCapture {
    $launcher = Join-Path (Get-QmxFolder) 'launcher.ps1'
    if (-not (Test-IsFile $launcher)) { return (Fail (Msg 'check.file.missing' 'collectors\qmx\launcher.ps1')) }
    $ran = @(Get-OwnQmxCollectorProcess).Count -gt 0
    $run = Invoke-QmxLauncher -Switches @('-Pause')
    if ($run.TimedOut) { return (Fail (Msg 'qmx.launch.timed.out')) }
    if ($run.Code -eq 3) {
        $script:qmxPause = 'paused.open'
        Say (Msg 'qmx.paused.open')
        return $null
    }
    if ($run.Code -ne 0) { return (Fail (Msg 'qmx.launch.failed' (Get-LastLine $run.Text))) }
    $script:qmxPause = 'paused'
    if (-not $ran) {
        $script:qmxPause = 'not.captured'
        Say (Msg 'qmx.paused.not.captured')
    } else {
        Say (Msg 'qmx.paused')
    }
    return $null
}

# The sentence of the step ('stop' or 'uninstall') for what became of the client at the last pause (Pause-QmxCapture).
function Get-QmxPauseSentence {
    param([Parameter(Mandatory = $true)][ValidateSet('stop', 'uninstall')][string]$Step)
    $sentences = @{
        stop = @{ paused = (Msg 'stop.qmx.paused'); 'paused.open' = (Msg 'stop.qmx.paused.open'); 'not.captured' = (Msg 'stop.qmx.not.captured') }
        uninstall = @{ paused = (Msg 'uninstall.qmx'); 'paused.open' = (Msg 'uninstall.qmx.open'); 'not.captured' = (Msg 'uninstall.qmx.not.captured') }
    }
    return [string]($sentences[$Step][$script:qmxPause])
}

# Starts the capture again through the collector's own launcher, which starts the client, and waits for what the
# collector says of itself. Answers ok, needs_user or fail, in the words of the note.
function Resume-QmxCapture {
    $began = Get-Date
    $run = Invoke-QmxLauncher -Switches @('-Resume')
    if ($run.TimedOut) { return (Fail (Msg 'qmx.launch.timed.out')) }
    if ($run.Code -ne 0) { return (Fail (Msg 'qmx.launch.failed' (Get-LastLine $run.Text))) }
    return (Get-QmxAnswer -Note (Wait-QmxNote -NotBefore $began))
}

function Invoke-StepQmxOnce {
    $root = $script:Root
    $folder = Get-QmxFolder
    $node = Join-Path $root 'runtime\node\node.exe'
    $pythonw = Join-Path $root 'runtime\python\pythonw.exe'
    foreach ($file in @('collector\provision.js', 'collector\sidecar.js', 'archiver\sync.py', 'launcher.ps1', 'leftovers.ps1', 'register-task.ps1', 'start-hidden.vbs')) {
        if (-not (Test-IsFile (Join-Path $folder $file))) { return (Fail (Msg 'qmx.script.missing' ('collectors\qmx\' + $file))) }
    }
    if (-not (Test-IsFile $node) -or -not (Test-IsFile $pythonw)) { return (Fail (Msg 'qmx.runtime.missing')) }

    # Already connected and capturing now: nothing is started a second time, and the workbench is not started again.
    $running = @(Get-OwnQmxCollectorProcess).Count -gt 0
    if ($running -and (Test-QmxEnabled)) {
        $now = Read-QmxNote -NotBefore (Get-Date).AddSeconds(-$script:qmxNoteSeconds)
        if ($null -ne $now -and [string](Get-Field $now 'state') -eq 'ok') { return (Ok (Msg 'qmx.already') 'autostart') }
    }

    # Where the collector does not run, the client is found, the config is made and the tasks are registered. Where it
    # runs (the person has logged in since the step was run before), only what it says is waited for.
    if (-not $running) {
        # 1. The program file of the client: named on the command line, or looked for on this machine.
        $client = Resolve-QmxClientGiven -Given $ClientExe
        if ($client -eq '' -and $ClientExe.Trim() -ne '') { return (Fail (Msg 'qmx.client.missing' ($ClientExe.Trim().Trim('"')))) }
        if ($client -eq '') {
            $client = Find-ChannelClient -Channel 'qmx'
            if ($client -eq '') { return (NeedsUser (Msg 'qmx.client.unknown')) }
        }
        Say (Msg 'qmx.client.found' $client)

        # 2. The config of the collector (its local credential, the client, a port nothing else holds).
        $port = Get-QmxPort
        $arguments = @((Join-Path $folder 'collector\provision.js'), '--config', (Get-QmxConfigPath), '--client-exe', $client)
        if ($null -ne $port) { $arguments += @('--port', [string]$port) }
        $run = Invoke-Program -File $node -ArgumentList $arguments -Directory $root
        if ($run.Code -ne 0) { return (Fail (Msg 'qmx.config.failed' (Get-LastLine $run.Text))) }
        if ($run.Text.Trim() -eq 'provisioned') { Say (Msg 'qmx.config.created') } else { Say (Msg 'qmx.config.kept') }

        # 3. The two tasks: the archive every minute, the watchdog every five.
        $archive = Get-TaskName 'qmxArchive'
        $watchdog = Get-TaskName 'qmxWatchdog'
        if (Test-QmxTaskThere) { Say (Msg 'qmx.task.already' $archive $watchdog) }
        $register = Join-Path $folder 'register-task.ps1'
        $run = Invoke-Program -File 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $register, '-Action', 'install', '-PythonW', $pythonw, '-Node', $node, '-Root', $root, '-TaskSuffix', $script:suffix) -Directory $root -Encoding oem
        if ($run.Code -ne 0) { return (Fail (Msg 'qmx.register.failed' $archive (Get-LastLine $run.Text))) }
        Say (Msg 'qmx.task.registered' $archive $watchdog)
    }

    # 4. The collector, through its launcher: it starts the client, and the client's window is where the person logs in.
    #    Where the collector runs already (the person has logged in since the step was run before), the launcher starts
    #    nothing, and no window is announced (found in review on 2026-12-28).
    if (-not $running) { Say (Msg 'qmx.starting') }
    $began = Get-Date
    $run = Invoke-QmxLauncher -Switches @('-Resume')
    if ($run.TimedOut) { return (Fail (Msg 'qmx.launch.timed.out')) }
    if ($run.Code -ne 0) { return (Fail (Msg 'qmx.launch.failed' (Get-LastLine $run.Text))) }

    # 5. What it says of itself.
    $answer = Get-QmxAnswer -Note (Wait-QmxNote -NotBefore $began)
    if ($answer.Status -ne 'ok') { return $answer }
    $nodeForSetting = Get-NodeExe
    if (-not $nodeForSetting) { return (Fail (Msg 'node.missing')) }
    $written = Set-Setting -Node $nodeForSetting -Key 'qmx.enabled' -Value 'true' -Json
    if ($written.Code -ne 0) { return (Fail (Msg 'qmx.enable.failed' (Get-LastLine $written.Text))) }
    $restart = Restart-WorkbenchIfRunning
    if ($null -ne $restart.Answer) { return (Fail (Msg 'qmx.restart.failed' $restart.Answer.Message)) }
    $after = Msg 'qmx.ok.next'
    if ($restart.Ran) { $after = Msg 'qmx.ok.restarted' }
    return (Ok (Msg 'qmx.ok' $after) 'autostart')
}

function Invoke-StepQmx {
    # Whether the tasks were there before this step: a channel that could not be connected leaves no recurring task behind.
    $hadTask = Test-QmxTaskThere
    $answer = Invoke-StepQmxOnce
    if ($answer.Status -eq 'fail' -and -not $hadTask -and (Test-QmxTaskThere)) {
        $taken = Remove-QmxTasks
        # A collector that was started is paused: it closes the client and ends; the client keeps its login. Where that
        # does not hold it is said: a collector that goes on capturing with no task is not nothing.
        # Said after what became of the tasks, in the order it happened.
        $notPaused = ''
        if (@(Get-OwnQmxCollectorProcess).Count -gt 0) {
            $paused = Pause-QmxCapture
            if ($null -ne $paused) { $notPaused = ' ' + (Msg 'qmx.pause.failed' $paused.Message) }
        }
        if ($taken.Code -eq 0) {
            $answer = Fail ($answer.Message + ' ' + (Msg 'qmx.task.removed') + $notPaused)
        } else {
            $answer = Fail ($answer.Message + ' ' + (Msg 'qmx.task.left' (Get-LastLine $taken.Text)) + $notPaused)
        }
    }
    return $answer
}

# After an update: the capture of the chat client's channel is started again where it ran before. Nothing is put back
# for it, so the update stands whatever it answers; what is not ok is said to the person, and answers a sentence for
# the answer of the step, or nothing.
function Resume-QmxAfterUpdate {
    try {
        $answer = Resume-QmxCapture
    } catch {
        $answer = Fail (Get-ErrorText $_)
    }
    if ($answer.Status -eq 'ok') { return '' }
    $sentence = Msg 'update.qmx.not.resumed' $answer.Message
    Say $sentence
    return $sentence
}

# For the rollback of an update: the launcher was asked for a pause and the collector runs all the same. The marker the
# launcher wrote first would pause the capture for good once the collector ends, for the watchdog starts nothing while it
# is there. Asked for a resume, the launcher turns the marker and, with a collector running, starts nothing (found in
# review on 2026-12-28, a second time). Answers a failure, or nothing; nothing is asked where there is no marker.
function Undo-QmxPauseLeft {
    if (-not (Test-IsFile (Join-Path (Get-QmxArchiveFolder) 'collector-state.paused'))) { return $null }
    $run = Invoke-QmxLauncher -Switches @('-Resume')
    if ($run.TimedOut -or $run.Code -ne 0) { return (Fail (Msg 'update.qmx.pause.left')) }
    return $null
}

# ---------------------------------------------------------------- stop and start with this channel

# For -Step stop -WithQmx: the capture is paused first (while it is paused the watchdog starts nothing, whatever
# becomes of the tasks), then both tasks are disabled where they are.
# Answers @{ Count = how many tasks were disabled; Failure = a failure, or nothing }.
function Invoke-StopQmx {
    $paused = Pause-QmxCapture
    if ($null -ne $paused) { return @{ Count = 0; Failure = $paused } }
    return (Disable-Tasks -Which @('qmxArchive', 'qmxWatchdog'))
}

# For -Step start -WithQmx: both tasks are enabled where they were disabled by a stop, then the capture is started again.
function Invoke-StartQmx {
    foreach ($which in @('qmxArchive', 'qmxWatchdog')) {
        $name = Get-TaskName $which
        $state = Get-TaskState $name
        if ($state -eq 'absent') { return (Fail (Msg 'qmx.task.absent' $name)) }
        if ($state -eq 'disabled') {
            Enable-Task $name
            Say (Msg 'start.task.enabled' $name)
        }
    }
    return (Resume-QmxCapture)
}
