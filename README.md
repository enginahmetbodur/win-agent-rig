# Win-Agent-Rig

Win-Agent-Rig is a Windows-first studio for running teams of CLI coding agents on a project. A team has seats: one lead and a set of workers. Each seat runs an external agent CLI as a child process. Seats talk to each other through a local message bus. This is version 1.0.1.

## Supported providers

CLI agents:

- Claude Code (`claude`)
- OpenAI Codex CLI (`codex`)
- Antigravity (`agy`)

HTTP model providers, configured in Settings → Providers:

- Ollama
- NVIDIA

## Requirements

- Node.js 22.5 or newer. The server uses the built-in `node:sqlite` module.
- At least one of the CLIs above installed and signed in, or an HTTP provider configured.
- Git, for per-seat worktrees. This is optional.
- Rust and Cargo, only to build the desktop app from source.

## Running

### Install and start the server

Install the dependencies:

```powershell
npm install
```

Start the server:

```powershell
npm start
```

The server listens on http://127.0.0.1:4321 by default. Set the `PORT` environment variable to use another port. If port 4321 is busy and `PORT` is not set, the server picks a free port and prints it.

### Open the dashboard

The server prints a launch link in this form:

```
http://127.0.0.1:<port>/?k=…
```

Open the dashboard with one of these:

- The launch link.
- The `--open` option.
- The `start-dashboard.bat` file. It checks Node, starts the server and opens the dashboard.
- The desktop app.

If you open the bare address without using the launch link first, the dashboard shows a "locked" page. The dashboard session must not be obtainable by other local processes, including the agents.

### Desktop app

The desktop app uses Tauri v2. Run it in development mode:

```powershell
npm run desktop:dev
```

Build it in release mode:

```powershell
npm run desktop:build
```

The desktop window is frameless. It has its own minimise, maximise and close buttons.

### Other scripts

Rebuild `src/public/tailwind.css` after you change Tailwind classes:

```powershell
npm run build:css
```

Copy the bundled Inter, Space Grotesk and JetBrains Mono woff2 files from the `@fontsource` packages into `src/public/fonts`:

```powershell
npm run fonts:copy
```

Run the test suite:

```powershell
npm test
```

### Exit codes

The server exits with these codes:

| Code | Meaning |
|------|---------|
| 2 | The requested port is in use. |
| 3 | Another instance is using the database. |

### One instance per database

A lock file next to the database prevents two instances from sharing it. The lock file has a heartbeat.

### Data and logs

- Database: `data/orchestrator.sqlite` in the app folder. Set `RIG_DB_PATH` to use another path.
- Desktop server log: `%LOCALAPPDATA%\Win-Agent-Rig\logs\server.log`

## The screens

- **Workspace.** The mission card shows the title, start time, elapsed time and up to four steps. It has the Pause and Stop team buttons. Below it, agent lanes show a timeline (plan, dispatch, task, report, question, review and sub-agent bars) or a graph view. The prompt composer is in the workspace. On the right are the "Needs you" inbox and the Activity feed. Click a lane or a graph node to open the inspector drawer. The drawer has these tabs: Chat, Thoughts & Tools, Raw CLI and Worktree.
- **Teams Studio.** Create, clone, edit and delete teams and their agents. For each agent you set the name, role, provider, model, system prompt, lead, the "Can spawn sub-agents" flag and the team permission mode.
- **Project Matrix.** All projects with their teams side by side. It also has an inbox across projects.
- **Tasks and logs.**
- **Settings.** Providers, appearance and security. The light theme is the default. The dark theme is also available.

The UI is available in English and Turkish.

## Security model

### Permission modes

Set the app default in Settings → Security → Permission mode. Each team can override the default in Teams Studio.

| Mode | What agents may do | Claude (`claude`) | Codex (`codex`) | Antigravity (`agy`) |
|------|--------------------|-------------------|-----------------|---------------------|
| `bypass` (default) | Agents run with approvals and sandbox off. They can run any command and change any file your user account can change. | `--dangerously-skip-permissions` | `--dangerously-bypass-approvals-and-sandbox` | `--dangerously-skip-permissions` |
| `workspace` (experimental) | Agents edit files inside the workspace without prompts. | `--permission-mode acceptEdits --permission-prompts none --allowedTools mcp__team-bus` | `-c sandbox_mode="workspace-write" -c approval_policy="never" -c sandbox_workspace_write.network_access=true` | `--mode accept-edits --sandbox` |
| `readonly` (experimental) | Agents read and search only. | `--permission-mode dontAsk --permission-prompts none --allowedTools Read Grep Glob mcp__team-bus --disallowedTools Write Edit MultiEdit NotebookEdit Bash PowerShell` | `-c sandbox_mode="read-only" -c approval_policy="never"` | `--mode plan --sandbox` |

Measured on Windows (claude 2.1.332, codex-cli 0.172.0, agy 1.5.20):

