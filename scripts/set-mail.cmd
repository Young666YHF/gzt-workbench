@echo off
rem Connects the gzt workbench's mailbox: asks for the account and its client password. Run by double-clicking.
rem Both are typed twice at a hidden prompt and never appear on the command line. UTF-8 code page so the Chinese
rem messages display.
chcp 65001 >nul
cd /d "%~dp0.."
rem node.exe is found the way every script of the workbench finds it (scripts\node-path.cmd).
call "%~dp0node-path.cmd"
"%GZT_NODE%" --disable-warning=ExperimentalWarning src\cli\set-mail.js
if errorlevel 1 (
  echo.
  echo The mailbox was NOT connected.
)
pause
