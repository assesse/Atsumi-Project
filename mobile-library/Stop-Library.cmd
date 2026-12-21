@echo off
node "%~dp0pc\manage.mjs" stop
if errorlevel 1 echo PC library is not running.

