@echo off
rem Launcher for the bookpack splitter. All logic lives in launch.ps1 (UTF-8),
rem so this file stays pure ASCII and never breaks under any console codepage.
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0launch.ps1" %*
if errorlevel 1 pause
