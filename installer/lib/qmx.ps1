# Connecting the chat client's channel (qmx): the collector reads the client's local databases read-only into a local
# SQLite archive on a recurring scheduled task (GztQmxArchive, every minute). It never starts, stops, injects or modifies
# the chat client process.
#
# What the collector prints is never shown: its output goes into a file (.gzt-setup\qmx-run.log), and the facts come
# from the note it writes beside its archive (collectors\qmx\archive\collector-status.json), which holds no message
# text, name or account.
#
# ASCII only: Windows PowerShell 5.1 misreads BOM-less files with non-ASCII text.

# How long the one run by hand may take before it is given up on.
$script:qmxRunSeconds = 600

function Get-QmxFolder {
    return (Join-Path $script:Root 'collectors\qmx')
}

function Get-QmxConfigPath {
    return (Join-Path (Get-QmxFolder) 'config.json')
}

function Get-QmxConfigField {
    param([Parameter(Mandatory = $true)][string]$Name)
    return (Get-Field (Read-JsonFile (Get-QmxConfigPath)) $Name)
}

function Test-QmxEnabled {
    return ((Get-Field (Get-Field (Get-Settings) 'qmx') 'enabled') -eq $true)
}

function Test-QmxTaskThere {
    foreach ($which in @('qmxArchive', 'qmxWatchdog')) {
        if ((Get-TaskState (Get-TaskName $which)) -ne 'absent') { return $true }
    }
    return $false
}

function Test-QmxThere {
    if (Test-QmxTaskThere) { return $true }
    return (@(Get-OwnQmxCollectorProcess).Count -gt 0)
}

function Test-QmxTasksDisabled {
    $archiveState = Get-TaskState (Get-TaskName 'qmxArchive')
    if ($archiveState -ne 'disabled') { return $false }
    $legacyState = Get-TaskState (Get-TaskName 'qmxWatchdog')
    return ($legacyState -eq 'absent' -or $legacyState -eq 'disabled')
}

function Get-QmxArchiveFolder {
    $named = [string](Get-QmxConfigField 'archiveDir')
    if ($named.Trim() -eq '') { return (Join-Path (Get-QmxFolder) 'archive') }
    if ([IO.Path]::IsPathRooted($named)) { return [IO.Path]::GetFullPath($named) }
    return [IO.Path]::GetFullPath((Join-Path (Get-QmxFolder) $named))
}

# The note of the collector, when it was written by the run that was just made: a note of a run before (or dated ahead
# of now) says nothing of this one. Answers nothing where there is none.
function Read-QmxNote {
    param([DateTime]$NotBefore)
    $note = Read-JsonFile (Join-Path (Get-QmxArchiveFolder) 'collector-status.json')
    if ($null -eq $note) { return $null }
    $at = [string](Get-Field $note 'at')
    if ($at -eq '') { return $null }
    $written = [DateTimeOffset]::MinValue
    try { $written = [DateTimeOffset]::Parse($at, [Globalization.CultureInfo]::InvariantCulture) } catch { return $null }
    if ($written -lt $NotBefore.AddSeconds(-5) -or $written -gt (Get-Date).AddSeconds(5)) { return $null }
    return $note
}

