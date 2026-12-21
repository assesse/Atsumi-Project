@echo off
pwsh -NoProfile -File "%~dp0pc\start.ps1"
if errorlevel 1 pause
