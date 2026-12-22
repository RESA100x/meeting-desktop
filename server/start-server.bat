@echo off
cd /d "%~dp0"
if exist "..\node\node.exe" (
  "..\node\node.exe" server.js
) else (
  node server.js
)
