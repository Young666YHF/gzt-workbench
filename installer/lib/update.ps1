# Updating the workbench to the version the list on GitHub names. Nothing is removed on the way: what the new version
# replaces is moved into .gzt-setup\update-<stamp>\old, and every move is written down (moved.txt) before it is made.
#
#   1. the repository is read from the address of the list the root already has
#   2. the new list is read from GitHub's own two addresses, and nowhere else
#   3. its version is compared with the installed one: equal or older, and nothing is done
#   4. the zip is fetched and told by its hash, unzipped into update-<stamp>\new, and looked at
#   5. which tasks were enabled is written down, they are disabled, the workbench is stopped, and the capture of the
#      chat client's channel is paused where it ran (the collector ends and closes the client)
#   6. the tree is changed over (kept folders stay; collectors are changed over one level down)
#   7. the new list takes the place of the old one; runtime, deps and build run as the steps do
#   8. the tasks that were enabled are enabled again, the workbench is started if it ran, and the capture of the
#      chat client's channel is started again if it ran
# From 5 on, whatever fails is put back as it was (in the reverse order of the moves), and the answer says so. A run
# that is cut short leaves its folder behind with moved.txt and no word that it ended: the next update puts that one
# back first, and check and doctor say it is there.
#
# ASCII only: Windows PowerShell 5.1 misreads BOM-less files with non-ASCII text.

# What an update leaves where it is, at the root of the install.
$script:keptAtRoot = @('.gzt-setup', 'config', 'data', 'logs', 'runtime', 'secrets', 'node_modules', 'collectors')
# What it leaves inside each collector's folder: the archive, the logs, the credentials.
$script:keptInCollector = @{ wecom = @('archive', 'logs'); qmx = @('archive', 'config.json', 'tap', 'logs') }

# The folders of updates that were cut short: one that began to move files (it has moved.txt) and neither finished
# nor was put back. Oldest first.
function Get-UnfinishedUpdates {
    $setup = Join-Path $script:Root '.gzt-setup'
    if (-not (Test-IsFolder $setup)) { return @() }
    $found = @(Get-ChildItem -LiteralPath $setup -Directory | Where-Object { $_.Name -like 'update-*' })
    $left = @($found | Where-Object { (Test-IsFile (Join-Path $_.FullName 'moved.txt')) -and -not (Test-IsFile (Join-Path $_.FullName 'finished.txt')) -and -not (Test-IsFile (Join-Path $_.FullName 'rolled-back.txt')) } | Sort-Object Name | ForEach-Object { $_.FullName })
    return $left
}

# ---------------------------------------------------------------- moves

function Move-Path {
    param([Parameter(Mandatory = $true)][string]$From, [Parameter(Mandatory = $true)][string]$To)
    if (Test-Path -LiteralPath $To) { throw ('where it should go something is already: ' + $To) }
    Make-Folder (Split-Path -Parent $To)
    if (Test-IsFolder $From) { [IO.Directory]::Move($From, $To) } else { [IO.File]::Move($From, $To) }
}

# Moves a file or a folder, after the move is written down: one line, where it comes from and where it goes.
function Move-Recorded {
    param([Parameter(Mandatory = $true)][string]$Record, [Parameter(Mandatory = $true)][string]$From, [Parameter(Mandatory = $true)][string]$To)
    $line = $From + [char]9 + $To + "`r`n"
    if (Test-IsFile $Record) { [IO.File]::AppendAllText($Record, $line, [Text.Encoding]::UTF8) } else { Put-TextFile -Path $Record -Text $line }
    Move-Path -From $From -To $To
}

