# Updating the workbench to the version the list on GitHub names. Nothing is removed on the way: what the new version
# replaces is moved into .gzt-setup\update-<stamp>\old, and every move is written down (moved.txt) before it is made.
#
#   1. the repository is read from the address of the list the root already has
#   2. the new list is read from GitHub's own two addresses, and nowhere else
#   3. its version is compared with the installed one: equal or older, and nothing is done
#   4. the zip is fetched and told by its hash, unzipped into update-<stamp>\new, and looked at
#   5. which tasks were enabled is written down, they are disabled, and the workbench and collectors are stopped
#   6. the tree is changed over (kept folders stay; collectors are changed over one level down)
#   7. the new list takes the place of the old one; runtime, deps and build run as the steps do
#   8. the tasks that were enabled are enabled again, and the workbench is started if it ran
# From 5 on, whatever fails is put back as it was (in the reverse order of the moves), and the answer says so. A run
# that is cut short leaves its folder behind with moved.txt and no word that it ended: the next update puts that one
# back first, and check and doctor say it is there.
#
# ASCII only: Windows PowerShell 5.1 misreads BOM-less files with non-ASCII text.

# What an update leaves where it is, at the root of the install.
$script:keptAtRoot = @('.gzt-setup', 'config', 'data', 'logs', 'runtime', 'secrets', 'node_modules', 'collectors')
# What it leaves inside each collector's folder: the archive, the logs, and any existing config/tap folder.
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

# The tasks an update disables before the tree is changed and enables again after it (including legacy qmxWatchdog if present).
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
# moved aside, before the new version's files come in.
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

function Get-RepoName {
    param([Parameter(Mandatory = $true)][string]$Address)
    $found = [regex]::Match($Address, '^https://github\.com/([^/]+)/([^/]+)/', [Text.RegularExpressions.RegexOptions]::IgnoreCase)
    if (-not $found.Success) { return '' }
    return ($found.Groups[1].Value + '/' + $found.Groups[2].Value)
}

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

function Save-UpdatePlan {
    param([Parameter(Mandatory = $true)][string]$Folder, [Parameter(Mandatory = $true)]$Plan)
    Put-JsonFile -Path (Join-Path $Folder 'plan.json') -Value $Plan
}
function Read-UpdatePlan {
    param([Parameter(Mandatory = $true)][string]$Folder)
    $plan = @{ enabled = @{}; ran = $false; oldVersion = '' }
    foreach ($which in $script:updateTasks) { $plan.enabled[$which] = $false }
    $read = Read-JsonFile (Join-Path $Folder 'plan.json')
    if ($null -eq $read) { return $plan }
    $enabled = Get-Field $read 'enabled'
    foreach ($which in $script:updateTasks) {
        if ((Get-Field $enabled $which) -eq $true) { $plan.enabled[$which] = $true }
    }
    if ((Get-Field $read 'ran') -eq $true) { $plan.ran = $true }
    $plan.oldVersion = [string](Get-Field $read 'oldVersion')
    return $plan
}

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
    if ($plan.ran) {
        $notHealthy = Start-Workbench
        if ($null -ne $notHealthy) { Say (Msg 'update.not.started' $notHealthy.Message) }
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

    # 5. Disable recurring tasks and stop own processes before swapping files.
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
    Save-UpdatePlan -Folder $work -Plan @{ enabled = $enabled; ran = $ran; oldVersion = $installed }

    $putBack = @{ record = $record; work = $work; enabled = $enabled; ran = $ran; installed = $installed; ranDeps = $false; ranRuntime = $false }
    Put-TextFile -Path $record -Text ''
    $answer = $null
    try {
        foreach ($which in $script:updateTasks) {
            if ($states[$which] -ne 'absent') { Disable-Task (Get-TaskName $which) }
        }
        if ($ran) { $null = Stop-Workbench }
        $null = Stop-Collector
        $null = Stop-QmxCollector

        # 6. The tree is changed over.
        Switch-Children -Place $root -Incoming $fresh -Old $old -Record $record -Kept $script:keptAtRoot
        if (Test-IsFolder (Join-Path $fresh 'collectors')) {
            Switch-Collectors -Place (Join-Path $root 'collectors') -Incoming (Join-Path $fresh 'collectors') -Old (Join-Path $old 'collectors') -Record $record
        }
        Move-Recorded -Record $record -From $localList -To (Join-Path $old 'RELEASES.md')
        Put-TextFile -Path $localList -Text $fetched.Text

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
    } catch {
        $reason = ''
        if ($null -ne $answer -and $answer.Status -ne 'ok') { $reason = $answer.Message }
        if ($reason -eq '') { $reason = (Get-ErrorText $_) }
        if ($reason -eq 'stopped') { $reason = (Msg 'update.stopped') }
        return (Undo-RunningUpdate $putBack $reason)
    }
    Put-TextFile -Path (Join-Path $work 'finished.txt') -Text (Get-TimeText)
    $done = Msg 'update.done' $installed $wanted ('.gzt-setup\update-' + $stamp + '\old')
    return (Ok $done 'doctor')
}

function Undo-RunningUpdate {
    param([Parameter(Mandatory = $true)]$PutBack, [Parameter(Mandatory = $true)][string]$Reason)
    Say (Msg 'update.rolling.back')
    Undo-Moves -Folder $PutBack.work
    $notRestored = ''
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
    Put-TextFile -Path (Join-Path $PutBack.work 'rolled-back.txt') -Text (Get-TimeText)
    return (Fail (Msg 'update.rolledback' $PutBack.installed $Reason $notRestored))
}
