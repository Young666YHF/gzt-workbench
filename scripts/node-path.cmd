@echo off
rem Where node.exe is found, for the batch files of the workbench that start it. Call this file from the
rem workbench's directory (after cd /d "%~dp0.."): it sets GZT_NODE and nothing else. In this order: the path
rem written on the first line of config\node.txt, the copy installed beside the workbench (runtime\node\node.exe),
rem then whatever node.exe comes first on PATH. The same order as scripts\node-path.ps1; keep the two alike.
set "GZT_NODE="
if exist "config\node.txt" set /p GZT_NODE=<config\node.txt
if defined GZT_NODE if not exist "%GZT_NODE%" set "GZT_NODE="
if not defined GZT_NODE if exist "runtime\node\node.exe" set "GZT_NODE=%CD%\runtime\node\node.exe"
if not defined GZT_NODE set "GZT_NODE=node.exe"
