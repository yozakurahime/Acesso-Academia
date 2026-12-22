@echo off
cd /d "%~dp0"
set "GIT_TERMINAL_PROMPT=0"
set "GCM_INTERACTIVE=never"
git pull --ff-only origin main >nul 2>&1
start "" wscript.exe //B //Nologo "%~dp0scripts\launch-tray.vbs"
exit /b 0
