// Stand-ins for the three calls through which the leftover script touches the system: reading the process
// table, ending one process, and waiting.
//
// The script reaches the system only through its own LeftoverApi table. This harness replaces every entry
// of that table after loading the script, before anything is read or ended. It does not define functions
// with the names of cmdlets: in Windows PowerShell 5.1 a cmdlet takes precedence over such a function once
// its module has been loaded, so a test that shadowed Stop-Process by name could really end a process.
const HARNESS = String.raw`param([string]$Mode)
$ErrorActionPreference = 'Stop'
function Add-Record { param($Record) [IO.File]::AppendAllText($env:QMX_TEST_CALLS, ((ConvertTo-Json -InputObject $Record -Compress -Depth 4) + [char]10), (New-Object Text.UTF8Encoding($false))) }
function Save-Out { param($Object) [IO.File]::WriteAllText($env:QMX_TEST_OUT, (ConvertTo-Json -InputObject $Object -Depth 6), (New-Object Text.UTF8Encoding($false))) }
switch ($Mode) {
  'run' {
    . $env:QMX_TEST_SCRIPT -MainPid ([int]$env:QMX_TEST_MAIN) -ClientExe $env:QMX_TEST_EXE -WaitSeconds ([int]$env:QMX_TEST_WAIT)
    # The table as the test wrote it. A row may carry "helper": true, which only the stand-in of the wait looks at.
    $script:table = @()
    if (-not [string]::IsNullOrEmpty($env:QMX_TEST_PROCS)) { $script:table = @(ConvertFrom-Json -InputObject $env:QMX_TEST_PROCS | ForEach-Object { $_ }) }
    # After this many waits the helpers are gone by themselves.
    $script:goneAfter = [int]$env:QMX_TEST_GONE_AFTER
    # On the n-th reading of the table, the process of the given number is gone (n:id).
    $script:dropOnRead = [string]$env:QMX_TEST_DROP_ON_READ
    # After this many waits a process of the image holds the main number again.
    $script:mainBackAfter = [int]$env:QMX_TEST_MAIN_BACK_AFTER
    $script:waits = 0
    $script:reads = 0
    $script:ended = @()
    $script:LeftoverApi.Processes = {
      param([string]$Name)
      $script:reads++
      if ($script:dropOnRead -ne '') {
        $parts = $script:dropOnRead.Split(':')
        if ($script:reads -eq [int]$parts[0]) { $script:table = @($script:table | Where-Object { [int]$_.ProcessId -ne [int]$parts[1] }) }
      }
      return @($script:table | Where-Object { $_.Name -ieq $Name })
    }
    $script:LeftoverApi.End = {
      param($Process)
      $id = [int]$Process.ProcessId
      Add-Record ([ordered]@{ kind = 'end'; id = $id })
      $script:ended += $id
    }
    $script:LeftoverApi.Wait = {
      param([int]$Milliseconds)
      Add-Record ([ordered]@{ kind = 'wait'; ms = $Milliseconds })
      $script:waits++
      if ($script:goneAfter -gt 0 -and $script:waits -ge $script:goneAfter) { $script:table = @($script:table | Where-Object { -not $_.helper }) }
      if ($script:mainBackAfter -gt 0 -and $script:waits -ge $script:mainBackAfter) {
        $back = @($script:table)[0].PSObject.Copy()
        $back.ProcessId = [int]$env:QMX_TEST_MAIN
        $back.ParentProcessId = 1
        $back.helper = $false
        $script:table = @($script:table) + @($back)
      }
    }
    $all = @(Invoke-LeftoverCleanup 6>&1)
    $codes = @($all | Where-Object { $_ -is [int] })
    $lines = @($all | Where-Object { $_ -is [string] })
    Save-Out ([pscustomobject]@{ code = $(if ($codes.Count -gt 0) { $codes[0] } else { -1 }); line = $(if ($lines.Count -gt 0) { $lines[0] } else { '' }); waits = $script:waits; reads = $script:reads; ended = @($script:ended) })
  }
}
`;

export default HARNESS.split('\n').join('\r\n');
