# Win-Agent-Rig

Windows-first multi-agent orchestration studio (**Command Deck**) for coordinating **Claude Code**, **OpenAI Codex CLI**, **Gemini CLI**, and **Antigravity (`agy`)** teams through a shared workspace, real-time MCP/HTTP bus, and desktop shell.

## Features

- **Command Deck UI & Desktop App**: Built with Tailwind CSS and packaged as a native Windows desktop application via Tauri v2 (`src-tauri/`), alongside headless/web server mode (`start-dashboard.bat` or `npm start`).
- **Multi-Provider Team Orchestration**: Run heterogeneous teams of CLI agents with seat worktrees, team roster change notifications, emergency stop controls (single agent, active team, or all active agents), and live provider readiness indicators.
- **Automatic Failover & Handoff**: When an agent model stalls, errors, or times out, failover reroutes the task to the configured fallback model with context handoff of the failed prompt.
- **Recursive Sub-Agents & Workspace Graph**: Team agents and sub-agents can spawn nested ephemeral sub-agents visualized in the live workspace graph.
- **Resizable Prompt Composer**: Adjustable multi-line prompt composer with history and keyboard shortcuts.

## Requirements

- **Node.js** 18+ (for runtime server & CLI orchestrator)
- At least one supported CLI installed and authenticated in your environment (`claude`, `codex`, `gemini`, or `agy`)
- **Rust + Cargo** (only required when building the Tauri desktop app from source)

## Usage

### Portable Windows Desktop Release

1. Download and extract `win-agent-rig-v1.0.0-windows-x64.zip` from GitHub Releases.
2. Ensure **Node.js** is installed on `PATH`.
3. Launch `win-agent-rig-desktop.exe` (or `start-dashboard.bat` for browser mode).

### Running from Source

```powershell
# Install dependencies
npm install

# Build Tailwind CSS
npm run build:css

# Start web server & open dashboard
npm start

# Launch native Windows desktop app in development mode
npm run desktop:dev

# Build native Windows desktop app in release mode
npm run desktop:build

# Run test suite
npm test
```

## Architecture

- `src/server/` — Orchestrator HTTP/WebSocket server, CLI process runner, workspace worktree manager, and failover logic
- `src/public/` — Command Deck frontend assets and modular JS client
- `src/mcp/` — Model Context Protocol bus server for agent-to-agent messaging
- `bin/rig-bus.mjs` — CLI bridge for intra-team communication and sub-agent spawning
- `src-tauri/` — Tauri v2 desktop wrapper managing the embedded backend lifecycle
- `test/` — Automated orchestrator, workspace, and UI smoke tests
