@echo off
cd /d "%~dp0"
if not exist logs mkdir logs
set "NODE_EXE=%~dp0..\node\node.exe"
if exist "%~dp0node-path.txt" set /p NODE_EXE=<"%~dp0node-path.txt"
if not exist "%NODE_EXE%" set "NODE_EXE=node"
set "MM_SUPERVISED=1"
:loop
if exist logs\server.log (
  for %%A in (logs\server.log) do if %%~zA GTR 5242880 del logs\server.log
)
"%NODE_EXE%" server.js >> logs\server.log 2>&1
timeout /t 2 /nobreak >nul
goto loop
