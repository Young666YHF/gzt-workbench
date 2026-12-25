# Watchdog for the gzt workbench. Started hidden every 5 minutes by the
# GztWorkbench scheduled task, and safe to run by hand.
#
#   health endpoint answers          -> exit 0, nothing is started
#   our own process hangs            -> written down at one check, stopped at the next, a new one is started
#   another program owns the port    -> logged, exit 1, the program is left alone
#   nothing is listening             -> the workbench is started hidden
#
# "Our own process" is the node.exe whose command line names this project's
# src\boot.js by its full path, which is exactly how this script starts it.
#
# The health question is asked up to three times, three seconds apart, before
# the workbench is called unanswered. On a machine that is short of memory a
# healthy workbench answers late: on 2026-12-16 one missed question (five
# seconds) stopped it twice, once after three days of running, and each
# restart then took longer than this script had waited (65 seconds the second
# time). A workbench that listens and stays unanswered is written down in
# logs\watchdog-state.json - one file that is overwritten and never removed -
# and left alone; it is stopped only if it does not answer at the next check
# as well, five minutes later, and a healthy answer ends the note. A start is
# given two minutes: by then the workbench has answered, or exited with the
# reason in logs\app.log, which the note below points to. A workbench that
# exits at once, or stays silent for that long, is noted in logs\watchdog.log
# with its exit code when it has one, and the run fails.
#
# ASCII only: Windows PowerShell 5.1 misreads BOM-less files with non-ASCII text.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$port = 17800
# The port is the workbench's own setting (config\app.json, "port"), read where
# src\server\config.js reads it: a second workbench beside a first, or a machine
# where 17800 is taken by another program, has no other way to be asked. Only a
# whole number from 1 to 65535 counts; anything the matter with the file (not
# there, not JSON, a port that is not one) leaves the default.
$settingsFile = Join-Path $root 'config\app.json'
if (Test-Path -LiteralPath $settingsFile -PathType Leaf) {
    try {
        $settings = Get-Content -LiteralPath $settingsFile -Raw -Encoding UTF8 | ConvertFrom-Json
        $chosen = $settings.port
        if (($chosen -is [int] -or $chosen -is [long] -or $chosen -is [decimal] -or $chosen -is [double]) -and
            ($chosen -eq [math]::Floor([double]$chosen)) -and ($chosen -ge 1) -and ($chosen -le 65535)) {
            $port = [int]$chosen
        }
    } catch {
        # the file does not say a port: the default stands
    }
}
$healthUrl = "http://127.0.0.1:$port/api/health"
$healthBody = '{"ok":true}'
$log = Join-Path $root 'logs\watchdog.log'
$boot = Join-Path $root 'src\boot.js'
# How many times the health question is asked, and how long the pause between two asks is, before the workbench is called unanswered.
$healthTries = 3
$healthPauseSeconds = 3
# How long a started workbench is given before it is said not to answer: longer than the two waits for a locked database (15 seconds each) together, and longer than a start on a machine that is short of memory took (65 seconds on 2026-12-16).
$startWaitSeconds = 120
# What the last check found of a workbench that listens but does not answer.
$stateFile = Join-Path $root 'logs\watchdog-state.json'

function Note($message) {
    $dir = Split-Path -Parent $log
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
    Add-Content -LiteralPath $log -Value ((Get-Date -Format 'yyyy-MM-ddTHH:mm:ssK') + ' ' + $message)
}

function Test-Healthy {
    # One question, given up after 5 seconds: a process that takes the
    # connection and never answers is not healthy either.
    try {
        $request = [System.Net.HttpWebRequest]::Create($healthUrl)
        # Never go through the system proxy for a loopback address.
        $request.Proxy = $null
        $request.Timeout = 5000
        $request.ReadWriteTimeout = 5000
        $request.KeepAlive = $false
        $response = $request.GetResponse()
        try {
            $reader = New-Object System.IO.StreamReader($response.GetResponseStream())
            return ($reader.ReadToEnd() -eq $healthBody)
        } finally {
            $response.Close()
        }
    } catch {
        return $false
    }
}

