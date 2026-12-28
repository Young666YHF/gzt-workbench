# The health report: everything a person needs to say what is the matter, and nothing that is theirs. It is read-only,
# asks nothing of the network, and can be given to anyone as it is: no account, no message, no path under a profile.
#
# ASCII only: Windows PowerShell 5.1 misreads BOM-less files with non-ASCII text.

function Get-TaskWord {
    param([string]$State)
    $word = $State
    switch ($State) {
        'absent' { $word = Msg 'doctor.task.absent' }
        'ready' { $word = Msg 'doctor.task.ready' }
        'running' { $word = Msg 'doctor.task.running' }
        'disabled' { $word = Msg 'doctor.task.disabled' }
    }
    return $word
}

# How a process on the port is named for a person.
function Get-ProcessLabel {
    param($Process)
    $label = [string]$Process.Name
    if ($label -eq '') { return (Msg 'check.port.unknown') }
    return ($label + ' (pid ' + $Process.Id + ')')
}

# Where the archive of a channel is, as its setting says (from the root, where the path is not a full one).
function Get-ArchivePath {
    param([string]$Channel, $ChannelSettings)
    $named = [string](Get-Field $ChannelSettings 'archivePath')
    if ($named.Trim() -eq '') {
        if ($Channel -eq 'wecom') { $named = 'collectors/wecom/archive/wxwork_chat_archive.db' } else { $named = 'collectors/qmx/archive/zdxlz_chat_archive.db' }
    }
    if ([IO.Path]::IsPathRooted($named)) { return [IO.Path]::GetFullPath($named) }
    return [IO.Path]::GetFullPath((Join-Path $script:Root $named))
}

function Get-ChannelName {
    param([string]$Channel)
    $name = $Channel
    switch ($Channel) {
        'wecom' { $name = Msg 'configure.channel.wecom' }
        'qmx' { $name = Msg 'configure.channel.qmx' }
    }
    return $name
}

function Get-VersionOf {
    param([string]$Exe, [string[]]$ArgumentList)
    if (-not (Test-IsFile $Exe)) { return @{ There = $false; Answer = '' } }
    $run = Invoke-Program -File $Exe -ArgumentList $ArgumentList
    if ($run.Code -ne 0) { return @{ There = $true; Answer = '' } }
    return @{ There = $true; Answer = $run.Text.Trim() }
}

