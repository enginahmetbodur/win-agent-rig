# Real-agent release test

`test-e2e/real-agents.mjs` is an end-to-end test that runs teams of the REAL agent CLIs (`claude`, `codex`, `agy`) through this app's own server. It is not part of `npm test`. Run it before every release.

## What it costs

- It uses the CLIs as they are logged in on this machine, so it spends real usage on your accounts.
- A full run is about 50 real agent turns and takes roughly 15 to 20 minutes (measured: 50 turns in 15 minutes). The seats use small models (`claude-sonnet-5-5` for leads, `claude-haiku-5-5` for Claude workers, `gpt-5.6-luna` for Codex, the default model for `agy`). Scenarios run one after another.
- A scenario whose CLI is not installed is reported as SKIPPED, not failed.

## How to run

    npm run e2e:real
    node test-e2e/real-agents.mjs --only S01,S05
    node test-e2e/real-agents.mjs --skip S04 --timeout-min 8
    node test-e2e/real-agents.mjs --keep

- `--only` / `--skip`: comma-separated scenario ids.
- `--timeout-min`: per-scenario timeout (default 6).
- `--keep`: keep the temp folders and the database, and print their paths.

Exit code 1 if any scenario failed. The output is one line per event, then a table with scenario, result, seconds and agent turns. Press Ctrl+C at any time: the server and its process tree are stopped.

## Where the data goes

The script starts its own server (`node src/server/index.mjs`) on a free port with a random bus token and a new database in a fresh folder under your temp directory (`rig-e2e-*`). It never uses port 4321, the repository's `data/` folder or `%LOCALAPPDATA%\Win-Agent-Rig`. Every project folder the agents work in is a fresh temp folder. A JSON result file (`results.json`, with state evidence for failed scenarios) is written next to the database, and its path is printed. Without `--keep`, everything else is deleted at the end.

## Scenarios

The test asserts on states, message types and senders, turn counts, files on disk and exact tokens the prompt told an agent to write. It never asserts on an agent's prose.

- S01: the lead answers alone. One turn, a lead-to-user chat message with READY, mission DONE, no task.
- S02: a claude worker creates `s02.txt`. File content, task COMPLETED, mission DONE.
- S03: the same with a codex worker.
- S04: the same with an agy worker.
- S05: a codex worker asks the user directly (`ask-user`). The question is direct and asked by the worker, goes ESCALATED_TO_USER then ANSWERED, the first message after the answer is the ANSWER to the worker, and the worker (not the lead) resumes first.
- S06: a sub-agent asks the user. The question comes from an ephemeral seat, and a follow-up chat during the work joins the same mission. There is exactly one mission and it ends DONE.
- S07: a worker asks its manager and the lead answers alone. No question reaches the user and there is no ESCALATION message.
- S08: the lead passes the worker's question on to the user. The answer goes straight to the worker with no lead turn in between.
- S09: pause. The worker's report is recorded while paused, the mission stays ACTIVE, and after resume it ends DONE.
- S10: stop. No seat is running within 20 s, the task is CANCELLED and the mission is STOPPED. A new goal starts a new mission that ends DONE.
- S11: guarded mode. A claude worker cannot read a canary file in the database folder, and still creates its own file.
- S12: `workspace` mode with an agy worker. The seat's confinement is `unsupported` and the turn is refused with no process ("cannot run shell commands").
- S13: the server restarts while a question is open. The mission and the question survive, and the answer after the restart finishes the work.
- S14: worktrees. Two claude workers commit to their own branches `rig/<team>/<seat>` (one commit each). The project folder's own working tree stays clean.
