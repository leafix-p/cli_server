@echo off
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\run.ps1" %*
set "RC=%ERRORLEVEL%"
rem pause only when launched from Explorer (double-click)
echo %cmdcmdline% | find /i "%~nx0" >nul && pause
exit /b %RC%
