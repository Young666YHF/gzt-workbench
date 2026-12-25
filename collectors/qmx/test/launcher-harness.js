// Stand-ins for everything in the launcher that touches the system.
//
// The launcher calls the system only through its own LauncherApi table. This harness replaces
// every entry of that table after loading the launcher. It does not define functions with the
// names of cmdlets: in Windows PowerShell 5.1 a cmdlet takes precedence over such a function
// once its module has been loaded, and a test that shadows Start-Process could really start
// something.
const HARNESS = String.raw`param([string]$Mode)
$ErrorActionPreference = 'Stop'
function Add-Record { param($Record) [IO.File]::AppendAllText($env:QMX_TEST_CALLS, ((ConvertTo-Json -InputObject $Record -Compress -Depth 4) + [char]10), (New-Object Text.UTF8Encoding($false))) }
function Save-Out { param($Object) [IO.File]::WriteAllText($env:QMX_TEST_OUT, (ConvertTo-Json -InputObject $Object -Depth 6), (New-Object Text.UTF8Encoding($false))) }
function Install-StandIns {
  $script:LauncherApi.StartProcess = {
    param([string]$File, [string[]]$Arguments, [string]$Folder, [bool]$Hidden)
    Add-Record ([ordered]@{ kind = 'start'; file = $File; args = @($Arguments | Where-Object { $null -ne $_ }); cwd = $Folder; window = $(if ($Hidden) { 'Hidden' } else { '' }); version = $env:GZT_QMX_CLIENT_VERSION })
  }
  $script:LauncherApi.StopProcess = {
    param([int]$Id)
    Add-Record ([ordered]@{ kind = 'stop'; id = $Id })
  }
  $script:LauncherApi.ProcessesNamed = {
    param([string]$Name)
    $items = @()
    if (-not [string]::IsNullOrEmpty($env:QMX_TEST_PROCS)) { $items = @(ConvertFrom-Json -InputObject $env:QMX_TEST_PROCS | ForEach-Object { $_ }) }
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
    $on = ConvertFrom-Json -InputObject $env:QMX_TEST_SWITCHES
    $status = $null -ne $on.PSObject.Properties['status']
    $pause = $null -ne $on.PSObject.Properties['pause']
    $resume = $null -ne $on.PSObject.Properties['resume']
    $watchdog = $null -ne $on.PSObject.Properties['watchdog']
    . $env:QMX_TEST_LAUNCHER -Config $env:QMX_TEST_CONFIG -Status:$status -Pause:$pause -Resume:$resume -Watchdog:$watchdog
    Install-StandIns
    $script:LauncherRoot = 'C:\fixture-root'
    Save-Out ([pscustomobject]@{ code = (Invoke-Launcher) })
  }
}
`;

export default HARNESS.split('\n').join('\r\n');