# Puts every move of a record back, the last one first. A line whose move was not made (the run ended between the
# line and the move) has nothing where it went, and is skipped. Where a move began and something stands now, that
# something is put aside under the folder of the record: it is not what was there before, and it is not removed.
function Undo-Moves {
    param([Parameter(Mandatory = $true)][string]$Folder)
    $record = Join-Path $Folder 'moved.txt'
    $lines = @(Get-Content -LiteralPath $record -Encoding UTF8 | Where-Object { $_.Trim() -ne '' })
    $aside = Join-Path $Folder 'not-before'
    for ($i = $lines.Length - 1; $i -ge 0; $i--) {
        $parts = $lines[$i].Split([char]9, 2)
        if ($parts.Length -ne 2) { continue }
        $from = $parts[0]
        $to = $parts[1]
        if (-not (Test-Path -LiteralPath $to)) { continue }
        if (Test-Path -LiteralPath $from) {
            $count = 1
            $spare = Join-Path $aside ((Split-Path -Leaf $from) + '-' + $count)
            while (Test-Path -LiteralPath $spare) { $count++; $spare = Join-Path $aside ((Split-Path -Leaf $from) + '-' + $count) }
            Move-Path -From $from -To $spare
        }
        Move-Path -From $to -To $from
    }
}

# The tasks an update disables before the tree is changed and enables again after it: the workbench's, the WeCom collector's,
# and the two of the chat client's channel.
$script:updateTasks = @('workbench', 'wecom', 'qmxArchive', 'qmxWatchdog')

# Changes a folder over to what the new version has in it. Every entry of `Incoming` takes the place of the entry of
# the same name in `Place` (which is moved into `Old` first); every entry of `Place` that neither came in nor is kept
# is moved into `Old` too (code a later version dropped).
function Switch-Children {
    param(
        [Parameter(Mandatory = $true)][string]$Place,
        [Parameter(Mandatory = $true)][string]$Incoming,
        [Parameter(Mandatory = $true)][string]$Old,
        [Parameter(Mandatory = $true)][string]$Record,
        [string[]]$Kept = @()
    )
    Make-Folder $Old
    $newEntries = @(Get-ChildItem -LiteralPath $Incoming -Force)
    $names = @($newEntries | ForEach-Object { $_.Name })
    foreach ($entry in $newEntries) {
        if ($Kept -contains $entry.Name) { continue }
        $target = Join-Path $Place $entry.Name
        if (Test-Path -LiteralPath $target) { Move-Recorded -Record $Record -From $target -To (Join-Path $Old $entry.Name) }
        Move-Recorded -Record $Record -From $entry.FullName -To $target
    }
    foreach ($entry in @(Get-ChildItem -LiteralPath $Place -Force)) {
        if ($Kept -contains $entry.Name) { continue }
        if ($names -contains $entry.Name) { continue }
        Move-Recorded -Record $Record -From $entry.FullName -To (Join-Path $Old $entry.Name)
    }
}

