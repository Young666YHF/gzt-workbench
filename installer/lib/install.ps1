# The steps of the installer: the one that says which step was asked for, and the ones of the order of a first install.
#
# ASCII only: Windows PowerShell 5.1 misreads BOM-less files with non-ASCII text.

# The steps, by name. The first eleven are the order of a first install; after each one is done, `next` names the
# one that comes after it. The others are run when they are wanted: qmx connects the chat client's channel where the
# person wants it, between wecom and autostart, and answers autostart as what comes next.
$script:steps = @('check', 'runtime', 'deps', 'build', 'acl', 'configure', 'signin', 'start', 'mail', 'wecom', 'autostart', 'doctor', 'stop', 'update', 'uninstall', 'qmx')

# What the zip holds, outside the installer's own folder, and the pre-check wants to see before anything is done.
$script:requiredFiles = @(
    'package.json',
    'installer\setup.ps1',
    'scripts\build.ps1',
    'scripts\ensure.ps1',
    'scripts\lock-acl.ps1',
    'scripts\register-tasks.ps1',
    'scripts\reset-password.cmd',
    'scripts\set-mail.cmd',
    'config\app.example.json',
    'collectors\wecom\wxwork_archive_sync.py',
    'collectors\wecom\register-task.ps1'
)

# What was asked for, said in the words of the command line; answers with what the step answered.
function Invoke-Installer {
    $name = $script:stepName
    if ($name -eq '') { return (Fail (Msg 'usage.no.step' (Msg 'usage.steps'))) }
    if ($script:steps -notcontains $name) { return (Fail (Msg 'usage.unknown.step' (Get-AskedStep) (Msg 'usage.steps'))) }

    # What only one step takes is refused with every other.
    # -Done is for the steps that wait for a person: signin, mail, wecom and qmx.
    if ($Done -and $name -ne 'signin' -and $name -ne 'mail' -and $name -ne 'wecom' -and $name -ne 'qmx') { return (Fail (Msg 'usage.done' (Get-AskedStep) (Msg 'usage.steps'))) }
    if ($Server -ne '' -and $name -ne 'mail') { return (Fail (Msg 'usage.server' (Msg 'usage.steps'))) }
    if ($ClientExe -ne '' -and $name -ne 'qmx') { return (Fail (Msg 'usage.clientexe' (Msg 'usage.steps'))) }
    if ($WithQmx -and $name -ne 'stop' -and $name -ne 'start') { return (Fail (Msg 'usage.withqmx' (Msg 'usage.steps'))) }
    $portNumber = 0
    if ($Port -ne '') {
        if ($name -ne 'configure') { return (Fail (Msg 'usage.port' (Msg 'usage.steps'))) }
        $portNumber = 0
        $taken = [int]::TryParse($Port.Trim(), [Globalization.NumberStyles]::None, [Globalization.CultureInfo]::InvariantCulture, ([ref]$portNumber))
        if (-not $taken -or $portNumber -lt 1 -or $portNumber -gt 65535) { return (Fail (Msg 'usage.port.range' $Port.Trim())) }
    }
    if ($TaskSuffix -notmatch '^[A-Za-z0-9_.-]{0,64}$') { return (Fail (Msg 'usage.suffix')) }
    if ($name -eq 'mail' -and -not $Done -and $Server.Trim() -eq '') { return (Fail (Msg 'usage.mail.server')) }

    # From its first step on a root works with one suffix of tasks, the one it began with: another, or none, would
    # reach the tasks of another install.
    $script:suffix = $TaskSuffix
    $state = Read-StateFile
    if ($state.Steps.Count -gt 0 -and $state.TaskSuffix -ne $TaskSuffix) {
        $given = $TaskSuffix
        if ($given -eq '') { $given = '(none)' }
        return (Fail (Msg 'suffix.other' $state.TaskSuffix $given))
    }
    # -WithQmx is for a root where the chat client's channel has something to stop or to start again: its tasks, or its
    # collector. Not the setting: a first run that waits for the person to log in leaves the tasks and the collector
    # there, and the channel off (found in review on 2026-12-28).
    if ($WithQmx -and -not (Test-QmxThere)) { return (Fail (Msg 'usage.withqmx.off')) }

    # What stands is written down after a step that got somewhere (ok, or waiting for the person); the pre-check and
    # the health report read and write nothing, and a step that failed left nothing to go on with.
    $answer = $null
    switch ($name) {
        'check' { $answer = Invoke-StepCheck }
        'runtime' { $answer = Invoke-StepRuntime }
        'deps' { $answer = Invoke-StepDeps }
        'build' { $answer = Invoke-StepBuild }
        'acl' { $answer = Invoke-StepAcl }
        'configure' { $answer = Invoke-StepConfigure }
        'autostart' { $answer = Invoke-StepAutostart }
        'signin' { $answer = Invoke-StepSignin }
        'start' { $answer = Invoke-StepStart }
        'mail' { $answer = Invoke-StepMail }
        'wecom' { $answer = Invoke-StepWecom }
        'stop' { $answer = Invoke-StepStop }
        'uninstall' { $answer = Invoke-StepUninstall }
        'doctor' { $answer = Invoke-StepDoctor }
        'update' { $answer = Invoke-StepUpdate }
        'qmx' { $answer = Invoke-StepQmx }
    }
    if ($null -eq $answer) { $answer = Fail (Msg 'usage.unknown.step' (Get-AskedStep) (Msg 'usage.steps')) }
    if ($name -ne 'check' -and $name -ne 'doctor' -and $answer.Status -ne 'fail') { $null = Record-Step $name $answer.Status }
    return $answer
}

