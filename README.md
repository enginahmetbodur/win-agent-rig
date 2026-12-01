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

Win-Agent-Rig is a desktop app. The desktop window uses Tauri v2 and starts the Node server itself.

### Install

Install the dependencies:

```powershell
npm install
```

### Start the desktop app

Run it in development mode:

```powershell
npm run desktop:dev
```

Build it in release mode:

```powershell
npm run desktop:build
```

The desktop window is frameless. It has its own minimise, maximise and close buttons. Drag the title bar to move the window. Double-click the title bar to maximise or restore it. The left menu has a button that expands it to show the labels.

### Server without the window

For development you can start only the server:

```powershell
npm start
```

The server listens on http://127.0.0.1:4321 by default. Set the `PORT` environment variable to use another port. If port 4321 is busy and `PORT` is not set, the server picks a free port and prints it.

The server prints a launch link in this form:

```
http://127.0.0.1:<port>/?k=…
```

The dashboard opens only through the launch link. The bare address shows a "locked" page, because the dashboard session must not be obtainable by other local processes, including the agents. The desktop app opens the launch link itself.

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

The same tests run on GitHub for every pull request (`.github/workflows/test.yml`).

Run the release test with real agent CLIs:

```powershell
npm run e2e:real
```

It starts its own server on a temporary database and runs real agents in temporary folders. It uses your CLI accounts. See `test-e2e/README.md`.

### Exit codes

The server exits with these codes:

| Code | Meaning |
|------|---------|
| 2 | The requested port is in use. |
| 3 | Another instance is using the database. |

### One instance per database

A lock file next to the database prevents two instances from sharing it. The lock file has a heartbeat.

### Data and logs

- Database: `%LOCALAPPDATA%\Win-Agent-Rig\data\orchestrator.sqlite`. Set `RIG_DB_PATH` to use another path. A database found in the old place (`data/orchestrator.sqlite` in the app folder) is copied to the new place at the first start; the old file is left as it is.
- Backups: before a schema upgrade the server writes a copy of the database to the `backups` folder next to the database and keeps the newest five. If the copy cannot be written, the server does not start.
- Desktop server log: `%LOCALAPPDATA%\Win-Agent-Rig\logs\server.log`
- Event log: `server-events.log` in the `logs` folder next to the database. The server writes errors, failed turns, stops, pauses and upgrades to it. It keeps two older files.
- If you start an older version of the app after the database was moved, the older version uses the old file again. The two databases then differ.

### Install on another computer

Build the installer with `npm run desktop:build` and copy the setup file to the other computer. The installation is for one Windows user and needs no administrator rights. Node.js 22.5 or newer must be on PATH on that computer. See `docs/INSTALL.md` for the requirements, the SmartScreen warning, updating, uninstalling and start-up errors.

## The screens

- **Workspace.** The mission card shows the current mission: its title, its status (Working, Waiting for you, Done, Ended with open tasks or Stopped), the start time, the elapsed time, the latest reply from the team and up to four steps. It has the Pause and Stop team buttons. Below it, agent lanes show a timeline (plan, dispatch, task, report, question, review and sub-agent bars) or a graph view. The prompt composer is in the workspace. On the right are the "Needs you" inbox and the Activity feed. Click a lane or a graph node to open the inspector drawer. The drawer has these tabs: Chat, Thoughts & Tools, Raw CLI and Worktree.
- **Teams Studio.** Create, clone, edit and delete teams and their agents. For each agent you set the name, role, provider, model, system prompt, lead, the "Can spawn sub-agents" flag and the team permission mode.
- **Project Matrix.** All projects with their teams side by side. It also has an inbox across projects.
- **Tasks and logs.**
- **Settings.** Providers, appearance and security. The light theme is the default. The dark theme is also available.

The UI is available in English and Turkish.

## Security model

### Permission modes

Set the app default in Settings → Security → Permission mode. Each team can override the default in Teams Studio. A new installation starts in `guarded`.

| Mode | Claude (`claude`) | Codex (`codex`) | Antigravity (`agy`) |
|------|-------------------|-----------------|---------------------|
| `guarded` (default) | Confined. File tools work only inside the project folder and the extra folders that you list. This app's own data folders are denied. Shell commands are allowed. | Not confined. Runs as in `bypass`. | Not confined. Runs as in `bypass`. |
| `bypass` | Full rights of your user account. | Full rights. | Full rights. |
| `workspace` (experimental) | Same as `guarded`. | Codex's own sandbox. Shell commands have no network. | Cannot run. The app refuses the turn. |
| `readonly` (experimental) | Reads and searches only. | Read-only sandbox. Shell commands run. | Cannot run. The app refuses the turn. |

Measured on Windows on 2026-12-01 with claude 2.1.332, codex-cli 0.172.0 and agy 1.5.21, in 20 real agent turns:

