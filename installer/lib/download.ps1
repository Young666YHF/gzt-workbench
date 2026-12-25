# Files the list names: fetched from their own address or from a mirror, taken only when their SHA-256 is the list's,
# and unzipped.
#
# ASCII only: Windows PowerShell 5.1 misreads BOM-less files with non-ASCII text.

# The SHA-256 of a file, in small letters; nothing where there is no file.
function Get-FileSha256 {
    param([Parameter(Mandatory = $true)][string]$Path)
    if (-not (Test-IsFile $Path)) { return '' }
    return ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant())
}

# Brings a file of the list into the folder of downloads, through Save-WebFile. Its own address is asked first, then
# each mirror, until one of them gives a file whose hash is the list's. A file that is already there with the right
# hash is not fetched again.
# Answers:
#   Ok          whether a file with the list's hash is there
#   File        where it is
#   Fetched     whether it was fetched now (false where it was already there)
#   ViaMirror   whether it came from a mirror
#   Reason      where it did not work: 'hash' where an address gave a file that is not the list's, 'download' otherwise
#   Detail      what went wrong, for the sentence
function Get-ListedFile {
    param(
        [Parameter(Mandatory = $true)]$Row,
        [string[]]$Mirrors = @(),
        [Parameter(Mandatory = $true)][string]$Folder,
        [int]$TimeoutSeconds = 600
    )
    $name = [IO.Path]::GetFileName(([Uri]$Row.Url).AbsolutePath)
    $file = Join-Path $Folder $name
    if ((Get-FileSha256 $file) -eq $Row.Sha256) { return @{ Ok = $true; File = $file; Fetched = $false; ViaMirror = $false; Reason = ''; Detail = '' } }

    Make-Folder $Folder
    $part = $file + '.part'
    $addresses = @(@($Row.Url) + @($Mirrors))
    $lastFailure = ''
    $aFileCame = $false
    for ($i = 0; $i -lt $addresses.Length; $i++) {
        $address = [string]$addresses[$i]
        if ($i -gt 0) { Say (Msg 'download.mirror' $name) }
        try {
            Save-WebFile -Address $address -OutFile $part -TimeoutSeconds $TimeoutSeconds
        } catch {
            $lastFailure = Get-ErrorText $_
            continue
        }
        if ((Get-FileSha256 $part) -eq $Row.Sha256) {
            # Over what an earlier run left under this name: a copy of the same file with another content.
            if (Test-IsFile $file) { [IO.File]::Replace($part, $file, [NullString]::Value) } else { [IO.File]::Move($part, $file) }
            return @{ Ok = $true; File = $file; Fetched = $true; ViaMirror = ($i -gt 0); Reason = ''; Detail = '' }
        }
        $aFileCame = $true
    }
    $reason = 'download'
    if ($aFileCame) { $reason = 'hash' }
    return @{ Ok = $false; File = $file; Fetched = $false; ViaMirror = $false; Reason = $reason; Detail = $lastFailure }
}

# Unzips a file into a folder that is not there yet. A name in the zip that would write outside the folder is refused.
function Expand-ListedFile {
    param([Parameter(Mandatory = $true)][string]$Zip, [Parameter(Mandatory = $true)][string]$Folder)
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    if (Test-Path -LiteralPath $Folder) { throw ('the folder is already there: ' + $Folder) }
    Make-Folder $Folder
    $full = [IO.Path]::GetFullPath($Folder).TrimEnd('\') + '\'
    $archive = [IO.Compression.ZipFile]::OpenRead($Zip)
    try {
        if ($archive.Entries.Count -eq 0) { throw 'the zip holds nothing' }
        foreach ($entry in $archive.Entries) {
            $written = [IO.Path]::GetFullPath((Join-Path $Folder $entry.FullName))
            if (-not $written.StartsWith($full, [StringComparison]::OrdinalIgnoreCase)) { throw ('a name in the zip writes outside the folder: ' + $entry.FullName) }
        }
    } finally {
        $archive.Dispose()
    }
    [IO.Compression.ZipFile]::ExtractToDirectory($Zip, $Folder)
}

# Where what was unzipped is: inside the folder of the extraction. A zip that keeps everything under one folder of
# its own (the zip of Node) is answered with that folder; one whose files stand at the top (the embedded Python, a
# wheel) with the folder of the extraction itself. It is read from the zip, not said beforehand.
function Get-ZipSource {
    param([Parameter(Mandatory = $true)][string]$Zip, [Parameter(Mandatory = $true)][string]$Folder)
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [IO.Compression.ZipFile]::OpenRead($Zip)
    $tops = @{}
    $allUnder = $true
    try {
        foreach ($entry in $archive.Entries) {
            $name = $entry.FullName.Replace('/', '\')
            $cut = $name.IndexOf('\')
            if ($cut -lt 0) { $allUnder = $false; continue }
            $tops[$name.Substring(0, $cut)] = $true
            if ($name.Substring($cut + 1) -eq '') { continue }
        }
    } finally {
        $archive.Dispose()
    }
    $names = @($tops.Keys)
    if ($allUnder -and $names.Length -eq 1) { return (Join-Path $Folder $names[0]) }
    return $Folder
}