# Changes collectors\ over, one level further down: for wecom and qmx only what is not the collector's own data is
# moved aside, before the new version's files come in. A collector of another name is changed over whole, and a
# folder of another name that the new version does not have is left where it is (it may hold data); a file directly
# under collectors\ that the new version dropped is moved aside.
function Switch-Collectors {
    param(
        [Parameter(Mandatory = $true)][string]$Place,
        [Parameter(Mandatory = $true)][string]$Incoming,
        [Parameter(Mandatory = $true)][string]$Old,
        [Parameter(Mandatory = $true)][string]$Record
    )
    $newEntries = @(Get-ChildItem -LiteralPath $Incoming -Force)
    $names = @($newEntries | ForEach-Object { $_.Name })
    foreach ($entry in $newEntries) {
        $target = Join-Path $Place $entry.Name
        $merged = ($script:keptInCollector.ContainsKey($entry.Name) -and (Test-IsFolder $entry.FullName))
        if ($merged) {
            $keep = @($script:keptInCollector[$entry.Name])
            Make-Folder $target
            # Every other child of the collector's folder is moved aside before the new ones come in.
            foreach ($child in @(Get-ChildItem -LiteralPath $target -Force)) {
                if ($keep -contains $child.Name) { continue }
                Move-Recorded -Record $Record -From $child.FullName -To (Join-Path $Old ($entry.Name + '\' + $child.Name))
            }
            Switch-Children -Place $target -Incoming $entry.FullName -Old (Join-Path $Old $entry.Name) -Record $Record -Kept $keep
        } else {
            if (Test-Path -LiteralPath $target) { Move-Recorded -Record $Record -From $target -To (Join-Path $Old $entry.Name) }
            Move-Recorded -Record $Record -From $entry.FullName -To $target
        }
    }
    foreach ($entry in @(Get-ChildItem -LiteralPath $Place -Force)) {
        if ($names -contains $entry.Name) { continue }
        if (Test-IsFolder $entry.FullName) { continue }
        Move-Recorded -Record $Record -From $entry.FullName -To (Join-Path $Old $entry.Name)
    }
}

# ---------------------------------------------------------------- the list on GitHub

# The repository the list was fetched from, as owner/name; nothing where the address is not GitHub's.
function Get-RepoName {
    param([Parameter(Mandatory = $true)][string]$Address)
    $found = [regex]::Match($Address, '^https://github\.com/([^/]+)/([^/]+)/', [Text.RegularExpressions.RegexOptions]::IgnoreCase)
    if (-not $found.Success) { return '' }
    return ($found.Groups[1].Value + '/' + $found.Groups[2].Value)
}

# The list as GitHub has it now, from raw.githubusercontent.com, and where that fails from api.github.com. No other
# address is asked. Answers @{ Ok; Text; Detail }.
function Get-NewList {
    param([Parameter(Mandatory = $true)][string]$Repo)
    $slot = Join-Path $script:Root '.gzt-setup\fetched-list.md'
    $detail = ''
    try {
        Save-WebFile -Address ('https://raw.githubusercontent.com/' + $Repo + '/main/RELEASES.md') -OutFile $slot -TimeoutSeconds 30
        return @{ Ok = $true; Text = ([IO.File]::ReadAllText($slot, [Text.Encoding]::UTF8)); Detail = '' }
    } catch {
        $detail = Get-ErrorText $_
    }
    try {
        Save-WebFile -Address ('https://api.github.com/repos/' + $Repo + '/contents/RELEASES.md') -OutFile $slot -TimeoutSeconds 30
        $answer = [IO.File]::ReadAllText($slot, [Text.Encoding]::UTF8) | ConvertFrom-Json
        $coded = ([string](Get-Field $answer 'content')) -replace '\s', ''
        if ($coded -eq '') { throw 'the answer holds no content' }
        return @{ Ok = $true; Text = ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($coded))); Detail = '' }
    } catch {
        if ($detail -ne '') { $detail = $detail + '; ' }
        $detail = $detail + (Get-ErrorText $_)
    }
    return @{ Ok = $false; Text = ''; Detail = $detail }
}

# ---------------------------------------------------------------- the step

# What was put aside so that it can be put back, written down before the first move.
function Save-UpdatePlan {
    param([Parameter(Mandatory = $true)][string]$Folder, [Parameter(Mandatory = $true)]$Plan)
    Put-JsonFile -Path (Join-Path $Folder 'plan.json') -Value $Plan
}
function Read-UpdatePlan {
    param([Parameter(Mandatory = $true)][string]$Folder)
    $plan = @{ enabled = @{}; ran = $false; qmxRan = $false; oldVersion = '' }
    foreach ($which in $script:updateTasks) { $plan.enabled[$which] = $false }
    $read = Read-JsonFile (Join-Path $Folder 'plan.json')
    if ($null -eq $read) { return $plan }
    $enabled = Get-Field $read 'enabled'
    foreach ($which in $script:updateTasks) {
        if ((Get-Field $enabled $which) -eq $true) { $plan.enabled[$which] = $true }
    }
    if ((Get-Field $read 'ran') -eq $true) { $plan.ran = $true }
    if ((Get-Field $read 'qmxRan') -eq $true) { $plan.qmxRan = $true }
    $plan.oldVersion = [string](Get-Field $read 'oldVersion')
    return $plan
}

