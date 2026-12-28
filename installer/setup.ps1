<#
.SYNOPSIS
    Installs, updates, checks, stops and uninstalls the gzt personal workbench on this computer.
.DESCRIPTION
    The only program the TeleAgent skill runs on a person's computer. One step per run, named by -Step; the step can
    be run again at any time. Every line for the person begins with "[gzt] " and is in Chinese; the last line of a run
    is for the agent:
        gzt-result: {"step":"<step>","status":"ok|fail|needs_user","message":"...","next":"<next step, or nothing>"}
    When the output is a pipe or a file the lines are written as UTF-8 by the script itself.
    The install root is the folder this script's own folder is in; nothing depends on the current directory.
    No step wants administrator rights, and no step removes a file.
.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File installer\setup.ps1 -Step check
.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File installer\setup.ps1 -Step mail -Server imap.example.invalid
.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File installer\setup.ps1 -Step qmx -ClientExe "D:\Apps\chat\chat.exe"
#>
param(
    [string]$Step = '',
    [switch]$Done,
    [string]$Server = '',
    [string]$Port = '',
    [string]$TaskSuffix = '',
    [string]$ClientExe = '',
    [switch]$WithQmx
)

# Before anything else: no progress bar (it slows a download of Windows PowerShell many times over, and it would be
# written to the error stream of a program that reads this one), and nothing is let through half way.
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

# The name of the step in small letters, kept apart from the parameter itself.
$script:stepName = ''
try { $script:stepName = $Step.Trim().ToLowerInvariant() } catch { $script:stepName = '' }
$answer = $null
$exitCode = 1

try {
    foreach ($lib in @('common', 'manifest', 'download', 'runtime', 'install', 'windows', 'running', 'wecom', 'qmx', 'doctor', 'update')) {
        . (Join-Path $PSScriptRoot ('lib\' + $lib + '.ps1'))
    }
    Initialize-Installer
    # Everything the step gives back is taken here and nothing of it is let through to the output by PowerShell
    # itself: the lines a person reads are written by the installer's own writer, and the line of the answer has to
    # be the last. Should a step ever put out more than its answer, that is said, and nothing else comes of it.
    $given = @(Invoke-Installer)
    if ($given.Count -ne 1) {
        try { Write-Line ('[gzt] (' + $given.Count + ' objects came out of the step where one answer was expected)') } catch { }
    }
    $answer = $given[$given.Count - 1]
    $exitCode = 1
    if ($answer.Status -eq 'ok') { $exitCode = 0 }
    if ($answer.Status -eq 'needs_user') { $exitCode = 2 }
} catch {
    # Whatever went wrong inside the installer itself, the agent gets its one line and the reason is in it.
    try {
        $answer = New-Result 'fail' (Msg 'fail.crash' (Get-ErrorText $_)) ''
    } catch {
        $answer = $null
    }
    if ($null -eq $answer) {
        # The installer's own files could not even be read: the sentence cannot be looked up either.
        $reason = ''
        try { $reason = [string]$_.Exception.Message } catch { }
        $answer = @{ Status = 'fail'; Message = ('The installer could not start: ' + $reason); Next = '' }
    }
    $exitCode = 1
}

try {
    Write-Answer $script:stepName $answer
} catch {
    # Last resort, when lib\common.ps1 is not readable: one line in ASCII, the same shape.
    $line = 'gzt-result: {"step":"","status":"fail","message":"The installer could not start: its own files are missing or cannot be read. Fetch the zip again and unzip it over the root.","next":""}'
    try {
        if ([Console]::IsOutputRedirected) {
            $bytes = [Text.Encoding]::ASCII.GetBytes($line + [char]10)
            $stream = [Console]::OpenStandardOutput()
            $stream.Write($bytes, 0, $bytes.Length)
            $stream.Flush()
        } else {
            Write-Host $line
        }
    } catch { }
    $exitCode = 1
}
exit $exitCode