- claude `workspace`: edits and commands are allowed. The mode works.
- claude `readonly`: the first measurement blocked nothing, because user-level Claude settings can pre-allow tools. A deny list for write and shell tools was added afterwards. It has not been re-measured.
- codex `readonly`: edits are blocked. Read-only commands run.
- codex `workspace`: hangs on Windows, because the CLI's workspace sandbox helper fails to start. Do not use this mode with codex on Windows.
- agy `workspace`: file edits are allowed. Shell commands are denied.
- agy `readonly`: shell commands are denied.

Notes on the modes:

- `bypass` is the default because agent teams need to build and test. While a team runs in `bypass`, the UI shows a "Bypass mode" badge.
- The two experimental modes pass the flags above. The flags are taken from the CLIs' help output for claude 2.1.332, codex-cli 0.172.0 and agy 1.5.20. They were measured once each, with the results listed above; treat both modes as experimental until they are measured again on your CLI versions.
- Failover and sub-agents use the team's mode.

### Agent environment

Set this in Settings → Security → Agent environment. There are two options:

- `inherit` (default). Agents get your environment variables, except this app's own secrets.
- `minimal`. Agents get a fixed allow-list. The list has these parts:
  - Windows basics.
  - Proxy and certificate variables.
  - Provider prefixes: `ANTHROPIC_`, `CLAUDE_`, `OPENAI_`, `CODEX_`, `GEMINI_`, `GOOGLE_`.
  - Names you list under "Extra variables".

In both modes, the following are never passed to agents: the app's shutdown secret, the launch key, the UI token, the database path, the port, and the stored NVIDIA API key.

### Tokens and identity

- Each agent turn gets its own short-lived token. The token is valid only for the message bus. It identifies exactly one seat of one team in one project. It is revoked when the turn ends. An agent cannot act as another seat. An agent cannot reach another team's tasks.
- The dashboard authenticates with a session cookie. The cookie is created from the launch link. The dashboard token is not embedded in any page.

### What this does not protect against

- In `bypass` mode, an agent has your full user rights. The modes and tokens above limit mistakes and cross-talk. They do not stop a determined process running as you.
- The "Can spawn sub-agents" flag controls sub-agents started through the rig. Agent CLIs that have their own sub-agent tools are not affected by it. Claude Code's Task tool is one example.
- In web mode (`npm start` or `start-dashboard.bat`), the server cannot guarantee that a grand-child process is terminated when its parent has already exited. The desktop app runs the backend inside a Windows Job Object, which closes this gap.

## Stopping, pausing, shutting down

- **Pause** (mission card). Holds new turns. Tasks and questions stay as they are. **Resume** releases the held turns in order.
- **Stop team** and **Stop all** (emergency stop). Kills the agent processes. Cancels the team's pending tasks and open questions. Nothing restarts until you send a message or answer a question.
- **Closing the app or pressing Ctrl+C.** Kills the agent processes and sets the seats to idle. It does not cancel tasks or questions.

## Worktrees

- With worktrees on, each worker seat gets its own git worktree under `<project>/.rig-worktrees/`. The branch is `rig/<team>/<seat>`. The lead works in the project folder.
- An existing seat branch is reused. It is never reset.
- A worktree with uncommitted changes is kept when its seat or team is deleted. The delete response lists the kept worktrees.
- If a worker's worktree cannot be created, that worker's turn fails with "worktree unavailable". The turn does not run in your project folder.
- A project folder inside another git repository is refused, unless you explicitly allow it. The rig never runs git against a repository that only contains the project folder.
- Teams deleted before this version may have left `rig/*` branches and worktrees behind. Remove them with `git worktree prune` and `git branch -D`. Check that they hold nothing you need first.

## Failover and limits

- When an attempt fails, the turn is retried. An attempt fails on a process error, a timeout, an optional idle timeout (`failover.idle_timeout_ms`), or an authentication error reported by the CLI.
- The retry order is:
  1. The same CLI with a fresh session.
  2. The other enabled providers, in the configured order. Each provider uses its default model.
- An attempt that already executed bus actions is not retried on another provider.
- The next attempt starts only after the previous process tree is gone.
- The limit on concurrent agent processes is `limits.max_concurrent_processes`. The default is 16.

## Architecture

- `src/server/` contains:
  - `index.mjs`: HTTP and WebSocket server.
  - `orchestrator.mjs`: turn loop.
  - `runtime.mjs`: shared runtime state.
  - `cli-process.mjs` and `cli-runner.mjs`: CLI processes.
  - `bus-commands.mjs`: bus commands.
  - `team-store.mjs`: team store.
  - `db.mjs` and `migrations.mjs`: database and migrations.
  - `security.mjs`, `seat-tokens.mjs`, `ui-session.mjs` and `child-env.mjs`: security.
  - `workspace.mjs`: worktrees.
  - `instance-lock.mjs`: instance lock.
- `src/public/` is the dashboard. It contains `index.html`, `styles.css`, `css/*.css` and ES modules in `js/`. It has no framework and no bundler.
- `src/mcp/team-bus-mcp.mjs` is the MCP server that the agents use to reach the bus. `bin/rig-bus.mjs` is the same bus as a CLI.
- `src-tauri/` is the desktop shell.
- `test/` holds the tests. They run with `node --test`. The suite runs the real process executor against a fake CLI. No agent CLI is started by the tests.