- Claude, `guarded` and `workspace`: the agent edited files, made a git commit and ran a build-like command inside the project. Its file tools could not read or write outside the project folder. A deny rule for a folder also stopped `cat` and `Get-Content` on files in that folder. It did not stop a script that the agent ran in the shell from reading or writing there. The mode prevents accidents. It is not a sandbox.
- Claude, `readonly`: no writes and no shell commands. The Read tool opened a file outside the project.
- Codex, `workspace`: the agent edited files and ran shell commands, but its patch tool also wrote a file outside the project, and the shell read a file outside the project. The app does not pass the option that gives shell commands network access, because it breaks the shell on machines where the Codex sandbox must change the firewall.
- Codex, `readonly`: writes were blocked. Shell commands ran and read a file outside the project.
- Antigravity, `workspace` and `readonly`: the first shell command is denied and the turn ends with an empty answer. The app does not start an Antigravity turn in these modes.
- Not measured: whether Claude's deny rules also hold in `bypass` mode.

Notes on the modes:

- In `guarded` mode the UI shows a "Partly guarded" badge when a team has agents that cannot be confined, and a "Bypass mode" badge in `bypass` mode.
- Folders that confined Claude agents may also use are listed in Settings → Security → Extra folders for confined agents.
- Failover and sub-agents use the team's mode. Failover never picks a provider that cannot run in that mode.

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
- When the server runs without the desktop window (`npm start`), it cannot guarantee that a grand-child process is terminated when its parent has already exited. The desktop app runs the backend inside a Windows Job Object, which closes this gap.

## Stopping, pausing, shutting down

- **Pause** (mission card). Holds new turns. Work that an agent finishes during the pause is recorded, and the turns that it would start are held. **Resume** releases the held turns in the order they were queued.
- **Stop team** and **Stop all** (emergency stop). Kills the agent processes. Cancels the team's pending tasks and open questions. Nothing restarts until you send a message or answer a question. A stop from a project stops that project only; Stop all stops every project.
- **Closing the app or pressing Ctrl+C.** Kills the agent processes and sets the seats to idle. It does not cancel tasks or questions.

## Missions and questions

### Missions

- A mission starts when you send a message while the team is idle. The message is the goal of the mission.
- While the mission is active, your further messages, your answers, and the team's tasks and questions belong to it.
- A mission ends when the team is idle again: no agent is running, no turn is waiting, and no question is open. It ends as Done when all its tasks are closed, and as "Ended with open tasks" otherwise. Stop team ends it as Stopped.
- The next message you send after that starts a new mission.

### Questions

- An agent that needs your approval, or a decision only you can make, asks you directly (`ask-user`). The question appears under "Needs you" with the name of the agent that asked. Your answer goes to that agent word for word. The agents above it get a one-line note at the start of their next turn.
- An agent that is missing information asks its supervisor (`ask-manager`). The lead can answer the question, or pass it on to you (`escalate-user`). When you answer a question that was passed on, your answer goes straight to the agent that asked.
- A question can be answered once. Stopping, removing or closing an agent cancels the questions it asked.
- While an agent waits for your answer, a chat message that you send to that agent counts as the answer.
- Agents send these requests as `<rig-action>` blocks at the end of their turn. The `rig-bus` command-line helper is offered to Claude and Antigravity agents only: Codex runs its shell commands with a filtered environment, so the helper cannot reach the server there.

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

### Usage and mission limits

- Each agent turn writes one usage record: tokens in and out, cached tokens, cost, duration, the CLI and model, and the outcome. Failover attempts of one turn are added into one record.
- Claude reports a cost. Codex and Antigravity report tokens only. A mission total shows the cost with "≥" when the cost of a turn is not known.
- The mission card shows the turns, the tokens and the known cost of the mission.
- Three limits stop a team that does not finish: turns per mission (default 80), minutes per mission (default 180) and cost per mission in USD (default off). Set them in Settings → Failover & Routing. A value of 0 turns a limit off.
- When a mission reaches a limit, the team is paused and you get a notice. Resume continues the mission with a larger allowance: the limit multiplied by one plus the number of times you resumed. Stop ends the mission.

## Reporting a problem

- The event log and the desktop log record what went wrong. See "Data and logs".
- To get one file that you can send, open Settings → Security → Diagnostics and select "Export diagnostics". The file is written to the `diagnostics` folder next to the database. The newest ten files are kept.
- The file contains the app and Node.js versions, the installed CLI versions, your settings without keys, the structure of your teams and projects, the states of the latest missions, tasks and questions, usage totals, and the end of the two logs.
- The file does not contain prompts, chat messages, question or answer text, agent output, API keys, tokens or environment values. Project folders are shown with their last two folder names only.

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
  - `missions.mjs`: mission records.
  - `permission-modes.mjs`: permission modes and what each CLI can be confined to.
  - `db-location.mjs` and `db-backup.mjs`: database folder, one-time move, backup before an upgrade.
  - `logger.mjs` and `diagnostics.mjs`: event log and diagnostics export.
  - `instance-lock.mjs`: instance lock.
- `src/public/` is the dashboard. It contains `index.html`, `styles.css`, `css/*.css` and ES modules in `js/`. It has no framework and no bundler.
- `src/mcp/team-bus-mcp.mjs` is the MCP server that the agents use to reach the bus. `bin/rig-bus.mjs` is the same bus as a CLI.
- `src-tauri/` is the desktop shell.
- `test/` holds the tests. They run with `node --test`. The suite runs the real process executor against a fake CLI. No agent CLI is started by the tests.
- `test-e2e/` holds the release test that runs real agent CLIs (`npm run e2e:real`).
