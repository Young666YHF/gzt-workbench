<#
.SYNOPSIS
    Ends what one instance of the chat client left behind after the instance exited.
.DESCRIPTION
    The instance the collector started is a tree of processes: the client's main process (its number is
    -MainPid) and every helper that process started. When the main process goes without shutting its
    helpers down, some stay. On a real machine, for each of three earlier instances, a crash handler and
    two renderers were still there days later.
    This script waits a moment for the helpers to go by themselves, then ends those that remain.
    What may be ended is fixed before anything is asked of the system. All three must hold:
      - the program file is exactly -ClientExe;
      - the process stands below -MainPid through helpers alone (started by the main process, or by a
        helper of it, or by a helper of one of those);
      - its command line names it a helper: --type=<part> (renderer, graphics, utility, crash handler),
        or a script of the client's own. The client runs parts of itself as plain workers with its own
        program file, and the first word after the program file is then a .js file.
    Never the main process, and nothing at all while the main process is still running. A client that was
    started again and happens to stand below the old number is not a helper by either mark, so neither it
    nor anything below it is touched.
    Each process is asked of the table once more at the moment it is ended, and nothing is ever ended by
    name.
    It prints one line: "running" (the main process is still there, nothing was done), "clean" (nothing
    was left behind), or "ended <number>".
    The collector calls it when the client it started has exited; the launcher calls it where it had to
    end the collector itself.
.PARAMETER MainPid
    The number of the process the collector started: the client's main process.
.PARAMETER ClientExe
    The program file of the client, in full.
.PARAMETER WaitSeconds
    How long the helpers are given to go by themselves. Default: 5.
#>
param(
    [Parameter(Mandatory = $true)][int]$MainPid,
    [Parameter(Mandatory = $true)][string]$ClientExe,
    [int]$WaitSeconds = 5
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

# When this file is dot-sourced (by tests) only the functions are loaded.
# Everything here that touches the system goes through this table. A test replaces the entries after
# loading this file; no cmdlet is ever shadowed by a function.
$script:LeftoverApi = @{
    Processes = {
        param([string]$Name)
        Get-CimInstance -ClassName Win32_Process -Filter ("Name='" + $Name.Replace("'", "''") + "'") -ErrorAction SilentlyContinue
    }
    End = {
        param($Process)
        Stop-Process -Id ([int]$Process.ProcessId) -Force -ErrorAction SilentlyContinue
    }
    Wait = {
        param([int]$Milliseconds)
        Start-Sleep -Milliseconds $Milliseconds
    }
}

function Get-ConfigValue {
    param($Object, [string]$Name, $Default)
    if ($null -eq $Object) { return $Default }
    $property = $Object.PSObject.Properties[$Name]
    if ($null -eq $property -or $null -eq $property.Value) { return $Default }
    return $property.Value
}

function Test-SameFile {
    param([string]$Left, [string]$Right)
    if ([string]::IsNullOrEmpty($Left) -or [string]::IsNullOrEmpty($Right)) { return $false }
    try {
        return [string]::Equals([System.IO.Path]::GetFullPath($Left), [System.IO.Path]::GetFullPath($Right), [System.StringComparison]::OrdinalIgnoreCase)
    } catch { return $false }
}

# Whether the command line names a process as a helper of the client. A command line that cannot be read
# names nothing: such a process is left alone.
function Test-ClientHelper {
    param($Process)
    $line = [string](Get-ConfigValue $Process 'CommandLine' '')
    if ([string]::IsNullOrEmpty($line)) { return $false }
    if ($line -match '(?:^|\s)--type=') { return $true }
    # A worker: after the program file comes the script it runs, a word that ends in .js (in quotation marks or not).
    $rest = $line.Trim()
    if ($rest.StartsWith('"')) {
        $end = $rest.IndexOf('"', 1)
        if ($end -lt 0) { return $false }
        $rest = $rest.Substring($end + 1)
    } else {
        $space = $rest.IndexOf(' ')
        if ($space -lt 0) { return $false }
        $rest = $rest.Substring($space + 1)
    }
    return ($rest -match '(?:^|\s)(?:"[^"]*\.js"|\S*\.js)(?=\s|$)')
}

# The processes read now whose program file is the client's.
function Get-ImageProcesses {
    param([string]$Name, [string]$Image)
    return @(@(& $script:LeftoverApi.Processes $Name) | Where-Object { Test-SameFile ([string](Get-ConfigValue $_ 'ExecutablePath' '')) $Image })
}

# Among $Processes, the helpers that stand below the process $RootId through helpers alone.
function Get-HelpersBelow {
    param($Processes, [int]$RootId)
    $below = New-Object 'System.Collections.Generic.HashSet[int]'
    [void]$below.Add($RootId)
    $again = $true
    while ($again) {
        $again = $false
        foreach ($one in @($Processes)) {
            $parent = [int](Get-ConfigValue $one 'ParentProcessId' 0)
            if (-not $below.Contains($parent)) { continue }
            # What is not a helper ends the line of descent: a client started again below the old number brings its own tree.
            if (-not (Test-ClientHelper $one)) { continue }
            if ($below.Add([int](Get-ConfigValue $one 'ProcessId' 0))) { $again = $true }
        }
    }
    $below.Remove($RootId) | Out-Null
    return @(@($Processes) | Where-Object { $below.Contains([int](Get-ConfigValue $_ 'ProcessId' 0)) })
}

function Test-MainThere {
    param($Processes, [int]$Id)
    foreach ($one in @($Processes)) {
        if ([int](Get-ConfigValue $one 'ProcessId' 0) -eq $Id) { return $true }
    }
    return $false
}

function Invoke-LeftoverCleanup {
    if ($MainPid -le 0) { Write-Output 'clean'; return 0 }
    $image = [System.IO.Path]::GetFullPath($ClientExe)
    $name = [System.IO.Path]::GetFileName($image)
    $listed = Get-ImageProcesses -Name $name -Image $image
    # An instance that lives is not touched.
    if (Test-MainThere -Processes $listed -Id $MainPid) { Write-Output 'running'; return 0 }
    # The helpers that go by themselves are given time to.
    $deadline = (Get-Date).AddSeconds($WaitSeconds)
    $left = @()
    while ($true) {
        $left = @(Get-HelpersBelow -Processes $listed -RootId $MainPid)
        if ($left.Count -eq 0) { Write-Output 'clean'; return 0 }
        if ((Get-Date) -ge $deadline) { break }
        & $script:LeftoverApi.Wait 500
        $listed = Get-ImageProcesses -Name $name -Image $image
        if (Test-MainThere -Processes $listed -Id $MainPid) { Write-Output 'running'; return 0 }
    }
    # What stayed is ended, each asked of the table once more at that moment.
    $ended = 0
    foreach ($one in $left) {
        $wanted = [int](Get-ConfigValue $one 'ProcessId' 0)
        $now = @(Get-ImageProcesses -Name $name -Image $image)
        if (Test-MainThere -Processes $now -Id $MainPid) { break }
        $still = @(Get-HelpersBelow -Processes $now -RootId $MainPid | Where-Object { [int](Get-ConfigValue $_ 'ProcessId' 0) -eq $wanted })
        if ($still.Count -ne 1) { continue }
        & $script:LeftoverApi.End $still[0]
        $ended++
    }
    Write-Output ('ended ' + $ended)
    return 0
}

if ($MyInvocation.InvocationName -ne '.') {
    try {
        exit (Invoke-LeftoverCleanup)
    } catch {
        try { [Console]::Error.WriteLine('[qmx] the leftover cleanup stopped: ' + $_.Exception.Message) } catch {}
        exit 1
    }
}