# The program file of the client as an optional -ClientExe names it: the file itself, the program a shortcut points to,
# or the one of that name in a folder. Used only to read the client's version when given; answers nothing if not there.
function Resolve-QmxClientGiven {
    param([Parameter(Mandatory = $true)][AllowEmptyString()][string]$Given)
    $path = $Given.Trim().Trim('"')
    if ($path -eq '') { return '' }
    if (Test-IsFile $path) {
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

# Takes the collector's task (and any legacy watchdog task) away through its own script.
function Remove-QmxTasks {
    $register = Join-Path (Get-QmxFolder) 'register-task.ps1'
    return (Invoke-Program -File 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $register, '-Action', 'uninstall', '-TaskSuffix', $script:suffix) -Directory $script:Root -Encoding oem)
}

# Runs collectors\qmx\archiver\sync.py once by hand, logging output to .gzt-setup\qmx-run.log, and reads its note.
function Invoke-QmxRunOnce {
    param([string]$ClientPath = '')
    $root = $script:Root
    $python = Get-PythonCommand -Root $root
    $collector = Join-Path (Get-QmxFolder) 'archiver\sync.py'
    $began = Get-Date
    $log = Join-Path $root '.gzt-setup\qmx-run.log'
    $arguments = @($python.Flags) + @($collector, '--verbose')
    if ($ClientPath -ne '') { $arguments += @('--client-exe', $ClientPath) }
    $run = Invoke-Program -File $python.Exe -ArgumentList $arguments -Directory $root -LogFile $log -TimeoutSeconds $script:qmxRunSeconds
    if ($run.TimedOut) { return (Fail (Msg 'qmx.timed.out')) }
    if ($run.Code -eq -1) { return (Fail (Msg 'qmx.not.run' (Get-LastLine $run.Text))) }
    $note = Read-QmxNote -NotBefore $began
    if ($null -eq $note) { return (Fail (Msg 'qmx.no.status')) }
    $state = [string](Get-Field $note 'state')
    $reason = [string](Get-Field $note 'reason')
    if ($state -eq 'ok') { return (Ok (Msg 'qmx.capturing') '') }
    if ($state -eq 'no_account') { return (NeedsUser (Msg 'qmx.waiting' $reason)) }
    if ($state -eq 'unsupported_version') { return (Fail (Msg 'qmx.unsupported' $reason)) }
    return (Fail (Msg 'qmx.error' $state $reason))
}

function Invoke-StepQmxOnce {
    $root = $script:Root
    $folder = Get-QmxFolder
    $python = Get-PythonCommand -Root $root
    $pythonw = Join-Path $root 'runtime\python\pythonw.exe'
    $collector = Join-Path $folder 'archiver\sync.py'
    $register = Join-Path $folder 'register-task.ps1'
    if (-not (Test-IsFile $collector)) { return (Fail (Msg 'qmx.script.missing' 'collectors\qmx\archiver\sync.py')) }
    if (-not (Test-IsFile $register)) { return (Fail (Msg 'check.file.missing' 'collectors\qmx\register-task.ps1')) }
    if (-not (Test-IsFile $python.Exe) -or -not (Test-IsFile $pythonw)) { return (Fail (Msg 'qmx.python.missing')) }

    # Optional -ClientExe (only used to read the client version; never launches the client).
    $client = ''
    if ($ClientExe.Trim() -ne '') {
        $client = Resolve-QmxClientGiven -Given $ClientExe
        if ($client -eq '') { return (Fail (Msg 'qmx.client.missing' ($ClientExe.Trim().Trim('"')))) }
        Say (Msg 'qmx.client.found' $client)
    }

    # 1. Register the single archive task (every minute); also cleans up any legacy GztQmxWatchdog task.
    $archive = Get-TaskName 'qmxArchive'
    if (Test-QmxTaskThere) { Say (Msg 'qmx.task.already' $archive) }
    $run = Invoke-Program -File 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $register, '-Action', 'install', '-PythonW', $pythonw, '-Root', $root, '-TaskSuffix', $script:suffix) -Directory $root -Encoding oem
    if ($run.Code -ne 0) { return (Fail (Msg 'qmx.register.failed' $archive (Get-LastLine $run.Text))) }
    Say (Msg 'qmx.task.registered' $archive)

    # 2. Run the local-DB collector once by hand, keeping its output in a log file.
    Say (Msg 'qmx.running')
    $answer = Invoke-QmxRunOnce -ClientPath $client
    if ($answer.Status -ne 'ok') { return $answer }

    # 3. Enable the channel in config\app.json and restart the workbench if it is running.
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
    $hadTask = Test-QmxTaskThere
    $answer = Invoke-StepQmxOnce
    if ($answer.Status -eq 'fail' -and -not $hadTask -and (Test-QmxTaskThere)) {
        $taken = Remove-QmxTasks
        if ($taken.Code -eq 0) {
            $answer = Fail ($answer.Message + ' ' + (Msg 'qmx.task.removed'))
        } else {
            $answer = Fail ($answer.Message + ' ' + (Msg 'qmx.task.left' (Get-LastLine $taken.Text)))
        }
    }
    return $answer
}

# ---------------------------------------------------------------- stop and start with this channel

# For -Step stop -WithQmx: disables the QMX scheduled task(s) and ends any running sync.py of this root.
# Never touches the chat client process.
function Invoke-StopQmx {
    $done = Disable-Tasks -Which @('qmxArchive', 'qmxWatchdog')
    if ($null -ne $done.Failure) { return $done }
    $null = Stop-QmxCollector
    return $done
}

# For -Step start -WithQmx: enables GztQmxArchive again and runs one read-only sync to verify status.
function Invoke-StartQmx {
    $name = Get-TaskName 'qmxArchive'
    $state = Get-TaskState $name
    if ($state -eq 'absent') { return (Fail (Msg 'qmx.task.absent' $name)) }
    if ($state -eq 'disabled') {
        Enable-Task $name
        Say (Msg 'start.task.enabled' $name)
    }
    $python = Get-PythonCommand -Root $script:Root
    $collector = Join-Path (Get-QmxFolder) 'archiver\sync.py'
    if (-not (Test-IsFile $python.Exe) -or -not (Test-IsFile $collector)) { return (Ok (Msg 'qmx.capturing') '') }
    return (Invoke-QmxRunOnce)
}