# The step as it was typed, for the sentence that says it is not one.
function Get-AskedStep {
    return ([string]$Step).Trim()
}

# ---------------------------------------------------------------- deps

# What a script or a program wrote last, for a sentence: its last line that says something.
function Get-LastLine {
    param([string]$Text)
    $lines = @($Text -split '[\r\n]+' | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
    if ($lines.Length -eq 0) { return '' }
    $last = $lines[$lines.Length - 1]
    if ($last.Length -gt 300) { $last = $last.Substring(0, 300) + ' ...' }
    return $last
}

# The lines of a log that say what went wrong, each on a line of its own.
function Say-Tail {
    param([Parameter(Mandatory = $true)][string]$Path, [int]$Count)
    $lines = @(Get-FileTail -Path $Path -Count $Count)
    if ($lines.Length -eq 0) {
        Say (Msg 'log.nothing')
        return 0
    }
    foreach ($line in $lines) { Say (Msg 'log.line' $line) }
    return $lines.Length
}

function Invoke-StepDeps {
    $root = $script:Root
    $node = Join-Path $root 'runtime\node\node.exe'
    $npm = Join-Path $root 'runtime\node\node_modules\npm\bin\npm-cli.js'
    if (-not (Test-IsFile $node) -or -not (Test-IsFile $npm)) { return (Fail (Msg 'node.missing')) }

    # Installing the dependencies is the one job of an install that takes memory for a while (a few hundred MB for
    # about a minute): it is not begun on a machine that is short of it. The line is the pre-check's and the build's.
    $free = [int64](Get-FreeMemoryBytes)
    if ($free -lt 1GB) { return (NeedsUser (Msg 'deps.memory' ([int64]($free / 1MB)))) }

    # The Node beside the workbench comes first in the PATH of this process, and so in that of everything it starts:
    # npm and the check are run by the Node that was installed, whatever else the machine has.
    $env:PATH = ((Join-Path $root 'runtime\node') + ';' + $env:PATH)
    Say (Msg 'deps.running')
    $log = Join-Path $root '.gzt-setup\deps.log'
    # `npm install`, never `npm ci`: the other removes node_modules first, and nothing here removes a file.
    $run = Invoke-Program -File $node -ArgumentList @($npm, 'install') -Directory $root -LogFile $log
    if ($run.Code -ne 0) {
        $shown = Say-Tail -Path $log -Count 20
        if ($run.Code -eq -1 -and $shown -eq 0) { return (Fail (Msg 'deps.not.started' (Get-LastLine $run.Text))) }
        return (Fail (Msg 'deps.failed' $shown))
    }
    $check = Invoke-Program -File $node -ArgumentList @((Join-Path $root 'scripts\check-native.js')) -Directory $root
    if ($check.Code -ne 0) { return (Fail (Msg 'deps.check.failed' (Get-LastLine $check.Text))) }
    return (Ok (Msg 'deps.ok') 'build')
}

# ---------------------------------------------------------------- build

function Invoke-StepBuild {
    Say (Msg 'build.running')
    $run = Invoke-WorkbenchScript -RelativePath 'scripts\build.ps1'
    if ($run.Code -eq 0) { return (Ok (Msg 'build.ok' (Get-LastLine $run.Text)) 'acl') }
    # The build refuses by itself while free memory is below 1 GB.
    if ($run.Code -eq 2) { return (NeedsUser (Msg 'build.memory')) }
    if ($run.Code -eq -1) { return (Fail (Msg 'build.not.started' (Get-LastLine $run.Text))) }
    Say (Msg 'build.failed.intro')
    $shown = Say-Tail -Path (Join-Path $script:Root 'logs\build.err.log') -Count 5
    if ($shown -eq 0) { Say-Tail -Path (Join-Path $script:Root 'logs\build.log') -Count 5 }
    return (Fail (Msg 'build.failed'))
}

# ---------------------------------------------------------------- acl

function Invoke-StepAcl {
    $run = Invoke-WorkbenchScript -RelativePath 'scripts\lock-acl.ps1'
    if ($run.Code -ne 0) { return (Fail (Msg 'acl.failed' (Get-LastLine $run.Text))) }
    return (Ok (Msg 'acl.ok') 'configure')
}

# ---------------------------------------------------------------- configure

# The channels that are switched on in the settings, by their names for a person, and those that are not.
function Get-Channels {
    $settings = Get-Settings
    $names = @{ mail = (Msg 'configure.channel.mail'); wecom = (Msg 'configure.channel.wecom'); qmx = (Msg 'configure.channel.qmx') }
    $on = @()
    $off = @()
    foreach ($key in @('mail', 'wecom', 'qmx')) {
        $enabled = Get-Field (Get-Field $settings $key) 'enabled'
        if ($enabled -eq $true) { $on += $names[$key] } else { $off += $names[$key] }
    }
    return @{ On = $on; Off = $off }
}

function Get-ChannelSentence {
    $channels = Get-Channels
    if ($channels.On.Count -eq 0) { return (Msg 'configure.channels.off') }
    # How two names in a list are told apart is a word of the table too: no script holds a character outside ASCII.
    $between = Msg 'list.separator'
    return (Msg 'configure.channels.on' ($channels.On -join $between) ($channels.Off -join $between))
}

function Invoke-StepConfigure {
    $root = $script:Root
    $settings = Get-SettingsPath
    $example = Join-Path $root 'config\app.example.json'
    if (-not (Test-IsFile $settings)) {
        if (-not (Test-IsFile $example)) { return (Fail (Msg 'configure.example.missing')) }
        # A copy of the example: UTF-8 without a byte-order mark, as the workbench reads it.
        Make-Folder (Split-Path -Parent $settings)
        [IO.File]::WriteAllText($settings, [IO.File]::ReadAllText($example, [Text.Encoding]::UTF8), (New-Object System.Text.UTF8Encoding($false)))
        Say (Msg 'configure.created')
    } else {
        Say (Msg 'configure.kept')
    }
    # The one setting this step writes into a file that is already there.
    if ($Port -ne '') {
        $node = Get-NodeExe
        if (-not $node) { return (Fail (Msg 'configure.no.node')) }
        $written = Set-Setting -Node $node -Key 'port' -Value $Port.Trim() -Json
        if ($written.Code -ne 0) { return (Fail (Msg 'configure.failed' (Get-LastLine $written.Text))) }
        # The address the workbench is reached at from its own pages follows the port: the origin a mail page may
        # come from, and an error message of the workbench, name this address.
        $written = Set-Setting -Node $node -Key 'publicUrl' -Value ('http://127.0.0.1:' + [int]$Port)
        if ($written.Code -ne 0) { return (Fail (Msg 'configure.failed' (Get-LastLine $written.Text))) }
        Say (Msg 'configure.port.set' ([int]$Port))
    }
    return (Ok (Msg 'configure.ok' (Get-ChannelSentence)) 'signin')
}

# ---------------------------------------------------------------- autostart

function Invoke-StepAutostart {
    $name = Get-TaskName 'workbench'
    $run = Invoke-WorkbenchScript -RelativePath 'scripts\register-tasks.ps1' -ArgumentList @('-Action', 'install', '-TaskName', $name)
    if ($run.Code -ne 0) { return (Fail (Msg 'autostart.failed' $name (Get-LastLine $run.Text))) }
    Say (Msg 'autostart.done' $name)
    return (Ok (Msg 'autostart.ok') 'doctor')
}

# ---------------------------------------------------------------- check: read-only

function Invoke-StepCheck {
    $root = $script:Root
    Say (Msg 'check.root' $root)
    $problems = @()

    # The files the bootstrap unzipped.
    foreach ($file in $script:requiredFiles) {
        if (-not (Test-IsFile (Join-Path $root $file))) { $problems += (Msg 'check.file.missing' $file) }
    }
    # The list the bootstrap read.
    $list = Join-Path $root '.gzt-setup\RELEASES.md'
    if (-not (Test-IsFile $list)) { $problems += (Msg 'check.manifest.missing') }
    else {
        try { $null = Read-Manifest -Path $list }
        catch { $problems += (Msg 'check.manifest.broken' $_.Exception.Message) }
    }

    # The machine.
    $facts = Get-MachineFacts -Root $root
    # A whole drive is not an install root: the permissions step tightens everything it holds.
    if ($root.TrimEnd('\') -match '^[A-Za-z]:$') { $problems += (Msg 'check.drive.root' $root) }
    if (-not $facts.Is64Bit -or $facts.OsMajor -lt 10) { $problems += (Msg 'check.os') }
    if ($facts.PowerShellMajor -lt 5 -or ($facts.PowerShellMajor -eq 5 -and $facts.PowerShellMinor -lt 1)) { $problems += (Msg 'check.powershell') }
    if (-not $facts.Interactive) { $problems += (Msg 'check.interactive') }
    if ($facts.DriveNetwork) { $problems += (Msg 'check.network.root' $root) }
    elseif ($facts.DriveFreeBytes -ge 0 -and ([int64]$facts.DriveFreeBytes) -lt 1GB) { $problems += (Msg 'check.disk' ([int64]([int64]$facts.DriveFreeBytes / 1MB))) }
    $free = [int64](Get-FreeMemoryBytes)
    if ($free -lt 1GB) { $problems += (Msg 'check.memory' ([int64]($free / 1MB))) }

    # The port of the workbench: another program on it is the one way this step cannot pass as it is.
    $port = Get-PortNumber
    foreach ($owner in @(Get-PortOwner -Port $port)) {
        if (Test-IsOwnWorkbench $owner) { Say (Msg 'check.port.ours' $port) }
        else {
            $label = [string]$owner.Name
            if ($label -eq '') { $label = Msg 'check.port.unknown' } else { $label = $label + ' (pid ' + $owner.Id + ')' }
            $problems += (Msg 'check.port.taken' $port $label (Get-FreePortNumber))
            break
        }
    }

    # An update that was cut short leaves the tree half changed until update is run again.
    foreach ($left in @(Get-UnfinishedUpdates)) { $problems += (Msg 'check.unfinished.update' (Split-Path -Leaf $left)) }

    # What stands so far, and a word about a path that works but is not what was asked for.
    if ($root -match '[^\x20-\x7E]' -or $root -match '\s') { Say (Msg 'check.path.warning' $root) }
    $state = Read-StateFile
    $done = @($state.Steps.Keys | Sort-Object | ForEach-Object { $_ + ' (' + $state.Steps[$_].Status + ')' })
    if ($done.Count -gt 0) { Say (Msg 'check.done' ($done -join ', ')) } else { Say (Msg 'check.none.done') }

    if ($problems.Count -gt 0) {
        foreach ($problem in $problems) { Say $problem }
        return (Fail (($problems -join ' ') + ' ' + (Msg 'check.failed')))
    }
    return (Ok (Msg 'check.ok') 'runtime')
}
