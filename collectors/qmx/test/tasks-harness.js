// Stand-ins for the four calls through which the task script talks to the Task Scheduler.
//
// The script calls the Task Scheduler only through its own TaskApi table. This harness replaces
// every entry of that table after loading the script, before anything is installed or removed.
// It does not define functions with the names of cmdlets: in Windows PowerShell 5.1 a cmdlet
// takes precedence over such a function once its module has been loaded, so a test that
// shadowed Register-ScheduledTask by name could register a real task.
const HARNESS = String.raw`param([string]$Mode)
$ErrorActionPreference = 'Stop'
function Add-Record { param($Record) [IO.File]::AppendAllText($env:QMX_TEST_CALLS, ((ConvertTo-Json -InputObject $Record -Compress -Depth 4) + [char]10), (New-Object Text.UTF8Encoding($false))) }
function Save-Out { param($Object) [IO.File]::WriteAllText($env:QMX_TEST_OUT, (ConvertTo-Json -InputObject $Object -Depth 6), (New-Object Text.UTF8Encoding($false))) }
function Install-StandIns {
  $script:TaskApi.Register = {
    param([string]$TaskName, $Action, $Trigger, $Settings, $Principal, [string]$Description)
    $first = @($Trigger)[0]
    Add-Record ([ordered]@{
      kind = 'register'; name = $TaskName; execute = $Action.Execute; arguments = $Action.Arguments; working = $Action.WorkingDirectory
      interval = [string]$first.Repetition.Interval; triggerType = [string]$first.CimClass.CimClassName
      batteries = [bool]$Settings.DisallowStartIfOnBatteries; stopOnBatteries = [bool]$Settings.StopIfGoingOnBatteries
      startWhenAvailable = [bool]$Settings.StartWhenAvailable; multiple = [string]$Settings.MultipleInstances
      logon = [string]$Principal.LogonType; runLevel = [string]$Principal.RunLevel; description = $Description
    })
  }
  $script:TaskApi.Unregister = {
    param([string]$TaskName)
    Add-Record ([ordered]@{ kind = 'unregister'; name = $TaskName })
  }
  $script:TaskApi.Get = {
    param([string]$TaskName)
    if ($env:QMX_TEST_INSTALLED -and (@($env:QMX_TEST_INSTALLED.Split(',')) -contains $TaskName)) {
      return [pscustomobject]@{ TaskName = $TaskName; State = 'Ready'; Actions = @([pscustomobject]@{ Execute = 'wscript.exe'; Arguments = '"fixture"' }) }
    }
  }
  $script:TaskApi.Info = {
    param([string]$TaskName)
    return [pscustomobject]@{ LastRunTime = '2026-12-24 15:04:05'; LastTaskResult = 0; NextRunTime = '2026-12-24 15:05:00' }
  }
}
switch ($Mode) {
  'run' {
    . $env:QMX_TEST_SCRIPT -Action $env:QMX_TEST_ACTION -PythonW $env:QMX_TEST_PYTHONW -Node $env:QMX_TEST_NODE -Root $env:QMX_TEST_ROOT -TaskSuffix $env:QMX_TEST_SUFFIX
    Install-StandIns
    $all = @(Invoke-TaskSetup 6>&1)
    $codes = @($all | Where-Object { $_ -is [int] })
    Save-Out ([pscustomobject]@{ code = $(if ($codes.Count -gt 0) { $codes[0] } else { -1 }); lines = @($all | Where-Object { $_ -is [System.Management.Automation.InformationRecord] } | ForEach-Object { $_.ToString() }) })
  }
}
`;

export default HARNESS.split('\n').join('\r\n');
