# Builds the front-end (web/) into web/dist for the production server.
#
# The build needs several hundred MB of memory for a short time, so it is
# refused while free physical memory is below 1 GB. The build's own output
# goes to logs\build.log and logs\build.err.log (overwritten on each build).
# The largest working set any build step reached is printed at the end.
#
# The steps are the two commands of "build:web" in package.json, run one
# after the other as this script's own child processes rather than through
# npm: a process reports its peak only while it is running, and the whole
# build lasts about two seconds, too short to find npm's process tree in
# time. Keep the two lists the same when one of them changes.
#
# ASCII only: Windows PowerShell 5.1 misreads BOM-less files with non-ASCII text.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$minFreeBytes = 1GB
$logDir = Join-Path $root 'logs'
$outLog = Join-Path $logDir 'build.log'
$errLog = Join-Path $logDir 'build.err.log'

$os = Get-CimInstance Win32_OperatingSystem
$freeBytes = [int64]$os.FreePhysicalMemory * 1KB
if ($freeBytes -lt $minFreeBytes) {
    Write-Output ("free memory is {0:N0} MB, below the 1024 MB the build needs: build skipped" -f ($freeBytes / 1MB))
    exit 2
}
if (-not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir | Out-Null }

. (Join-Path $PSScriptRoot 'node-path.ps1')
$node = Resolve-NodeExe -Root $root
if (-not $node) { Write-Output 'node.exe not found: build skipped'; exit 1 }
$steps = @(
    @{ name = 'tsc'; arguments = 'node_modules\typescript\bin\tsc -p web\tsconfig.json' },
    @{ name = 'vite'; arguments = 'node_modules\vite\bin\vite.js build' }
)

$out = [System.IO.File]::Create($outLog)
$err = [System.IO.File]::Create($errLog)
$peakBytes = 0
$peakStep = ''
$failed = ''
try {
    foreach ($step in $steps) {
        $start = New-Object System.Diagnostics.ProcessStartInfo
        $start.FileName = $node
        $start.Arguments = $step.arguments
        $start.WorkingDirectory = $root
        $start.UseShellExecute = $false
        $start.CreateNoWindow = $true
        $start.RedirectStandardOutput = $true
        $start.RedirectStandardError = $true
        $proc = [System.Diagnostics.Process]::Start($start)
        $copyOut = $proc.StandardOutput.BaseStream.CopyToAsync($out)
        $copyErr = $proc.StandardError.BaseStream.CopyToAsync($err)
        # The peak is read every 50 ms while the step runs: once it has exited it can no longer be asked.
        # Refresh() comes first, because a Process keeps the values it read the first time.
        while (-not $proc.HasExited) {
            try {
                $proc.Refresh()
                if ($proc.PeakWorkingSet64 -gt $peakBytes) { $peakBytes = $proc.PeakWorkingSet64; $peakStep = $step.name }
            } catch {
                # it exited between the question and the answer; its peak is already noted
            }
            Start-Sleep -Milliseconds 50
        }
        $proc.WaitForExit()
        $copyOut.Wait()
        $copyErr.Wait()
        if ($proc.ExitCode -ne 0) {
            $failed = "$($step.name) exited with code $($proc.ExitCode)"
            break
        }
    }
} finally {
    $out.Dispose()
    $err.Dispose()
}

$peakMb = [math]::Round($peakBytes / 1MB)
if ($failed -eq '') {
    Write-Output "build ok; peak working set of a build step: $peakMb MB ($peakStep)"
    exit 0
}
Write-Output "build FAILED: $failed; see $outLog and $errLog"
exit 1