function Invoke-StepDoctor {
    $root = $script:Root
    $problems = @()
    Say (Msg 'doctor.root' $root)

    # The versions.
    $installed = [string](Get-Field (Read-JsonFile (Join-Path $root 'package.json')) 'version')
    $listed = ''
    try { $listed = (Read-Manifest -Path (Join-Path $root '.gzt-setup\RELEASES.md')).Components.gzt.Version } catch { }
    if ($listed -eq '') {
        Say (Msg 'doctor.version.unlisted' $installed)
        $problems += (Msg 'doctor.problem.list')
    } else {
        Say (Msg 'doctor.version' $installed $listed)
    }

    # The runtime and what is made of the workbench.
    $node = Join-Path $root 'runtime\node\node.exe'
    $nodeThere = Test-IsFile $node
    if (-not $nodeThere) {
        Say (Msg 'doctor.node.missing')
        $problems += (Msg 'doctor.problem.node')
    } else {
        $asked = Get-VersionOf -Exe $node -ArgumentList @('--version')
        if ($asked.Answer -eq '') {
            Say (Msg 'doctor.node.bad')
            $problems += (Msg 'doctor.problem.node')
        } else {
            Say (Msg 'doctor.node.version' $asked.Answer)
        }
    }
    if (Test-IsFile (Join-Path $root 'runtime\python\python.exe')) {
        Say (Msg 'doctor.python.present')
    } else {
        Say (Msg 'doctor.python.missing')
        $problems += (Msg 'doctor.problem.python')
    }
    $modules = Test-IsFolder (Join-Path $root 'node_modules')
    if ($modules) { Say (Msg 'doctor.modules.present') } else {
        Say (Msg 'doctor.modules.missing')
        $problems += (Msg 'doctor.problem.modules')
    }
    if ($nodeThere -and $modules -and (Test-IsFile (Join-Path $root 'scripts\check-native.js'))) {
        $check = Invoke-Program -File $node -ArgumentList @((Join-Path $root 'scripts\check-native.js')) -Directory $root
        if ($check.Code -eq 0) {
            Say (Msg 'doctor.check.ok')
        } else {
            Say (Msg 'doctor.check.failed' (Get-LastLine $check.Text))
            $problems += (Msg 'doctor.problem.check')
        }
    } else {
        Say (Msg 'doctor.check.not.run')
    }
    if (Test-IsFile (Join-Path $root 'web\dist\index.html')) {
        Say (Msg 'doctor.web.present')
    } else {
        Say (Msg 'doctor.web.missing')
        $problems += (Msg 'doctor.problem.web')
    }

    # The settings: which channels are on, and no more of them.
    if (Test-IsFile (Get-SettingsPath)) {
        Say (Msg 'doctor.config.present' (Get-ChannelSentence))
    } else {
        Say (Msg 'doctor.config.missing')
        $problems += (Msg 'doctor.problem.config')
    }
    try {
        if (Test-PassphraseSet) { Say (Msg 'doctor.passphrase.set') } else {
            Say (Msg 'doctor.passphrase.not.set')
            $problems += (Msg 'doctor.problem.passphrase')
        }
    } catch {
        Say (Msg 'doctor.passphrase.unknown' (Get-ErrorText $_))
        $problems += (Msg 'doctor.problem.passphrase')
    }

    # The port and who is on it.
    $port = Get-PortNumber
    $healthy = Test-Health $port
    if ($healthy) {
        Say (Msg 'doctor.port.healthy' $port)
    } else {
        $owners = @(Get-PortOwner -Port $port)
        $foreign = @($owners | Where-Object { -not (Test-IsOwnWorkbench $_) })
        if ($foreign.Count -gt 0) {
            Say (Msg 'doctor.port.other' $port (Get-ProcessLabel $foreign[0]))
        } elseif ($owners.Count -gt 0) {
            Say (Msg 'doctor.port.silent' $port)
        } else {
            Say (Msg 'doctor.port.free' $port)
        }
        $problems += (Msg 'doctor.problem.health' $port)
    }

    # The tasks. A task that is not there says only that: nothing about the workbench is owed to anyone who asked for
    # no start at login, and a collector's task is owed only where its channel is switched on. The two tasks of the
    # chat client's channel are said where the channel is on, or where one of them is there.
    $settingsForTasks = Get-Settings
    $wecomOn = ((Get-Field (Get-Field $settingsForTasks 'wecom') 'enabled') -eq $true)
    $qmxOn = ((Get-Field (Get-Field $settingsForTasks 'qmx') 'enabled') -eq $true)
    foreach ($which in @('workbench', 'wecom', 'qmxArchive', 'qmxWatchdog')) {
        $name = Get-TaskName $which
        $state = Get-TaskState $name
        if ($which -like 'qmx*' -and $state -eq 'absent' -and -not $qmxOn) { continue }
        Say (Msg 'doctor.task' $name (Get-TaskWord $state))
        if ($state -eq 'disabled') { $problems += (Msg 'doctor.task.problem.disabled' $name) }
        if ($state -eq 'absent' -and $which -eq 'wecom' -and $wecomOn) { $problems += (Msg 'doctor.task.problem.absent' $name) }
        if ($state -eq 'absent' -and $which -like 'qmx*' -and $qmxOn) { $problems += (Msg 'doctor.task.problem.absent' $name) }
    }

    # The collectors of the channels that are on.
    $settings = Get-Settings
    foreach ($channel in @('wecom', 'qmx')) {
        $channelSettings = Get-Field $settings $channel
        if ((Get-Field $channelSettings 'enabled') -ne $true) { continue }
        $label = Get-ChannelName $channel
        $archive = Get-ArchivePath -Channel $channel -ChannelSettings $channelSettings
        $last = ''
        if (Test-IsFile $archive) {
            $written = (Get-Item -LiteralPath $archive).LastWriteTime
            if (Test-IsFile ($archive + '-wal')) {
                $wal = (Get-Item -LiteralPath ($archive + '-wal')).LastWriteTime
                if ($wal -gt $written) { $written = $wal }
            }
            $last = $written.ToString('yyyy-MM-dd HH:mm')
            Say (Msg 'doctor.archive' $label $archive $last)
        } elseif ($channel -eq 'qmx' -and (Test-QmxJustProvisioned)) {
            # The archive of the chat client's channel is made by its task, which runs a minute after the step registered
            # it: right after that step it may not be there yet, and that is no matter (found in review on 2026-12-28).
            Say (Msg 'doctor.archive.qmx.new' $label $archive)
        } else {
            Say (Msg 'doctor.archive.missing' $label $archive)
            $problems += (Msg 'doctor.problem.archive' $label)
        }
        $note = Read-JsonFile (Join-Path (Split-Path -Parent $archive) 'collector-status.json')
        if ($channel -eq 'qmx' -and (Test-IsFile (Join-Path (Split-Path -Parent $archive) 'collector-state.paused'))) {
            # The capture is paused, on purpose or by a step: the marker says so whatever the note says and however old it
            # is. After a stop with the switch nothing rewrites the note, and from the eleventh minute the channel was said
            # to be probably not running, with no word of the pause (found in review on 2026-12-28, a second time).
            Say (Msg 'doctor.qmx.paused' $label)
            $problems += (Msg 'doctor.problem.qmx.paused' $label)
        } elseif ($null -eq $note) {
            Say (Msg 'doctor.collector.no.status' $label)
            $problems += (Msg 'doctor.problem.collector' $label)
        } else {
            $state = [string](Get-Field $note 'state')
            $reason = [string](Get-Field $note 'reason')
            if ($state -eq 'ok') {
                Say (Msg 'doctor.collector.ok' $label)
            } else {
                # A note that is not ok and was not written for half an hour is taken as the collector not running.
                $minutes = 30
                if ($channel -eq 'qmx') { $minutes = 10 }
                $stale = $true
                $at = [string](Get-Field $note 'at')
                if ($at -ne '') {
                    try { $stale = ((Get-Date) - [DateTimeOffset]::Parse($at, [Globalization.CultureInfo]::InvariantCulture).LocalDateTime).TotalMinutes -gt $minutes } catch { $stale = $true }
                }
                if ($stale) {
                    Say (Msg 'doctor.collector.stale' $label $minutes)
                } else {
                    Say (Msg 'doctor.collector.status' $label $state $reason)
                    if ($channel -eq 'wecom') { Say (Msg 'doctor.wecom.hint' $label) }
                    # What the person can do depends on the state (found in review on 2026-12-28: one hint was said for all).
                    if ($state -eq 'not_managed') { Say (Msg 'doctor.qmx.hint.own' $label) }
                    if ($state -eq 'waiting_login') { Say (Msg 'doctor.qmx.hint.login' $label) }
                }
                $problems += (Msg 'doctor.problem.collector' $label)
            }
        }
    }

    # The watchdog, the updates, the memory.
    $tail = @(Get-FileTail -Path (Join-Path $root 'logs\watchdog.log') -Count 3)
    if ($tail.Length -eq 0) {
        Say (Msg 'doctor.watchdog.none')
    } else {
        Say (Msg 'doctor.watchdog')
        foreach ($line in $tail) { Say (Msg 'log.line' $line) }
    }
    foreach ($left in @(Get-UnfinishedUpdates)) {
        $sentence = Msg 'check.unfinished.update' (Split-Path -Leaf $left)
        Say $sentence
        $problems += $sentence
    }
    try {
        Say (Msg 'doctor.memory' ([int64]([int64](Get-FreeMemoryBytes) / 1MB)))
    } catch {
        Say (Msg 'doctor.memory.unknown')
    }

    # One summary line.
    # The summary is the sentence of the answer: the last line for the person before the agent's line.
    if ($healthy -and $problems.Count -eq 0) { return (Ok (Msg 'doctor.summary.ok') '') }
    $first = $problems[0]
    if (-not $healthy) { $first = (Msg 'doctor.summary.not.running' $port) }
    return (Fail (Msg 'doctor.summary.failed' $first))
}