# Puts an update that was cut short back as it was, as far as what was written down says.
function Undo-Update {
    param([Parameter(Mandatory = $true)][string]$Folder)
    $record = Join-Path $Folder 'moved.txt'
    if (-not (Test-IsFile $record)) { return }
    $plan = Read-UpdatePlan $Folder
    Undo-Moves -Folder $Folder
    foreach ($which in $script:updateTasks) {
        $name = Get-TaskName $which
        if ($plan.enabled[$which] -and (Get-TaskState $name) -eq 'disabled') { Enable-Task $name }
    }
    # The workbench that ran before the update was cut short is running again, as at the end of one that failed.
    if ($plan.ran) {
        $notHealthy = Start-Workbench
        if ($null -ne $notHealthy) { Say (Msg 'update.not.started' $notHealthy.Message) }
    }
    # And the capture of the chat client's channel is started again where it ran before and does not run now. Where the
    # pause before the change-over never came to anything it still runs, and it is left alone.
    if ($plan.qmxRan) {
        if (@(Get-OwnQmxCollectorProcess).Count -eq 0) { $null = Resume-QmxAfterUpdate }
        else { $null = Undo-QmxPauseLeft }
    }
    Put-TextFile -Path (Join-Path $Folder 'rolled-back.txt') -Text (Get-TimeText)
}

