@echo off
setlocal
title Win-Agent-Rig
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 goto :no_node

node -e "const[a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=5)?0:1)"
if errorlevel 1 goto :old_node

echo Starting Win-Agent-Rig server. The dashboard URL is printed below.
node src/server/index.mjs --open
goto :end

:no_node
echo.
echo [Win-Agent-Rig] Node.js was not found on PATH.
echo Install Node.js 22.5 or newer from https://nodejs.org and open a new terminal.
goto :end

:old_node
set "NODE_VER=unknown"
for /f "delims=" %%v in ('node --version') do set "NODE_VER=%%v"
echo.
echo [Win-Agent-Rig] Node.js %NODE_VER% is too old.
echo Win-Agent-Rig needs Node.js 22.5 or newer. Update it from https://nodejs.org.
goto :end

:end
endlocal
pause