# The health question, asked up to $healthTries times with a pause between: a machine that is short of memory answers late, and one missed question is not a workbench that is down.
function Test-Answering {
    for ($try = 1; $try -le $healthTries; $try++) {
        if (Test-Healthy) { return $true }
        if ($try -lt $healthTries) { Start-Sleep -Seconds $healthPauseSeconds }
    }
    return $false
}

# The workbench the last check wrote down as listening but not answering; nothing when there is no such note.
function Get-Unanswered {
    try {
        if (Test-Path -LiteralPath $stateFile) {
            $noted = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
            if ($noted -and $noted.unansweredPid) { return [int]$noted.unansweredPid }
        }
    } catch {
        # A note that cannot be read is no note.
    }
    return $null
}

# The note is this one file, overwritten; nothing is ever removed. Without a number: the workbench answered again.
function Set-Unanswered($processId) {
    $dir = Split-Path -Parent $stateFile
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
    if ($null -eq $processId) {
        Set-Content -LiteralPath $stateFile -Value '{}' -Encoding ASCII
    } else {
        Set-Content -LiteralPath $stateFile -Value ('{"unansweredPid":' + $processId + '}') -Encoding ASCII
    }
}

if (Test-Answering) {
    # Sound, if it ever was not: the note of the last check is over.
    if ($null -ne (Get-Unanswered)) { Set-Unanswered $null }
    exit 0
}

# Something listens on the port but does not answer.
$bootPattern = [regex]::Escape($boot)
$owners = @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue |
    Select-Object -ExpandProperty OwningProcess -Unique)
foreach ($processId in $owners) {
    $info = Get-CimInstance Win32_Process -Filter "ProcessId = $processId" -ErrorAction SilentlyContinue
    $isOurs = $info -and ($info.Name -ieq 'node.exe') -and ($info.CommandLine -match $bootPattern)
    if (-not $isOurs) {
        $name = if ($info) { $info.Name } else { 'unknown' }
        Note "port $port is owned by '$name' (pid $processId), not by gzt: leaving it alone"
        exit 1
    }
    # Left alone at one check and stopped at the next: a machine that is short of memory is not a workbench that hangs.
    if ((Get-Unanswered) -ne $processId) {
        Note "gzt (pid $processId) listens on $port but does not answer (asked $healthTries times): left alone this time, and stopped if it does not answer at the next check"
        Set-Unanswered $processId
        exit 1
    }
    Note "gzt (pid $processId) listens on $port but does not answer (asked $healthTries times), as at the last check: stopping it"
    Stop-Process -Id $processId -Force
    Set-Unanswered $null
}
if ($owners.Count -gt 0) { Start-Sleep -Seconds 2 }

# node.exe is found as every script of the workbench finds it (scripts\node-path.ps1): the path named in
# config\node.txt, then the copy installed beside the workbench, then PATH.
. (Join-Path $PSScriptRoot 'node-path.ps1')
$node = Resolve-NodeExe -Root $root
if (-not (Test-Path -LiteralPath $node)) {
    Note 'node.exe not found: cannot start gzt'
    exit 1
}

$proc = Start-Process -FilePath $node `
    -ArgumentList '--disable-warning=ExperimentalWarning', '--max-old-space-size=192', "`"$boot`"" `
    -WorkingDirectory $root -WindowStyle Hidden -PassThru
# The handle is held from here on; without it the exit code cannot be read later.
$null = $proc.Handle

$deadline = (Get-Date).AddSeconds($startWaitSeconds)
while ((Get-Date) -lt $deadline) {
    if ($proc.HasExited) {
        Note "gzt (pid $($proc.Id)) started and exited at once with code $($proc.ExitCode); the reason should be in logs\app.log, and running npm start in a console shows it"
        exit 1
    }
    if (Test-Healthy) {
        Note "started gzt (pid $($proc.Id)); it answers the health check"
        exit 0
    }
    Start-Sleep -Milliseconds 500
}
Note "gzt (pid $($proc.Id)) started but did not answer the health check within $startWaitSeconds seconds"
exit 1
