# What every step of the installer stands on: where the root is, how a line reaches the person and how the answer
# reaches the agent, the progress file, and the questions the installer asks of this machine and of the programs on
# it. The steps themselves are in the other files of this folder.
#
# The questions to the system are asked here and nowhere else, each in a function of its own: Get-MachineFacts,
# Get-FreeMemoryBytes, Get-PortOwner, Get-TaskState, Enable-Task, Disable-Task, Open-WorkbenchPage, Get-PythonCommand,
# Get-ProcessesNamed (the process table) and End-Process (the one place a process is ended), and where the client of a
# channel is (Get-ClientFromProcesses, Get-ClientFromShortcuts, Get-InstalledPrograms). A rehearsal of the installer (installer\test) answers them its own way by appending functions of
# the same names to its copy of this file, which is why nothing else may define a function a second time.
#
# ASCII only: Windows PowerShell 5.1 misreads BOM-less files with non-ASCII text. Every sentence shown to a person is
# in messages.json beside this file, and is asked for by name through Msg.

$script:LibDir = $PSScriptRoot
$script:Root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$script:messages = @{}
# The suffix of the names of the scheduled tasks, as the command line gave it. A name of its own: a variable of the
# script's scope that differed from the parameter TaskSuffix only in case would be that parameter.
$script:suffix = ''
# Whether the standard output is a console of a person (the lines go to the host, which knows Unicode) or a pipe or a
# file of a program (the bytes are written as UTF-8, whatever the console's code page is).
$script:toConsole = $false
$script:outStream = $null
$script:oemEncoding = $null

# ---------------------------------------------------------------- what reaches the person and the agent

# The room under the person's profile and the account's own name are not for the agent's conversation: wherever they
# stand in a line, a placeholder stands instead.
function Hide-Private {
    param([string]$Text)
    if ($null -eq $Text -or $Text -eq '') { return '' }
    $hidden = $Text
    $profile_ = $env:USERPROFILE
    if ($profile_) { $hidden = [regex]::Replace($hidden, [regex]::Escape($profile_), '%USERPROFILE%', [Text.RegularExpressions.RegexOptions]::IgnoreCase) }
    $account = $env:USERNAME
    if ($account) {
        $hidden = [regex]::Replace($hidden, '(?i)(\\Users\\)' + [regex]::Escape($account) + '(?=$|[^A-Za-z0-9._ -])', '$1%USERNAME%')
        $domain = $env:USERDOMAIN
        if ($domain) { $hidden = [regex]::Replace($hidden, '(?i)\b' + [regex]::Escape($domain) + '\\' + [regex]::Escape($account) + '\b', '%USERDOMAIN%\%USERNAME%') }
    }
    return $hidden
}

function Write-Line {
    param([string]$Text)
    $line = Hide-Private $Text
    if ($script:toConsole) {
        Write-Host $line
        return
    }
    if ($null -eq $script:outStream) { $script:outStream = [Console]::OpenStandardOutput() }
    $bytes = [Text.Encoding]::UTF8.GetBytes($line + [char]10)
    $script:outStream.Write($bytes, 0, $bytes.Length)
    $script:outStream.Flush()
}

# One line for the person, in Chinese, beginning with the mark every such line carries.
function Say {
    param([string]$Text)
    Write-Line ('[gzt] ' + $Text)
}

