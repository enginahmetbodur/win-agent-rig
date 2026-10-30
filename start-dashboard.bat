@echo off
title Win-Agent-Rig - Native Windows Multi-CLI Orchestrator
cd /d "%~dp0"
echo Starting Win-Agent-Rig Server on http://localhost:4321 ...
start "" "http://localhost:4321"
node src/server/index.mjs
pause
