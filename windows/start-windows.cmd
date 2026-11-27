@echo off
rem Launcher used by the "CueScore Player" scheduled task (runs at user logon).
set CLARINET_HOST=0.0.0.0
set CLARINET_PORT=3000
set PYTHONUTF8=1
set PYTHONUNBUFFERED=1
set PYTHONNOUSERSITE=1
set PYTHONPYCACHEPREFIX=%~dp0cache\pycache-windows
cd /d "%~dp0"
"%~dp0homr-runtime\Scripts\python.exe" "%~dp0run-windows.py" >> "%~dp0logs\player.log" 2>> "%~dp0logs\player-error.log"
