' Runs ensure.ps1 without showing a window.
' Started by the GztWorkbench scheduled task and safe to run by hand.
Option Explicit
Dim shell, script
Set shell = CreateObject("WScript.Shell")
script = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\")) & "ensure.ps1"
shell.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & script & """", 0, False
