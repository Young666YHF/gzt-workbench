// Stand-ins for everything in the launcher that touches the system.
//
// The launcher calls the system only through its own LauncherApi table. This harness replaces
// every entry of that table after loading the launcher. It does not define functions with the
// names of cmdlets: in Windows PowerShell 5.1 a cmdlet takes precedence over such a function
// once its module has been loaded, and a test that shadows Start-Process could really start
// something.
//
// The table of processes is what the test wrote (QMX_TEST_PROCS). A row may carry marks the
// launcher never looks at, only this harness: "collector" (a row that is gone once the collector
// ended by itself), "client" (gone once the client exited). A process the launcher stopped is gone
// too, unless its number is in QMX_TEST_STOP_REFUSED (the system then refuses, and it stays).
// QMX_TEST_WAIT_SLEEP_MS makes the stand-in of the wait take that long; QMX_TEST_CULTURE sets the
// calendar of the thread the launcher runs on. A pause is given no time to wait unless
// QMX_TEST_PAUSE_WAIT says how many seconds; the stand-in of the wait answers at once and counts,
// and after QMX_TEST_COLLECTOR_ENDS_AFTER waits the collector is gone by itself, after
// QMX_TEST_CLIENT_ENDS_AFTER waits the client is.
const HARNESS = String.raw`param([string]$Mode)
$ErrorActionPreference = 'Stop'
function Add-Record { param($Record) [IO.File]::AppendAllText($env:QMX_TEST_CALLS, ((ConvertTo-Json -InputObject $Record -Compress -Depth 4) + [char]10), (New-Object Text.UTF8Encoding($false))) }
function Save-Out { param($Object) [IO.File]::WriteAllText($env:QMX_TEST_OUT, (ConvertTo-Json -InputObject $Object -Depth 6), (New-Object Text.UTF8Encoding($false))) }
function Test-Mark { param($Row, [string]$Name) return ($null -ne $Row.PSObject.Properties[$Name] -and $true -eq $Row.$Name) }
function Install-StandIns {
  $script:LauncherApi.StartProcess = {
    param([string]$File, [string[]]$Arguments, [string]$Folder, [bool]$Hidden)
    Add-Record ([ordered]@{ kind = 'start'; file = $File; args = @($Arguments | Where-Object { $null -ne $_ }); cwd = $Folder; window = $(if ($Hidden) { 'Hidden' } else { '' }); version = $env:GZT_QMX_CLIENT_VERSION })
  }
  $script:LauncherApi.StopProcess = {
    param([int]$Id)
    Add-Record ([ordered]@{ kind = 'stop'; id = $Id })
    if (@($script:stopRefused) -contains $Id) { throw 'the stand-in of the system refused to end this process' }
    $script:ended += $Id
    # QMX_TEST_STOP_LINGERS: the system goes on listing the process for that many looks after it was ended.
    if ($script:stopLingers -gt 0) { $script:lingering[[string]$Id] = $script:stopLingers }
  }
  $script:LauncherApi.ProcessesNamed = {
    param([string]$Name)
    $items = @()
    if (-not [string]::IsNullOrEmpty($env:QMX_TEST_PROCS)) { $items = @(ConvertFrom-Json -InputObject $env:QMX_TEST_PROCS | ForEach-Object { $_ }) }
    if ($script:collectorEnded) { $items = @($items | Where-Object { -not (Test-Mark $_ 'collector') }) }
    if ($script:clientEnded) { $items = @($items | Where-Object { -not (Test-Mark $_ 'client') }) }
    if ($script:ended.Count -gt 0) { $items = @($items | Where-Object { -not ($script:ended -contains [int]$_.ProcessId -and [int]$script:lingering[[string][int]$_.ProcessId] -le 0) }) }
    return @($items | Where-Object { $_.Name -ieq $Name })
  }
  $script:LauncherApi.FindOnPath = {
    param([string]$Name)
    if ($env:QMX_TEST_NODE_ON_PATH) { return [pscustomobject]@{ Source = $env:QMX_TEST_NODE_ON_PATH } }
  }
  $script:LauncherApi.VersionInfoOf = {
    param([string]$Path)
    if ($Path -ieq $env:QMX_TEST_EXE) { return [pscustomobject]@{ FileVersion = $env:QMX_TEST_VERSION } }
    return (Microsoft.PowerShell.Management\Get-Item -LiteralPath $Path).VersionInfo
  }
  $script:LauncherApi.Wait = {
    param([int]$Milliseconds)
    Add-Record ([ordered]@{ kind = 'wait'; ms = $Milliseconds })
    if ($env:QMX_TEST_WAIT_SLEEP_MS) { Start-Sleep -Milliseconds ([int]$env:QMX_TEST_WAIT_SLEEP_MS) }
    foreach ($key in @($script:lingering.Keys)) { if ($script:lingering[$key] -gt 0) { $script:lingering[$key] = $script:lingering[$key] - 1 } }
    $script:waits++
    if ($script:collectorEndsAfter -gt 0 -and $script:waits -ge $script:collectorEndsAfter) { $script:collectorEnded = $true }
    if ($script:clientEndsAfter -gt 0 -and $script:waits -ge $script:clientEndsAfter) { $script:clientEnded = $true }
  }
  $script:LauncherApi.EndLeftovers = {
    param([int]$MainId, [string]$ClientExe)
    Add-Record ([ordered]@{ kind = 'leftovers'; main = $MainId; exe = $ClientExe })
  }
}
switch ($Mode) {
  'parse' {
    $count = 0
    $folder = Split-Path -Parent $env:QMX_TEST_LAUNCHER
    $targets = @($env:QMX_TEST_LAUNCHER) + @(Get-ChildItem -LiteralPath $folder -Filter *.ps1 | ForEach-Object { $_.FullName })
    foreach ($file in $targets) {
      $tokens = $null
      $problems = $null
      [void][System.Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$problems)
      $count = $count + @($problems).Count
    }
    Save-Out ([pscustomobject]@{ errors = $count; files = $targets.Count })
  }
  'version' {
    . $env:QMX_TEST_LAUNCHER -Config 'x'
    $out = @()
    foreach ($c in (ConvertFrom-Json -InputObject $env:QMX_TEST_CASES)) {
      $out += [pscustomobject]@{ supported = [bool](Test-ClientVersion -FileVersion $c.file -Prefixes @($c.prefixes)) }
    }
    Save-Out $out
  }
  'node' {
    . $env:QMX_TEST_LAUNCHER -Config 'x'
    Install-StandIns
    $all = @(Resolve-NodePath -Root $env:QMX_TEST_ROOT 6>&1)
    $found = @($all | Where-Object { $_ -is [string] })
    $notes = @($all | Where-Object { $_ -is [System.Management.Automation.InformationRecord] } | ForEach-Object { $_.ToString() })
    Save-Out ([pscustomobject]@{ found = $(if ($found.Count -gt 0) { $found[0] } else { '' }); notes = $notes })
  }
  'run' {
    if ($env:QMX_TEST_CULTURE) { [Threading.Thread]::CurrentThread.CurrentCulture = [Globalization.CultureInfo]::CreateSpecificCulture($env:QMX_TEST_CULTURE) }
    $on = ConvertFrom-Json -InputObject $env:QMX_TEST_SWITCHES
    $status = $null -ne $on.PSObject.Properties['status']
    $pause = $null -ne $on.PSObject.Properties['pause']
    $resume = $null -ne $on.PSObject.Properties['resume']
    $watchdog = $null -ne $on.PSObject.Properties['watchdog']
    . $env:QMX_TEST_LAUNCHER -Config $env:QMX_TEST_CONFIG -Status:$status -Pause:$pause -Resume:$resume -Watchdog:$watchdog
    Install-StandIns
    $script:LauncherRoot = 'C:\fixture-root'
    $script:waits = 0
    $script:collectorEnded = $false
    $script:clientEnded = $false
    $script:ended = @()
    $script:lingering = @{}
    $script:stopLingers = 0
    if ($env:QMX_TEST_STOP_LINGERS) { $script:stopLingers = [int]$env:QMX_TEST_STOP_LINGERS }
    $script:stopRefused = @()
    if ($env:QMX_TEST_STOP_REFUSED) { $script:stopRefused = @(($env:QMX_TEST_STOP_REFUSED -split ',') | ForEach-Object { [int]$_ }) }
    $script:collectorEndsAfter = [int]$env:QMX_TEST_COLLECTOR_ENDS_AFTER
    $script:clientEndsAfter = [int]$env:QMX_TEST_CLIENT_ENDS_AFTER
    # A pause waits only where the test says how long; by default it is given no time at all.
    $script:pauseWaitSeconds = 0
    if ($env:QMX_TEST_PAUSE_WAIT) { $script:pauseWaitSeconds = [int]$env:QMX_TEST_PAUSE_WAIT }
    Save-Out ([pscustomobject]@{ code = (Invoke-Launcher) })
  }
}
`;

export default HARNESS.split('\n').join('\r\n');