function Get-InstalledVersion {
    $version = [string](Get-Field (Read-JsonFile (Join-Path $script:Root 'package.json')) 'version')
    if ($version -notmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$') { return '' }
    return $version
}

function Invoke-StepUpdate {
    $root = $script:Root
    # An update that was cut short is put back first.
    foreach ($left in @(Get-UnfinishedUpdates)) {
        Say (Msg 'update.resuming' (Split-Path -Leaf $left))
        Undo-Update -Folder $left
    }

    # 1. The repository, from the list that is here.
    $localList = Join-Path $root '.gzt-setup\RELEASES.md'
    try {
        $local = Read-Manifest -Path $localList
    } catch {
        return (Fail (Msg 'check.manifest.broken' $_.Exception.Message))
    }
    $repo = Get-RepoName -Address $local.Components.gzt.Url
    if ($repo -eq '') { return (Fail (Msg 'update.no.repo')) }

    # 2. The new list.
    $fetched = Get-NewList -Repo $repo
    if (-not $fetched.Ok) { return (Fail (Msg 'update.no.github' $repo (Hide-Private $fetched.Detail))) }
    try {
        # Read from a file, as the installer always reads it.
        $slot = Join-Path $root '.gzt-setup\RELEASES.new.md'
        Put-TextFile -Path $slot -Text $fetched.Text
        $new = Read-Manifest -Path $slot
    } catch {
        return (Fail (Msg 'update.new.list.broken' $_.Exception.Message))
    }

    # 3. The versions.
    $installed = Get-InstalledVersion
    if ($installed -eq '') { return (Fail (Msg 'update.no.version')) }
    $wanted = $new.Components.gzt.Version
    if (-not (Test-VersionAfter $wanted $installed)) {
        Say (Msg 'update.current.detail' $installed $wanted)
        return (Ok (Msg 'update.current' $installed) '')
    }
    Say (Msg 'update.found' $installed $wanted)

    # 4. The zip of the new version.
    $label = Msg 'update.name.tree' $wanted
    $got = Get-ListedFile -Row $new.Components.gzt -Mirrors $new.Mirrors.gzt -Folder (Get-DownloadsFolder)
    if (-not $got.Ok) {
        if ($got.Reason -eq 'hash') { return (Fail (Msg 'update.hash.refused' $label)) }
        $detail = $got.Detail
        if ($detail -eq '') { $detail = 'no address could be reached' }
        return (Fail (Msg 'update.download.failed' $label (Hide-Private $detail)))
    }
    if ($got.Fetched) { Say (Msg 'runtime.fetched' $label) } else { Say (Msg 'runtime.cached' $label) }
    $stamp = Get-Stamp
    $work = Join-Path $root ('.gzt-setup\update-' + $stamp)
    $fresh = Join-Path $work 'new'
    $old = Join-Path $work 'old'
    $record = Join-Path $work 'moved.txt'
    try {
        Expand-ListedFile -Zip $got.File -Folder $fresh
    } catch {
        return (Fail (Msg 'update.zip.wrong' $label (Get-ErrorText $_)))
    }
    $newVersion = [string](Get-Field (Read-JsonFile (Join-Path $fresh 'package.json')) 'version')
    if ($newVersion -ne $wanted -or -not (Test-IsFile (Join-Path $fresh 'installer\setup.ps1'))) {
        return (Fail (Msg 'update.zip.not.version' $label $wanted))
    }

    # 5. What would start the workbench again is disabled, and what runs is stopped. What was so is written down
    #    first (the plan of this update), and the record of moves is begun empty.
    $enabled = @{}
    $states = @{}
    foreach ($which in $script:updateTasks) {
        $enabled[$which] = $false
        $states[$which] = 'absent'
    }
    foreach ($which in $script:updateTasks) {
        $states[$which] = Get-TaskState (Get-TaskName $which)
        $enabled[$which] = ($states[$which] -ne 'absent' -and $states[$which] -ne 'disabled')
    }
    $ran = @(@(Get-OwnWorkbenchProcess) | Where-Object { $null -ne $_ }).Count -gt 0
    $qmxRan = @(Get-OwnQmxCollectorProcess).Count -gt 0
    Save-UpdatePlan -Folder $work -Plan @{ enabled = $enabled; ran = $ran; qmxRan = $qmxRan; oldVersion = $installed }

    # From step 5 on, whatever fails is put back.
    $putBack = @{ record = $record; work = $work; enabled = $enabled; ran = $ran; qmxRan = $qmxRan; installed = $installed; ranDeps = $false; ranRuntime = $false }
    Put-TextFile -Path $record -Text ''
    $answer = $null
    $notResumed = ''
    try {
        foreach ($which in $script:updateTasks) {
            if ($states[$which] -ne 'absent') { Disable-Task (Get-TaskName $which) }
        }
        if ($ran) { $null = Stop-Workbench }
        # The collector of the chat client's channel runs code that is about to be changed over, and so does the client's page:
        # it is paused first. The collector ends and closes the client, which keeps its login, and is started again below.
        if ($qmxRan) {
            $paused = Pause-QmxCapture
            if ($null -ne $paused) { throw (New-Object System.Exception($paused.Message)) }
        }
        # 6. The tree is changed over.
        Switch-Children -Place $root -Incoming $fresh -Old $old -Record $record -Kept $script:keptAtRoot
        if (Test-IsFolder (Join-Path $fresh 'collectors')) {
            Switch-Collectors -Place (Join-Path $root 'collectors') -Incoming (Join-Path $fresh 'collectors') -Old (Join-Path $old 'collectors') -Record $record
        }
        # The new list takes the place of the old one, as a move like the others.
        Move-Recorded -Record $record -From $localList -To (Join-Path $old 'RELEASES.md')
        Put-TextFile -Path $localList -Text $fetched.Text

        # What the new version needs beside it, and what is made of it, as the steps do them.
        $stamps = [string](Get-Content -LiteralPath (Join-Path $root '.gzt-setup\installed.json') -Raw -ErrorAction SilentlyContinue)
        $answer = Invoke-Runtime $new
        $putBack.ranRuntime = ([string](Get-Content -LiteralPath (Join-Path $root '.gzt-setup\installed.json') -Raw -ErrorAction SilentlyContinue) -ne $stamps)
        if ($answer.Status -ne 'ok') { throw (New-Object System.Exception('stopped')) }
        $putBack.ranDeps = $true
        $answer = Invoke-StepDeps
        if ($answer.Status -ne 'ok') { throw (New-Object System.Exception('stopped')) }
        $answer = Invoke-StepBuild
        if ($answer.Status -ne 'ok') { throw (New-Object System.Exception('stopped')) }

        foreach ($which in $script:updateTasks) {
            if ($enabled[$which]) { Enable-Task (Get-TaskName $which) }
        }
        if ($ran) {
            $notHealthy = Start-Workbench
            if ($null -ne $notHealthy) { $answer = $notHealthy; throw (New-Object System.Exception('stopped')) }
        }
        # Last, because nothing is put back for it: the capture of the chat client's channel that was paused above.
        if ($qmxRan) { $notResumed = Resume-QmxAfterUpdate }
    } catch {
        $reason = ''
        if ($null -ne $answer -and $answer.Status -ne 'ok') { $reason = $answer.Message }
        if ($reason -eq '') { $reason = (Get-ErrorText $_) }
        if ($reason -eq 'stopped') { $reason = (Msg 'update.stopped') }
        return (Undo-RunningUpdate $putBack $reason)
    }
    Put-TextFile -Path (Join-Path $work 'finished.txt') -Text (Get-TimeText)
    $done = Msg 'update.done' $installed $wanted ('.gzt-setup\update-' + $stamp + '\old')
    if ($notResumed -ne '') { $done = $done + ' ' + $notResumed }
    return (Ok $done 'doctor')
}

# Puts everything back after an update that failed from its fifth step on, and answers that the old version is back.
function Undo-RunningUpdate {
    param([Parameter(Mandatory = $true)]$PutBack, [Parameter(Mandatory = $true)][string]$Reason)
    Say (Msg 'update.rolling.back')
    Undo-Moves -Folder $PutBack.work
    $notRestored = ''
    # The new version may have changed what is kept at the root: the runtime and the dependencies are brought back to
    # what the old version's list and lock say (its pages were never removed: they come back with their folder).
    if ($PutBack.ranRuntime) {
        try {
            $oldList = Read-Manifest -Path (Join-Path $script:Root '.gzt-setup\RELEASES.md')
            $back = Invoke-Runtime $oldList
            if ($back.Status -ne 'ok') { $notRestored = Msg 'update.not.restored.runtime' }
        } catch {
            $notRestored = Msg 'update.not.restored.runtime'
        }
    }
    if ($notRestored -eq '' -and $PutBack.ranDeps) {
        $back = Invoke-StepDeps
        if ($back.Status -ne 'ok') { $notRestored = Msg 'update.not.restored.deps' }
    }
    foreach ($which in $script:updateTasks) {
        $name = Get-TaskName $which
        if ($PutBack.enabled[$which] -and (Get-TaskState $name) -eq 'disabled') { Enable-Task $name }
    }
    if ($PutBack.ran) {
        $notHealthy = Start-Workbench
        if ($null -ne $notHealthy) {
            if ($notRestored -ne '') { $notRestored = $notRestored + ' ' }
            $notRestored = $notRestored + (Msg 'update.not.started' $notHealthy.Message)
        }
    }
    # The capture of the chat client's channel that was paused is started again; where that is for the person to do,
    # it is among what was not put back. Where the pause itself was what failed, the capture still runs and it is not
    # started a second time; but the marker the launcher wrote first is turned again, or the capture would stop for good
    # once the collector ends (found in review on 2026-12-28, a second time).
    if ($PutBack.qmxRan) {
        if (@(Get-OwnQmxCollectorProcess).Count -eq 0) {
            $notResumed = Resume-QmxAfterUpdate
            if ($notResumed -ne '') { $notRestored = $notRestored + ' ' + $notResumed }
        } else {
            $left = Undo-QmxPauseLeft
            if ($null -ne $left) { $notRestored = $notRestored + ' ' + $left.Message }
        }
    }
    Put-TextFile -Path (Join-Path $PutBack.work 'rolled-back.txt') -Text (Get-TimeText)
    return (Fail (Msg 'update.rolledback' $PutBack.installed $Reason $notRestored))
}
