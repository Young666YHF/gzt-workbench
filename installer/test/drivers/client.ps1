# For test\client.test.js. Loads lib\common.ps1 of the installer and asks it where the client of a channel is.
#
#   -Mode find       Find-ChannelClient, with its three sources replaced by fixed answers: which of them wins, and
#                    what is asked of them
#   -Mode shortcuts  Get-ClientFromShortcuts as it is, on a folder of real shortcuts made for the test
#   -Mode installed  Get-ClientFromInstalled as it is, on a list of installed programs made up for the test
#   -Mode names      Get-ClientImageName: the name from clients.json, and nothing for a channel that is not listed
#   -Mode given      Resolve-QmxClientGiven (lib\qmx.ps1) as it is, on what the test wrote into given.txt
#
# Nothing is asked of the machine beyond the folder the test names: no process is looked for, and the registry is not
# read (in the modes find and installed the functions that would are replaced before anything calls them).
param(
    [Parameter(Mandatory = $true)][string]$Mode,
    [Parameter(Mandatory = $true)][string]$Installer,
    [Parameter(Mandatory = $true)][string]$Folder,
    [string]$Image = '',
    [Parameter(Mandatory = $true)][string]$Out
)
$ErrorActionPreference = 'Stop'
. (Join-Path $Installer 'lib\common.ps1')

function Save-Out { param($Object) [IO.File]::WriteAllText($Out, (ConvertTo-Json -InputObject $Object -Depth 6), (New-Object Text.UTF8Encoding($false))) }

switch ($Mode) {
    'names' {
        $listed = Get-ClientImageName 'qmx'
        $other = Get-ClientImageName 'nobody'
        Save-Out ([pscustomobject]@{ listed = $listed; endsWithExe = $listed.EndsWith('.exe'); other = $other })
    }
    'find' {
        # The three sources answer what the case says, and write down that they were asked. The stand-ins have names of
        # their own here and are put in the place of the real functions at run time: the installer's files alone say what
        # is where (test\sources.test.js looks for a function defined twice).
        $script:asked = @()
        $script:answers = (ConvertFrom-Json -InputObject ([IO.File]::ReadAllText((Join-Path $Folder 'case.json'), [Text.Encoding]::UTF8)))
        $check = {
            param([string]$ImageName, [string]$Source)
            $script:asked += $Source
            if ($ImageName -ne $script:answers.image) { throw 'asked for another name than the one clients.json lists' }
        }
        $script:standing = @{
            processes = {
                param([string]$ImageName)
                & $check $ImageName 'processes'
                return [string]$script:answers.processes
            }
            shortcuts = {
                param([string]$ImageName, [string[]]$Folders = @())
                & $check $ImageName 'shortcuts'
                return [string]$script:answers.shortcuts
            }
            installed = {
                param([string]$ImageName, $Entries = @())
                & $check $ImageName 'installed'
                return [string]$script:answers.installed
            }
        }
        Set-Item -Path function:Get-ClientFromProcesses -Value $script:standing.processes
        Set-Item -Path function:Get-ClientFromShortcuts -Value $script:standing.shortcuts
        Set-Item -Path function:Get-ClientFromInstalled -Value $script:standing.installed
        $found = Find-ChannelClient 'qmx'
        Save-Out ([pscustomobject]@{ found = $found; asked = @($script:asked) })
    }
    'shortcuts' {
        # The folder of the test and one that is not there: the latter is passed over.
        $found = Get-ClientFromShortcuts -ImageName $Image -Folders @((Join-Path $Folder 'links'), (Join-Path $Folder 'not-a-folder'))
        Save-Out ([pscustomobject]@{ found = $found })
    }
    'given' {
        # What -ClientExe makes of what the person says: lib\qmx.ps1 as it is.
        . (Join-Path $Installer 'lib\qmx.ps1')
        Save-Out ([pscustomobject]@{ given = (Resolve-QmxClientGiven -Given ([IO.File]::ReadAllText((Join-Path $Folder 'given.txt'), [Text.Encoding]::UTF8))) })
    }
    'installed' {
        $entries = @(ConvertFrom-Json -InputObject ([IO.File]::ReadAllText((Join-Path $Folder 'case.json'), [Text.Encoding]::UTF8)) | ForEach-Object { $_ })
        Save-Out ([pscustomobject]@{ found = (Get-ClientFromInstalled -ImageName 'chat.exe' -Entries $entries) })
    }
}
