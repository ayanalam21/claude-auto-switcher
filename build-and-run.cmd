@echo off
cd /d "%~dp0"
echo Building Claude Auto Switcher...
call node build\build.js
if errorlevel 1 goto fail
call node build\build-lite.js
echo Opening Claude Auto Switcher...
start "" "dist\Claude Auto Switcher.exe"
exit /b 0
:fail
echo.
echo Build failed - see the messages above.
pause
exit /b 1
