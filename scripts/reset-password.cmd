@echo off
rem Set or reset the gzt workbench passphrase. Run by double-clicking.
rem The passphrase is typed twice at a hidden prompt and never appears on
rem the command line. UTF-8 code page so the Chinese messages display.
chcp 65001 >nul
cd /d "%~dp0.."
rem node.exe is found the way every script of the workbench finds it (scripts\node-path.cmd).
call "%~dp0node-path.cmd"
"%GZT_NODE%" --disable-warning=ExperimentalWarning src\cli\set-password.js
if errorlevel 1 (
  echo.
  echo The passphrase was NOT changed.
)
pause
