# What a test wants to know of the installer's own files, asked in one start of PowerShell:
#   every .ps1 under the folder parses, and which functions each one defines;
#   every sentence of messages.json is found and formats with eight places filled;
#   what Hide-Private makes of two lines the environment variables GZT_INSPECT_PRIVATE and GZT_INSPECT_ACCOUNT carry.
#   powershell -NoProfile -ExecutionPolicy Bypass -File inspect.ps1 -Installer <installer> -Out <file of JSON>
# A test helper: it changes nothing.
param(
    [Parameter(Mandatory = $true)][string]$Installer,
    [Parameter(Mandatory = $true)][string]$Out
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
$ProgressPreference = 'SilentlyContinue'
# Without the separator at the end, so that a file's own path is cut at the right place.
$Installer = $Installer.TrimEnd('\')

$report = @{ Parses = @(); Messages = @{}; Hidden = @() }
foreach ($file in @(Get-ChildItem -LiteralPath $Installer -Recurse -File -Filter '*.ps1')) {
    $relative = $file.FullName.Substring($Installer.Length + 1)
    $tokens = $null
    $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($file.FullName, [ref]$tokens, [ref]$errors)
    $functions = @($ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $true))
    # A parameter that the body of its own function gives a value to, under any case: in PowerShell that is the
    # parameter itself, and a local variable that merely looks like it takes its place.
    $overwritten = @()
    foreach ($function in $functions) {
        $block = $function.Body.ParamBlock
        if ($null -eq $block) { continue }
        $parameters = @($block.Parameters | ForEach-Object { $_.Name.VariablePath.UserPath.ToLowerInvariant() })
        if ($parameters.Length -eq 0) { continue }
        $given = @()
        foreach ($statement in $function.Body.FindAll({ param($node) $node -is [System.Management.Automation.Language.AssignmentStatementAst] -or $node -is [System.Management.Automation.Language.ForEachStatementAst] }, $true)) {
            if ($statement -is [System.Management.Automation.Language.ForEachStatementAst]) { $given += $statement.Variable.VariablePath.UserPath }
            elseif ($statement.Left -is [System.Management.Automation.Language.VariableExpressionAst]) { $given += $statement.Left.VariablePath.UserPath }
        }
        foreach ($name in $given) {
            if ($name -eq '_') { continue }
            $low = $name.Split(':')[0].ToLowerInvariant()
            if ($parameters -contains $low) { $overwritten += ($function.Name + ': $' + $name) }
        }
    }
    $report.Parses += @{ File = $relative; Errors = @($errors | ForEach-Object { 'line ' + $_.Extent.StartLineNumber + ': ' + $_.Message }); Functions = @($functions | ForEach-Object { $_.Name }); Overwritten = @($overwritten | Select-Object -Unique) }
}

. (Join-Path $Installer 'lib\common.ps1')
Initialize-Installer
foreach ($key in @($script:messages.Keys | Sort-Object)) {
    try {
        $report.Messages[$key] = (Msg $key 1 2 3 4 5 6 7 8)
    } catch {
        $report.Messages[$key] = 'ERROR: ' + $_.Exception.Message
    }
}
$report.Hidden = @(Hide-Private $env:GZT_INSPECT_PRIVATE) + @(Hide-Private $env:GZT_INSPECT_ACCOUNT)

[IO.File]::WriteAllText($Out, (ConvertTo-Json -InputObject $report -Depth 6), (New-Object System.Text.UTF8Encoding($false)))
exit 0
