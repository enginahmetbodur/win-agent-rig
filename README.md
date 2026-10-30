# Win-Agent-Rig (Native Windows Multi-CLI Agent Orchestrator)

A native Windows multi-agent orchestration system and interactive **Visual Node-Graph Web Dashboard** (`http://localhost:4321`) that coordinates persistent squads of **Antigravity (`agy`)**, **Claude Code (`claude`)**, **OpenAI Codex (`codex`)**, **Ollama (`ollama`)**, and **NVIDIA NIM (`nvidia`)** agents under a selectable **Team Manager (Lead Agent)**.

## Key Features

- **Trio Local CLI + Provider Orchestration (`agy` + `claude` + `codex` + `ollama` + `nvidia`):**
  - Run local CLI agents (`agy`, `claude`, `codex`) with real model selection (`gemini-4-argon-high`, `claude-opus-5-5`, `o4-mini`, etc.) alongside optional local Ollama and NVIDIA NIM endpoints.
  - Built-in **Session Recovery**, **Automatic Provider Failover**, and **Automatic Task Re-routing** across active worker nodes.
- **Independent Projects & Independent Persistent Teams:**
  - Projects and Teams are decoupled and stored independently.
  - Deleting a project never deletes your configured teams, and any team can be assigned or switched onto any isolated project directory.
- **Interactive Infinite Pan / Zoom / Drag Visual Node-Graph:**
  - Visualize `👤 You (Product Owner)` ↔ `👑 Team Manager (Lead Agent)` ↔ `🛠️ Specialist Worker Nodes` with animated SVG Bezier relationship curves (downward task flow, upward question escalation, completed report flow, and purple QA cross-review arcs).
  - Live 4-stage progress bar (`Task`, `Thought`, `Tool`, `Report`) on every agent node card.
  - Multi-Project Graph Matrix view to monitor and command all isolated projects side by side.
- **Hierarchical Task, Question & Escalation Bus (`rig-bus` + MCP + `<rig-action>`):**
  - You communicate with the **Team Manager (Lead Agent)**.
  - The Lead Agent decomposes goals and delegates tasks (`assign-task`) across the **AGY**, **Claude**, and **Codex** specialist nodes.
  - Workers ask the Lead Agent when blocked (`ask-manager`); the Lead Agent resolves technical questions (`answer-agent`) or escalates product decisions to you (`escalate-user`).
  - Workers submit completion reports (`submit-report`) with git diff summaries.
- **Git Worktree Isolation:**
  - Parallel worker nodes operate in isolated worktrees (`.rig-worktrees/<team_id>/<seat_id>`) and dedicated seat constitutions (`.rig-seats/<team_id>/<seat_id>`).

## Quick Start

```powershell
npm install
npm start
```

Or double-click `start-dashboard.bat` and open **`http://localhost:4321`** in your browser.
