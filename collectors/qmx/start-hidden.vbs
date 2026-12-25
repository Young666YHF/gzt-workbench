' Starts the launcher without a window, the way the watchdog task does.
' Everything is derived from the folder this file lies in.
Option Explicit
Dim shell, files, folder, launcher, config, command
Set shell = CreateObject("WScript.Shell")
Set files = CreateObject("Scripting.FileSystemObject")
folder = files.GetParentFolderName(WScript.ScriptFullName)
launcher = files.BuildPath(folder, "launcher.ps1")
config = files.BuildPath(folder, "config.json")
command = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File " & Chr(34) & launcher & Chr(34) & " -Config " & Chr(34) & config & Chr(34) & " -Watchdog"
shell.Run command, 0, False
