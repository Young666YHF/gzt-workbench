# The two steps in which the person types something of their own: the sign-in (the passphrase, twice) and the mailbox
# (the account and the password of its client). Neither is ever typed into the conversation: each goes into a window
# this installer opens on the desktop, where one of the workbench's own commands asks for it without echoing.
#
# A step with a window ends by a fact (the passphrase is set; the mailbox is switched on and has its account), not by
# the window closing: the window of the passphrase stays open after the work is done, until a key is pressed. So the
# fact is asked first, and the window is only what is done about its absence.
#
# ASCII only: Windows PowerShell 5.1 misreads BOM-less files with non-ASCII text.

# Whether the window a run before opened for a step is still open. The number of a process can be given to another
# program since: it must still be the cmd.exe that was started with the workbench's command.
function Test-WindowOpen {
    param($Window, [string]$ScriptPath)
    if ($null -eq $Window -or [int]$Window.Pid -le 0) { return $false }
    $alive = @(Get-ProcessesNamed @('cmd.exe') | Where-Object { [int]$_.ProcessId -eq [int]$Window.Pid })
    if ($alive.Count -eq 0) { return $false }
    try {
        $line = [string](Get-Field $alive[0] 'CommandLine')
        if ($line -eq '') { return $true }
        return ($line.IndexOf($ScriptPath, [StringComparison]::OrdinalIgnoreCase) -ge 0)
    } catch {
        return $true
    }
}

# Opens a console window with a title of its own, running one of the workbench's commands.
function Open-TypingWindow {
    param([Parameter(Mandatory = $true)][string]$ScriptRelative, [Parameter(Mandatory = $true)][string]$Title)
    $scriptPath = Join-Path $script:Root $ScriptRelative
    if (-not (Test-IsFile $scriptPath)) { throw ('the command of the window is not there: ' + $ScriptRelative) }
    # The title comes first on the command line, so that cmd.exe takes the rest as it is written.
    $command = '/c title "' + $Title + '" & call "' + $scriptPath + '"'
    $process = Start-Process -FilePath 'cmd.exe' -ArgumentList $command -WorkingDirectory $script:Root -PassThru -ErrorAction Stop
    return @{ Step = ''; Pid = [int]$process.Id; At = (Get-TimeText) }
}

# What a step with a window answers, given that its fact does not hold:
#   without -Done  one window is open (not a second one), and the person is told what to type in it;
#   with -Done     the window still open is waited for; no window (the last one did not do it) opens a new one.
function Invoke-TypingStep {
    param(
        [Parameter(Mandatory = $true)][string]$Step,
        [Parameter(Mandatory = $true)][string]$ScriptRelative,
        [Parameter(Mandatory = $true)][string]$Title,
        [Parameter(Mandatory = $true)][string]$NotInteractive,
        [Parameter(Mandatory = $true)][string]$Opened,
        [Parameter(Mandatory = $true)][string]$Already,
        [Parameter(Mandatory = $true)][string]$Waiting,
        [Parameter(Mandatory = $true)][string]$Again
    )
    $state = Read-StateFile
    $windowOpen = Test-WindowOpen $state.Window (Join-Path $script:Root $ScriptRelative)
    if ($Done -and $windowOpen) { return (NeedsUser $Waiting) }
    if (-not $Done -and $windowOpen) { return (NeedsUser $Already) }
    if (-not [Environment]::UserInteractive) { return (Fail $NotInteractive) }
    try {
        $window = Open-TypingWindow -ScriptRelative $ScriptRelative -Title $Title
    } catch {
        $reason = Get-ErrorText $_
        if ($reason.StartsWith('the command of the window is not there')) { return (Fail (Msg 'window.script.missing' $ScriptRelative)) }
        return (Fail (Msg 'window.failed' $reason))
    }
    $window.Step = $Step
    $state = Read-StateFile
    $state.Window = $window
    Save-StateFile $state
    if ($Done) { return (NeedsUser $Again) }
    return (NeedsUser $Opened)
}

function Clear-TypingWindow {
    $state = Read-StateFile
    if ($null -ne $state.Window) {
        $state.Window = $null
        Save-StateFile $state
    }
}

# ---------------------------------------------------------------- signin

function Invoke-StepSignin {
    $node = Get-NodeExe
    if (-not $node) { return (Fail (Msg 'node.missing')) }
    $set = $false
    try { $set = Test-PassphraseSet }
    catch { return (Fail (Msg 'signin.db.failed' (Get-ErrorText $_))) }
    if ($set) {
        $null = Clear-TypingWindow
        if ($Done) { return (Ok (Msg 'signin.done.window') 'start') }
        return (Ok (Msg 'signin.done') 'start')
    }
    $title = Msg 'window.title.signin'
    $notInteractive = Msg 'signin.not.interactive'
    $opened = Msg 'signin.window.opened'
    $already = Msg 'signin.window.already'
    $waiting = Msg 'signin.still.waiting'
    $again = Msg 'signin.again'
    return (Invoke-TypingStep -Step 'signin' -ScriptRelative 'scripts\reset-password.cmd' -Title $title -NotInteractive $notInteractive -Opened $opened -Already $already -Waiting $waiting -Again $again)
}

# ---------------------------------------------------------------- mail

# The fact of the mailbox step: the channel is switched on and names its account.
function Test-MailConnected {
    $mail = Get-Field (Get-Settings) 'mail'
    $enabled = Get-Field $mail 'enabled'
    $account = [string](Get-Field $mail 'user')
    return (($enabled -eq $true) -and ($account.Trim() -ne ''))
}

function Invoke-StepMail {
    $root = $script:Root
    if (-not $Done) {
        # The server is written before anything is typed: the command of the window refuses an account without one.
        $node = Get-NodeExe
        if (-not $node) { return (Fail (Msg 'node.missing')) }
        if (-not (Test-IsFile (Get-SettingsPath))) {
            $example = Join-Path $root 'config\app.example.json'
            if (-not (Test-IsFile $example)) { return (Fail (Msg 'configure.example.missing')) }
            Make-Folder (Split-Path -Parent (Get-SettingsPath))
            [IO.File]::WriteAllText((Get-SettingsPath), [IO.File]::ReadAllText($example, [Text.Encoding]::UTF8), (New-Object System.Text.UTF8Encoding($false)))
        }
        $written = Set-Setting -Node $node -Key 'mail.host' -Value $Server.Trim()
        if ($written.Code -ne 0) { return (Fail (Msg 'mail.write.failed' (Get-LastLine $written.Text))) }
        Say (Msg 'mail.host.set')
    }

    if (Test-MailConnected) {
        $null = Clear-TypingWindow
        if (-not $Done) { return (Ok (Msg 'mail.already') 'wecom') }
        # With -Done the workbench is started again, so that the mailbox is read from now on.
        $restart = Restart-WorkbenchIfRunning
        if ($null -ne $restart.Answer) { return (Fail (Msg 'mail.restart.failed' $restart.Answer.Message)) }
        if ($restart.Ran) { return (Ok (Msg 'mail.done.restarted') 'wecom') }
        return (Ok (Msg 'mail.done.not.running') 'wecom')
    }

    $title = Msg 'window.title.mail'
    $notInteractive = Msg 'mail.not.interactive'
    $opened = Msg 'mail.window.opened'
    $already = Msg 'mail.window.already'
    $waiting = Msg 'mail.still.waiting'
    $again = Msg 'mail.again'
    return (Invoke-TypingStep -Step 'mail' -ScriptRelative 'scripts\set-mail.cmd' -Title $title -NotInteractive $notInteractive -Opened $opened -Already $already -Waiting $waiting -Again $again)
}
