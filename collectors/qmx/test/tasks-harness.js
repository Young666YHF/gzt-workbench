// Stand-ins for the five calls through which the task script talks to the Task Scheduler.
//
// The script calls the Task Scheduler only through its own TaskApi table. This harness replaces
// every entry of that table after loading the script, before anything is installed, removed or run.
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
      return [pscustomobject]@{ TaskName = $TaskName; State = 'Ready'; Actions = @([pscustomobject]@{ Execute = 'pythonw.exe'; Arguments = '-X utf8 "sync.py"' }) }
    }
  }
  $script:TaskApi.Info = {
    param([string]$TaskName)
    return [pscustomobject]@{ LastRunTime = '2026-12-31 12:00:00'; LastTaskResult = 0; NextRunTime = '2026-12-31 12:01:00' }
  }
  $script:TaskApi.Start = {
    param([string]$TaskName)
    Add-Record ([ordered]@{ kind = 'start'; name = $TaskName })
  }
}
switch ($Mode) {
  'run' {
    $interval = 1
    if ($env:QMX_TEST_INTERVAL) { $interval = [int]$env:QMX_TEST_INTERVAL }
    . $env:QMX_TEST_SCRIPT -Action $env:QMX_TEST_ACTION -PythonW $env:QMX_TEST_PYTHONW -Root $env:QMX_TEST_ROOT -TaskSuffix $env:QMX_TEST_SUFFIX -IntervalMinutes $interval
    Install-StandIns
    $all = @(Invoke-TaskSetup 6>&1)
    $codes = @($all | Where-Object { $_ -is [int] })
    Save-Out ([pscustomobject]@{ code = $(if ($codes.Count -gt 0) { $codes[0] } else { -1 }); lines = @($all | Where-Object { $_ -is [System.Management.Automation.InformationRecord] } | ForEach-Object { $_.ToString() }) })
  }
}
`;

export default HARNESS.split('\n').join('\r\n');