function Import-Messages {
    param([Parameter(Mandatory = $true)][string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw 'messages.json is not beside the installer' }
    $table = @{}
    $read = [IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8) | ConvertFrom-Json
    foreach ($one in $read.PSObject.Properties) { $table[$one.Name] = [string]$one.Value }
    return $table
}

# A sentence of messages.json by name, with what its places take after it.
function Msg {
    # No [Parameter()] here: with one, a function takes no argument outside its parameters, and the places of the
    # sentence are exactly that.
    param([string]$Key)
    if (-not $script:messages.ContainsKey($Key)) { throw ('there is no sentence named ' + $Key) }
    $text = $script:messages[$Key]
    if ($args.Count -gt 0) { $text = $text -f ([object[]]$args) }
    return $text
}

# A text as one string of JSON: what must be escaped is, and the rest stands as it is, in UTF-8.
function ConvertTo-JsonString {
    param([Parameter(Mandatory = $true)][AllowEmptyString()][string]$Text)
    $built = New-Object System.Text.StringBuilder
    [void]$built.Append('"')
    foreach ($ch in $Text.ToCharArray()) {
        $code = [int]$ch
        if ($ch -eq [char]34) { [void]$built.Append('\"') }
        elseif ($ch -eq [char]92) { [void]$built.Append('\\') }
        elseif ($ch -eq [char]10) { [void]$built.Append('\n') }
        elseif ($ch -eq [char]13) { [void]$built.Append('\r') }
        elseif ($ch -eq [char]9) { [void]$built.Append('\t') }
        elseif ($code -lt 0x20) { [void]$built.Append(('\u{0:x4}' -f $code)) }
        else { [void]$built.Append($ch) }
    }
    [void]$built.Append('"')
    return $built.ToString()
}

# What a step answers: ok, needs_user or fail, the sentence for the person, and the step that comes next after an ok.
function New-Result {
    param([Parameter(Mandatory = $true)][string]$Status, [Parameter(Mandatory = $true)][AllowEmptyString()][string]$Message, [string]$Next = '')
    return @{ Status = $Status; Message = $Message; Next = $Next }
}
function Ok { param([string]$Message, [string]$Next = '') return (New-Result 'ok' $Message $Next) }
function Fail { param([string]$Message) return (New-Result 'fail' $Message '') }
function NeedsUser { param([string]$Message) return (New-Result 'needs_user' $Message '') }

# The whole answer as the agent reads it: the sentence once more for a person at the console, then the one line.
function Write-Answer {
    param([Parameter(Mandatory = $true)][AllowEmptyString()][string]$Step, [Parameter(Mandatory = $true)]$Result)
    foreach ($part in @($Result.Message -split '[\r\n]+')) { if ($part -ne '') { Say $part } }
    $json = '{"step":' + (ConvertTo-JsonString $Step) + ',"status":' + (ConvertTo-JsonString $Result.Status) + ',"message":' + (ConvertTo-JsonString $Result.Message) + ',"next":' + (ConvertTo-JsonString $Result.Next) + '}'
    Write-Line ('gzt-result: ' + $json)
}

# What an error says, without its stack: for the sentence of a step that did not end.
function Get-ErrorText {
    param([Parameter(Mandatory = $true)]$ErrorRecord)
    $text = [string]$ErrorRecord.Exception.Message
    $text = $text -replace '[\r\n]+', ' '
    if ($text.Length -gt 400) { $text = $text.Substring(0, 400) }
    # Without the full stop a sentence of Windows ends with: it stands inside a sentence of the installer's own.
    return $text.Trim().TrimEnd('.', [char]0x3002)
}

function Initialize-Installer {
    try { $script:toConsole = -not [Console]::IsOutputRedirected } catch { $script:toConsole = $false }
    $script:messages = Import-Messages (Join-Path $script:LibDir 'messages.json')
}

# ---------------------------------------------------------------- files

function Test-IsFile {
    param([Parameter(Mandatory = $true)][string]$Path)
    return (Test-Path -LiteralPath $Path -PathType Leaf)
}
function Test-IsFolder {
    param([Parameter(Mandatory = $true)][string]$Path)
    return (Test-Path -LiteralPath $Path -PathType Container)
}

function Make-Folder {
    param([Parameter(Mandatory = $true)][string]$Path)
    $null = [IO.Directory]::CreateDirectory($Path)
}

# A name for a folder of this moment: two of a second are told apart by a counter.
$script:stampCount = 0
function Get-Stamp {
    $script:stampCount++
    return ((Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + $script:stampCount.ToString('00'))
}

function Get-TimeText {
    return (Get-Date -Format 'yyyy-MM-ddTHH:mm:ssK')
}

# The text as a file, in the place of what stood there: written to a fixed temporary slot first and then moved over,
# so that a file is never half of anything. Nothing is removed on the way.
function Put-TextFile {
    param([Parameter(Mandatory = $true)][string]$Path, [Parameter(Mandatory = $true)][AllowEmptyString()][string]$Text)
    Make-Folder (Split-Path -Parent $Path)
    $slot = $Path + '.tmp'
    [IO.File]::WriteAllText($slot, $Text, (New-Object System.Text.UTF8Encoding($false)))
    if (Test-IsFile $Path) { [IO.File]::Replace($slot, $Path, [NullString]::Value) } else { [IO.File]::Move($slot, $Path) }
}

function Put-JsonFile {
    param([Parameter(Mandatory = $true)][string]$Path, [Parameter(Mandatory = $true)]$Value)
    Put-TextFile -Path $Path -Text ((ConvertTo-Json -InputObject $Value -Depth 8) + [char]10)
}

# A JSON file as it was read, or nothing where there is none or it cannot be read: a file that is not whole is as good
# as no file, and is never an error of its own.
function Read-JsonFile {
    param([Parameter(Mandatory = $true)][string]$Path)
    if (-not (Test-IsFile $Path)) { return $null }
    try {
        return ([IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8) | ConvertFrom-Json)
    } catch {
        return $null
    }
}

# The value of a field of an object read from JSON; nothing where the object or the field is not there.
function Get-Field {
    param($Object, [Parameter(Mandatory = $true)][string]$Name)
    if ($null -eq $Object) { return $null }
    $property = $Object.PSObject.Properties[$Name]
    if ($null -eq $property) { return $null }
    return $property.Value
}

# The last lines of a text file, each cut to a length a person reads, in the encoding the file was written in.
function Get-FileTail {
    param([Parameter(Mandatory = $true)][string]$Path, [int]$Count = 10, [int]$Width = 300, [string]$Encoding = 'utf8')
    if (-not (Test-IsFile $Path)) { return @() }
    try {
        $all = [IO.File]::ReadAllLines($Path, (Get-TextEncoding $Encoding))
    } catch {
        return @()
    }
    $lines = @($all | Where-Object { $_.Trim() -ne '' })
    if ($lines.Length -gt $Count) { $lines = @($lines[($lines.Length - $Count)..($lines.Length - 1)]) }
    $cut = @()
    foreach ($line in $lines) {
        if ($line.Length -gt $Width) { $line = $line.Substring(0, $Width) + ' ...' }
        $cut += $line.TrimEnd()
    }
    return $cut
}

# ---------------------------------------------------------------- the progress file

# What a run leaves for the next one. A file that is missing or cannot be read is as good as empty, never an error.
function Read-StateFile {
    $state = @{ Schema = 1; TaskSuffix = ''; Steps = @{}; Window = $null }
    $read = Read-JsonFile (Join-Path $script:Root '.gzt-setup\state.json')
    if ($null -eq $read) { return $state }
    if ([int](Get-Field $read 'schema') -ne 1) { return $state }
    $suffix = Get-Field $read 'taskSuffix'
    if ($null -ne $suffix) { $state.TaskSuffix = [string]$suffix }
    $steps = Get-Field $read 'steps'
    if ($null -ne $steps) {
        foreach ($one in $steps.PSObject.Properties) {
            $note = @{ At = ''; Status = '' }
            if ($null -ne $one.Value) {
                $note.At = [string](Get-Field $one.Value 'at')
                $note.Status = [string](Get-Field $one.Value 'status')
            }
            $state.Steps[$one.Name] = $note
        }
    }
    $window = Get-Field $read 'window'
    if ($null -ne $window) {
        $state.Window = @{ Step = [string](Get-Field $window 'step'); Pid = [int](Get-Field $window 'pid'); At = [string](Get-Field $window 'at') }
    }
    return $state
}

function Save-StateFile {
    param([Parameter(Mandatory = $true)]$State)
    $steps = @{}
    foreach ($name in $State.Steps.Keys) { $steps[$name] = @{ at = $State.Steps[$name].At; status = $State.Steps[$name].Status } }
    $window = $null
    if ($null -ne $State.Window) { $window = @{ step = $State.Window.Step; pid = $State.Window.Pid; at = $State.Window.At } }
    # Names in small letters in the file, as the file is read.
    Put-JsonFile -Path (Join-Path $script:Root '.gzt-setup\state.json') -Value @{ schema = 1; taskSuffix = $script:suffix; steps = $steps; window = $window }
}

# Writes down that a step ended with a status, and with it the suffix this root works with.
function Record-Step {
    param([Parameter(Mandatory = $true)][string]$Step, [Parameter(Mandatory = $true)][string]$Status)
    $state = Read-StateFile
    $state.Steps[$Step] = @{ At = (Get-TimeText); Status = $Status }
    Save-StateFile $state
    return $state
}

# ---------------------------------------------------------------- the settings of the workbench

function Get-SettingsPath {
    return (Join-Path $script:Root 'config\app.json')
}

function Get-Settings {
    return (Read-JsonFile (Get-SettingsPath))
}

# The port the workbench of this root listens on: its own setting where it is a whole number, 17800 otherwise.
function Get-PortNumber {
    $port = Get-Field (Get-Settings) 'port'
    if ($null -eq $port) { return 17800 }
    $number = 0
    if (-not [double]::TryParse([string]$port, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, ([ref]$number))) { return 17800 }
    if ($number -ne [math]::Floor($number) -or $number -lt 1 -or $number -gt 65535) { return 17800 }
    return [int]$number
}

# The node.exe that runs the installer's own small tools: the one every script of the workbench starts it with, found
# in the same order (scripts\node-path.ps1). Nothing where there is none.
function Get-NodeExe {
    $helper = Join-Path $script:Root 'scripts\node-path.ps1'
    if (-not (Test-IsFile $helper)) { return $null }
    . $helper
    return (Resolve-NodeExe -Root $script:Root)
}

# One setting written through installer\lib\config.mjs, merged into the file and nothing else touched.
function Set-Setting {
    param([Parameter(Mandatory = $true)][string]$Node, [Parameter(Mandatory = $true)][string]$Key, [Parameter(Mandatory = $true)][AllowEmptyString()][string]$Value, [switch]$Json)
    $arguments = @((Join-Path $script:LibDir 'config.mjs'), 'set', (Get-SettingsPath), $Key, $Value)
    if ($Json) { $arguments += '--json' }
    $run = Invoke-Program -File $Node -ArgumentList $arguments
    return $run
}

# Whether the passphrase of the workbench is set: asked of the database, read-only and of nothing else in it.
function Test-PassphraseSet {
    $node = Get-NodeExe
    if (-not $node) { throw 'node.exe is not found' }
    if (-not (Test-IsFile (Join-Path $script:Root 'data\gzt.db'))) { return $false }
    $run = Invoke-Program -File $node -ArgumentList @('--disable-warning=ExperimentalWarning', (Join-Path $script:LibDir 'has-passphrase.mjs'), (Join-Path $script:Root 'data\gzt.db'))
    if ($run.Code -ne 0) { throw ('the database did not answer: ' + $run.Text.Trim()) }
    return ($run.Text.Trim() -eq 'true')
}

# ---------------------------------------------------------------- programs

function Get-TextEncoding {
    param([string]$Name = 'utf8')
    if ($Name -eq 'oem') {
        # What a console program of Windows writes when it is started without a console: the code page of this one.
        if ($null -eq $script:oemEncoding) {
            $script:oemEncoding = [Text.Encoding]::UTF8
            try { $script:oemEncoding = [Text.Encoding]::GetEncoding([Console]::OutputEncoding.CodePage) } catch { }
        }
        return $script:oemEncoding
    }
    return [Text.Encoding]::UTF8
}

# An argument as a command line of Windows carries it.
function Quote-Argument {
    param([Parameter(Mandatory = $true)][AllowEmptyString()][string]$Argument)
    if ($Argument -ne '' -and $Argument -notmatch '[\s"]') { return $Argument }
    return ('"' + ($Argument -replace '"', '\"') + '"')
}

function Wait-Task {
    param($Task, [int]$Milliseconds)
    if ($null -eq $Task) { return }
    try { $null = $Task.Wait($Milliseconds) } catch { }
}

# Runs a program to its end. Its output is not shown: either kept in a file that is asked for, or kept in the answer.
# A program that is given up on is ended.
#   Code       the exit code; -1 where the program could not be asked or was given up on
#   TimedOut   whether the time ran out before it ended
#   Text       what it wrote, where no file was asked for (cut where it is very long)
function Invoke-Program {
    param(
        [Parameter(Mandatory = $true)][string]$File,
        [string[]]$ArgumentList = @(),
        [string]$Directory,
        [string]$LogFile,
        [int]$TimeoutSeconds = 0,
        [hashtable]$Environment,
        [ValidateSet('utf8', 'oem')][string]$Encoding = 'utf8'
    )
    $start = New-Object System.Diagnostics.ProcessStartInfo
    $start.FileName = $File
    $start.Arguments = ((@($ArgumentList | ForEach-Object { Quote-Argument ([string]$_) })) -join ' ')
    if ($Directory -ne '') { $start.WorkingDirectory = $Directory }
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    if ($null -ne $Environment) {
        foreach ($name in $Environment.Keys) { $start.EnvironmentVariables[$name] = [string]$Environment[$name] }
    }
    $process = $null
    try {
        $process = [System.Diagnostics.Process]::Start($start)
    } catch {
        return @{ Code = -1; TimedOut = $false; Text = ('the program could not be started: ' + $_.Exception.Message) }
    }
    # Names of its own for what is made here: a variable that differed from a parameter only in case would be that
    # parameter (PowerShell does not tell the two apart).
    $logStream = $null
    $copyOut = $null
    $copyErr = $null
    $readOut = $null
    $readErr = $null
    $outBytes = $null
    $errBytes = $null
    $timedOut = $false
    try {
        if ($LogFile -ne '') {
            Make-Folder (Split-Path -Parent $LogFile)
            $logStream = [IO.File]::Create($LogFile)
            $copyOut = $process.StandardOutput.BaseStream.CopyToAsync($logStream)
            $copyErr = $process.StandardError.BaseStream.CopyToAsync($logStream)
        } else {
            # The bytes as they came: what they say is decoded afterwards, with the encoding the program writes in.
            $outBytes = New-Object System.IO.MemoryStream
            $errBytes = New-Object System.IO.MemoryStream
            $readOut = $process.StandardOutput.BaseStream.CopyToAsync($outBytes)
            $readErr = $process.StandardError.BaseStream.CopyToAsync($errBytes)
        }
        if ($TimeoutSeconds -gt 0) {
            if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
                $timedOut = $true
                try { $process.Kill() } catch { }
                $null = $process.WaitForExit(10000)
            }
        } else {
            $null = $process.WaitForExit([int]::MaxValue)
        }
        # The pipes end with the program. Another program it started and left running does not hold them (it is started
        # without them), and the short wait is for what is still on its way.
        Wait-Task $copyOut 3000
        Wait-Task $copyErr 3000
        Wait-Task $readOut 3000
        Wait-Task $readErr 3000
        $code = -1
        try { $code = $process.ExitCode } catch { }
        $text = ''
        if ($null -ne $readOut) {
            $decoder = Get-TextEncoding $Encoding
            $written = @()
            if ($readOut.IsCompleted) { $written += $decoder.GetString($outBytes.ToArray()) }
            if ($null -ne $readErr -and $readErr.IsCompleted) { $written += $decoder.GetString($errBytes.ToArray()) }
            $kept = ($written -join '').Trim()
            if ($kept.Length -gt 60000) { $kept = $kept.Substring($kept.Length - 60000) }
            $text = $kept
        }
        return @{ Code = $code; TimedOut = $timedOut; Text = $text }
    } finally {
        if ($null -ne $logStream) { $logStream.Dispose() }
        $process.Dispose()
    }
}

# A script of the workbench, started as the person would start it: its own PowerShell, with the exit code it gives.
function Invoke-WorkbenchScript {
    param([Parameter(Mandatory = $true)][string]$RelativePath, [string[]]$ArgumentList = @())
    return (Invoke-Program -File 'powershell.exe' -ArgumentList (@('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $script:Root $RelativePath)) + $ArgumentList) -Directory $script:Root -Encoding oem)
}

# ---------------------------------------------------------------- the workbench's own processes

# The process table, and the one place a process is ended. Everything else of this installer asks these two; a test
# replaces both (installer\test\helpers.js), and the replacement answers with what its own fixture started and ends
# nothing else, so that a test, or an installer with a bug in its lookup, ends no process of the machine it runs on.
function Get-ProcessesNamed {
    param([Parameter(Mandatory = $true)][AllowEmptyCollection()][string[]]$Names)
    # No name at all means the whole table, which is what the port's owner is asked from.
    if ($Names.Count -eq 0) { return @(Get-CimInstance Win32_Process -ErrorAction Stop) }
    $listed = @()
    foreach ($one in $Names) {
        $listed += @(Get-CimInstance Win32_Process -Filter ("Name = '" + $one.Replace("'", "''") + "'") -ErrorAction Stop)
    }
    return $listed
}

# One process by its id from the table just read, or nothing.
function Get-ProcessById {
    param([Parameter(Mandatory = $true)][int]$Id, [Parameter(Mandatory = $true)][AllowEmptyCollection()][string[]]$Names)
    return @(Get-ProcessesNamed $Names | Where-Object { [int]$_.ProcessId -eq $Id })
}

function End-Process {
    param([Parameter(Mandatory = $true)][int]$ProcessId, [Parameter(Mandatory = $true)][string]$Name)
    try { Stop-Process -Id $ProcessId -Force -ErrorAction Stop } catch { return }
    $deadline = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $deadline) {
        $still = @(Get-ProcessById -Id $ProcessId -Names @($Name))
        if ($still.Count -eq 0) { break }
        Start-Sleep -Milliseconds 200
    }
}

# "Our own process" is what the watchdog says it is: a node.exe whose command line names this root's src\boot.js by its
# full path. Whether a process the system names is one, is asked of its name and its command line.
function Test-IsOwnWorkbench {
    param($Process)
    if ($null -eq $Process) { return $false }
    if ($Process -is [array]) { return $false }
    if ([string]$Process.Name -ine 'node.exe') { return $false }
    $boot = Join-Path $script:Root 'src\boot.js'
    $line = [string]$Process.CommandLine
    return ($line -ne '' -and $line.IndexOf($boot, [StringComparison]::OrdinalIgnoreCase) -ge 0)
}

function Get-OwnWorkbenchProcess {
    $boot = Join-Path $script:Root 'src\boot.js'
    $listed = @(Get-ProcessesNamed @('node.exe'))
    return @($listed | Where-Object { $_.CommandLine -and ([string]$_.CommandLine).IndexOf($boot, [StringComparison]::OrdinalIgnoreCase) -ge 0 })
}

# Whether a process the system names is the collector of WeCom running from this root: python.exe or pythonw.exe
# that is this root's own (under runtime\python), named with this root's collector script.
function Test-IsOwnCollector {
    param($Process)
    if ($null -eq $Process -or $Process -is [array]) { return $false }
    $name = [string]$Process.Name
    if ($name -ine 'python.exe' -and $name -ine 'pythonw.exe') { return $false }
    $python = Join-Path $script:Root 'runtime\python'
    $scriptPath = Join-Path $script:Root 'collectors\wecom\wxwork_archive_sync.py'
    $line = [string]$Process.CommandLine
    $exe = [string]$Process.ExecutablePath
    if ($line -eq '' -or $line.IndexOf($scriptPath, [StringComparison]::OrdinalIgnoreCase) -lt 0) { return $false }
    return ($exe.StartsWith($python, [StringComparison]::OrdinalIgnoreCase) -or ($line.IndexOf($python, [StringComparison]::OrdinalIgnoreCase) -ge 0))
}

function Get-OwnCollectorProcess {
    $listed = @(Get-ProcessesNamed @('python.exe', 'pythonw.exe'))
    return @($listed | Where-Object { Test-IsOwnCollector $_ })
}

# Whether a process the system names is the collector of the chat client's channel (the step qmx) running from this
# root: python.exe or pythonw.exe that is this root's own (under runtime\python), named with this root's sync script.
function Test-IsOwnQmxCollector {
    param($Process)
    if ($null -eq $Process -or $Process -is [array]) { return $false }
    $name = [string]$Process.Name
    if ($name -ine 'python.exe' -and $name -ine 'pythonw.exe') { return $false }
    $python = Join-Path $script:Root 'runtime\python'
    $scriptPath = Join-Path $script:Root 'collectors\qmx\archiver\sync.py'
    $line = [string]$Process.CommandLine
    $exe = [string]$Process.ExecutablePath
    if ($line -eq '' -or $line.IndexOf($scriptPath, [StringComparison]::OrdinalIgnoreCase) -lt 0) { return $false }
    return ($exe.StartsWith($python, [StringComparison]::OrdinalIgnoreCase) -or ($line.IndexOf($python, [StringComparison]::OrdinalIgnoreCase) -ge 0))
}

function Get-OwnQmxCollectorProcess {
    $listed = @(Get-ProcessesNamed @('python.exe', 'pythonw.exe'))
    return @($listed | Where-Object { Test-IsOwnQmxCollector $_ })
}

# Ends processes of this user and waits until each is gone. Nothing else on the machine is touched.
function Stop-ProcessList {
    param($Processes)
    # Nothing came back as well as something: an empty list is no list of processes.
    $list = @(@($Processes) | Where-Object { $null -ne $_ })
    # There is one workbench and one collector. A lookup that names more is a bug, and it is not fixed by ending more.
    if ($list.Count -gt 2) { throw ('the lookup named ' + $list.Count + ' processes of this root; none was ended, because there is one workbench and one collector') }
    foreach ($one in $list) {
        # Asked of the table once more at the moment it is ended: still this root's own, by its own name and command line.
        $id = [int]$one.ProcessId
        $name = [string]$one.Name
        $own = $false
        foreach ($now in @(Get-ProcessById -Id $id -Names @($name))) { if ((Test-IsOwnWorkbench $now) -or (Test-IsOwnCollector $now) -or (Test-IsOwnQmxCollector $now)) { $own = $true } }
        if (-not $own) { continue }
        End-Process -ProcessId $id -Name $name
    }
    return $list.Count
}

# What is ended is looked at twice: once by the lookup, and once more, one by one, by the step that ends it. A process
# is ended only where its own name and its own command line say it belongs to this root, whatever the lookup brought
# back. Other workbenches, other collectors and everything else that happens to be a node.exe stay.
function Stop-Workbench {
    $mine = @(Get-OwnWorkbenchProcess | Where-Object { Test-IsOwnWorkbench $_ })
    return (Stop-ProcessList $mine)
}
function Stop-Collector {
    $mine = @(Get-OwnCollectorProcess | Where-Object { Test-IsOwnCollector $_ })
    return (Stop-ProcessList $mine)
}
function Stop-QmxCollector {
    $mine = @(Get-OwnQmxCollectorProcess | Where-Object { Test-IsOwnQmxCollector $_ })
    return (Stop-ProcessList $mine)
}

# ---------------------------------------------------------------- the questions to the system

function Get-MachineFacts {
    param([string]$Root)
    $facts = @{ OsMajor = 0; Is64Bit = $false; PowerShellMajor = 0; PowerShellMinor = 0; Interactive = $false; DriveNetwork = $false; DriveFreeBytes = -1 }
    try { $facts.OsMajor = [Environment]::OSVersion.Version.Major } catch { }
    try { $facts.Is64Bit = [Environment]::Is64BitOperatingSystem } catch { }
    $facts.PowerShellMajor = $PSVersionTable.PSVersion.Major
    $facts.PowerShellMinor = $PSVersionTable.PSVersion.Minor
    try { $facts.Interactive = [Environment]::UserInteractive } catch { }
    try {
        if ($Root.StartsWith('\\')) { $facts.DriveNetwork = $true }
        else {
            $drive = [System.IO.DriveInfo]::new([IO.Path]::GetPathRoot($Root))
            $facts.DriveFreeBytes = [int64]$drive.AvailableFreeSpace
            $facts.DriveNetwork = ($drive.DriveType -eq [IO.DriveType]::Network)
        }
    } catch { }
    return $facts
}

function Get-FreeMemoryBytes {
    $system = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
    return ([int64]$system.FreePhysicalMemory * 1KB)
}

# The processes that listen on a port: each with its Id, its Name and its CommandLine. Nothing where none does.
function Get-PortOwner {
    param([Parameter(Mandatory = $true)][int]$Port)
    $ids = @()
    try {
        $ids = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique -ErrorAction SilentlyContinue)
    } catch {
        # Where the cmdlet is not there, netstat is asked the same thing.
        $ids = @(netstat.exe -ano -p TCP | Where-Object { $_ -match ('[:.]' + $Port + '\s+.*LISTENING\s+\d+\s*$') } | ForEach-Object { [int](($_ -split '\s+')[-1]) } | Select-Object -Unique)
    }
    $owners = @()
    foreach ($id in @($ids | Select-Object -Unique)) {
        $info = $null
        try { $info = Get-ProcessById -Id $id -Names @() | Select-Object -First 1 } catch { }
        $owners += [pscustomobject]@{ Id = [int]$id; Name = [string](Get-Field $info 'Name'); CommandLine = [string](Get-Field $info 'CommandLine') }
    }
    return $owners
}

function Get-TaskName {
    param([Parameter(Mandatory = $true)][ValidateSet('workbench', 'wecom', 'qmxArchive', 'qmxWatchdog')][string]$Which)
    $base = 'GztWorkbench'
    if ($Which -eq 'wecom') { $base = 'GztWecomArchive' }
    if ($Which -eq 'qmxArchive') { $base = 'GztQmxArchive' }
    if ($Which -eq 'qmxWatchdog') { $base = 'GztQmxWatchdog' }
    return ($base + $script:suffix)
}

# The state of a scheduled task: absent, ready, running, disabled, or whatever else the system says, in small letters.
function Get-TaskState {
    param([Parameter(Mandatory = $true)][string]$Name)
    $task = Get-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue
    if (-not $task) { return 'absent' }
    return ([string]$task.State).ToLowerInvariant()
}

function Enable-Task {
    param([Parameter(Mandatory = $true)][string]$Name)
    $null = Enable-ScheduledTask -TaskName $Name -ErrorAction Stop
}

function Disable-Task {
    param([Parameter(Mandatory = $true)][string]$Name)
    $null = Disable-ScheduledTask -TaskName $Name -ErrorAction Stop
}

# Opens the workbench in the browser the person uses. Where none can be opened it is said and nothing more.
function Open-WorkbenchPage {
    param([Parameter(Mandatory = $true)][string]$Address)
    try {
        $null = Start-Process -FilePath $Address -ErrorAction Stop
    } catch {
        Say (Msg 'start.browser.failed' $Address)
    }
}

# The embedded Python of this root and the flags every call of it carries.
# Brings what an address gives into a file, through the proxy of the system and its bypass list; throws where it
# cannot. What is taken is still told by its hash: the mirror that gives it is not trusted, the list is.
function Save-WebFile {
    param([Parameter(Mandatory = $true)][string]$Address, [Parameter(Mandatory = $true)][string]$OutFile, [int]$TimeoutSeconds = 600)
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch { }
    Make-Folder (Split-Path -Parent $OutFile)
    $null = Invoke-WebRequest -Uri $Address -OutFile $OutFile -UseBasicParsing -TimeoutSec $TimeoutSeconds -UserAgent 'gzt-installer' -ErrorAction Stop
}

function Get-PythonCommand {
    param([string]$Root)
    return @{ Exe = (Join-Path $Root 'runtime\python\python.exe'); Flags = @('-X', 'utf8') }
}

# ---------------------------------------------------------------- the health of the workbench

function Get-HealthAnswer {
    param([Parameter(Mandatory = $true)][int]$Port)
    try {
        $request = [System.Net.HttpWebRequest]::Create('http://127.0.0.1:' + $Port + '/api/health')
        # Never through a proxy: the address is this machine's own.
        $request.Proxy = $null
        $request.Timeout = 5000
        $request.ReadWriteTimeout = 5000
        $request.KeepAlive = $false
        $response = $request.GetResponse()
        try {
            $reader = New-Object System.IO.StreamReader($response.GetResponseStream())
            return $reader.ReadToEnd()
        } finally {
            $response.Close()
        }
    } catch {
        return $null
    }
}

function Test-Health {
    param([Parameter(Mandatory = $true)][int]$Port)
    $answer = Get-HealthAnswer $Port
    return ($null -ne $answer -and $answer.Trim() -eq '{"ok":true}')
}

# ---------------------------------------------------------------- versions and ports

# Whether version A comes after version B: number by number, and a version with something after a dash comes before
# the same numbers without it.
function Test-VersionAfter {
    param([Parameter(Mandatory = $true)][string]$First, [Parameter(Mandatory = $true)][string]$Second)
    $parts = {
        param([string]$Version)
        $plain = $Version
        $suffix = ''
        if ($Version.IndexOf('-') -ge 0) {
            $plain = $Version.Substring(0, $Version.IndexOf('-'))
            $suffix = $Version.Substring($Version.IndexOf('-') + 1)
        }
        $numbers = @($plain.Split('.') | ForEach-Object { [int]$_ })
        while ($numbers.Length -lt 4) { $numbers += 0 }
        return @{ Numbers = $numbers; Suffix = $suffix }
    }
    $one = & $parts $First
    $two = & $parts $Second
    for ($i = 0; $i -lt 4; $i++) {
        if ($one.Numbers[$i] -gt $two.Numbers[$i]) { return $true }
        if ($one.Numbers[$i] -lt $two.Numbers[$i]) { return $false }
    }
    if ($one.Suffix -eq '' -and $two.Suffix -ne '') { return $true }
    if ($one.Suffix -eq '' -or $two.Suffix -eq '') { return $false }
    # What follows the dash is compared as text: enough for versions that are three numbers, which is what this
    # workbench is numbered by.
    return ([string]::CompareOrdinal($one.Suffix, $two.Suffix) -gt 0)
}

# A port number nothing listens on at this moment.
function Get-FreePortNumber {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
    try {
        $listener.Start()
        return $listener.LocalEndpoint.Port
    } finally {
        $listener.Stop()
    }
}

# ---------------------------------------------------------------- where the client of a channel is

# The name of the program file of a channel's client, as clients.json beside this file names it. The name is not
# ASCII, so it is not written in a script. Nothing where the channel is not listed.
function Get-ClientImageName {
    param([Parameter(Mandatory = $true)][string]$Channel)
    $listed = Read-JsonFile (Join-Path $script:LibDir 'clients.json')
    return ([string](Get-Field (Get-Field $listed $Channel) 'image')).Trim()
}

# The client's program file where the client is running now, or nothing.
function Get-ClientFromProcesses {
    param([Parameter(Mandatory = $true)][string]$ImageName)
    foreach ($one in @(Get-ProcessesNamed @($ImageName))) {
        $exe = [string](Get-Field $one 'ExecutablePath')
        if ($exe -ne '' -and (Test-IsFile $exe)) { return $exe }
    }
    return ''
}

# The folders a shortcut of a program is in: the Start menu and the desktop, of this user and of all users.
function Get-ShortcutFolders {
    foreach ($which in @('Programs', 'CommonPrograms', 'DesktopDirectory', 'CommonDesktopDirectory')) {
        $folder = ''
        try { $folder = [Environment]::GetFolderPath([Enum]::Parse([Environment+SpecialFolder], $which)) } catch { $folder = '' }
        if ($folder -ne '') { Write-Output $folder }
    }
}

# Where a shortcut points, or nothing where it cannot be read. The shortcut is read, never followed.
function Get-ShortcutTarget {
    param([Parameter(Mandatory = $true)][string]$Path)
    $shell = $null
    try {
        $shell = New-Object -ComObject WScript.Shell
        return [string]$shell.CreateShortcut($Path).TargetPath
    } catch {
        return ''
    } finally {
        if ($null -ne $shell) { try { $null = [Runtime.InteropServices.Marshal]::ReleaseComObject($shell) } catch { } }
    }
}

# The client's program file where a shortcut in one of the folders points to it, or nothing. A shortcut that points
# nowhere, or to something else, is passed over; a shortcut is read, never followed.
function Get-ClientFromShortcuts {
    param([Parameter(Mandatory = $true)][string]$ImageName, [string[]]$Folders = @(Get-ShortcutFolders))
    $shell = $null
    try {
        $shell = New-Object -ComObject WScript.Shell
        foreach ($folder in @($Folders)) {
            if (-not (Test-IsFolder $folder)) { continue }
            foreach ($link in @(Get-ChildItem -LiteralPath $folder -Filter '*.lnk' -File -Recurse -ErrorAction SilentlyContinue)) {
                $target = ''
                try { $target = [string]$shell.CreateShortcut($link.FullName).TargetPath } catch { $target = '' }
                if ($target -eq '') { continue }
                if ([IO.Path]::GetFileName($target) -ine $ImageName) { continue }
                if (Test-IsFile $target) { return $target }
            }
        }
    } catch {
        return ''
    } finally {
        if ($null -ne $shell) { try { $null = [Runtime.InteropServices.Marshal]::ReleaseComObject($shell) } catch { } }
    }
    return ''
}

# What the registry lists as installed programs, of this user and of the machine.
function Get-InstalledPrograms {
    foreach ($place in @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall', 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall')) {
        try {
            foreach ($one in @(Get-ItemProperty -Path ($place + '\*') -ErrorAction SilentlyContinue)) { Write-Output $one }
        } catch { }
    }
}

# The client's program file where the list of installed programs says the program is, or nothing.
function Get-ClientFromInstalled {
    param([Parameter(Mandatory = $true)][string]$ImageName, $Entries = @(Get-InstalledPrograms))
    foreach ($one in @($Entries)) {
        $where = [string](Get-Field $one 'InstallLocation')
        if ($where.Trim() -ne '') {
            $candidate = Join-Path $where.Trim().Trim('"') $ImageName
            if (Test-IsFile $candidate) { return $candidate }
        }
        # The icon of the entry is often the program file itself, with the number of its icon after a comma.
        $icon = ([string](Get-Field $one 'DisplayIcon')).Trim()
        if ($icon -eq '') { continue }
        if ($icon.StartsWith('"')) {
            $cut = $icon.IndexOf('"', 1)
            if ($cut -gt 0) { $icon = $icon.Substring(1, $cut - 1) }
        } elseif ($icon.IndexOf(',') -ge 0) {
            $icon = $icon.Substring(0, $icon.IndexOf(','))
        }
        $icon = $icon.Trim()
        if ([IO.Path]::GetFileName($icon) -ine $ImageName) { continue }
        if (Test-IsFile $icon) { return $icon }
    }
    return ''
}

# Where the program file of a channel's client is, or nothing where it cannot be found: the client where it is running
# first, then a shortcut of the Start menu or of the desktop, then the registry's list of installed programs.
function Find-ChannelClient {
    param([Parameter(Mandatory = $true)][string]$Channel)
    $imageName = Get-ClientImageName $Channel
    if ($imageName -eq '') { return '' }
    $found = Get-ClientFromProcesses -ImageName $imageName
    if ($found -eq '') { $found = Get-ClientFromShortcuts -ImageName $imageName }
    if ($found -eq '') { $found = Get-ClientFromInstalled -ImageName $imageName }
    return $found
}
