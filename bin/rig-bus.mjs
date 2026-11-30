#!/usr/bin/env node
/**
 * rig-bus CLI helper for fixed-seat CLI agents (agy, claude, codex) on Windows.
 * Allows any agent to invoke hierarchical team orchestration actions reliably from terminal/shell.
 */

// No default port: the server sets RIG_SERVER_URL to the port it actually listens on.
const SERVER_URL = (process.env.RIG_SERVER_URL || '').trim();
const SEAT_ID = process.env.RIG_SEAT_ID || '';
const TEAM_ID = process.env.RIG_TEAM_ID || '';
const PROJECT_ID = process.env.RIG_PROJECT_ID || '';
const TASK_ID = process.env.RIG_TASK_ID || '';
const BUS_TOKEN = process.env.RIG_BUS_TOKEN || '';

async function main() {
  const [, , command, ...rest] = process.argv;

  if (!command || command === '--help' || command === '-h') {
    console.log(`Usage: node rig-bus.mjs <command> [json-payload]
Commands:
  assign-task      '{"to_seat_id":"...","title":"...","description":"...","acceptance_criteria":"..."}'
  ask-manager      '{"task_id":"...","question":"...","context":"...","options":["A","B"]}'
  answer-agent     '{"question_id":"...","answer":"..."}'
  escalate-user    '{"question_id":"...","question":"...","context":"...","options":["..."]}'
  submit-report    '{"task_id":"...","summary":"...","status":"COMPLETED"}'
  status           Get current team, tasks, and open questions status
`);
    process.exit(0);
  }

  if (!SERVER_URL) {
    console.error('[RIG-BUS ERROR] RIG_SERVER_URL is not set');
    process.exit(2);
  }

  let payload = {};
  if (rest.length > 0) {
    const raw = rest.join(' ').trim();
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = { text: raw };
    }
  }

  const headers = { 'Content-Type': 'application/json' };
  if (BUS_TOKEN) {
    headers['X-Rig-Token'] = BUS_TOKEN;
  }

  // Identity always comes from the environment; the payload cannot override it.
  const bodyObj = {
    ...payload,
    command,
    team_id: TEAM_ID,
    project_id: PROJECT_ID,
    from_seat_id: SEAT_ID,
  };
  if (!bodyObj.task_id && TASK_ID) {
    bodyObj.task_id = TASK_ID;
  }

  const res = await fetch(`${SERVER_URL}/api/bus`, {
    method: 'POST',
    headers,
    body: JSON.stringify(bodyObj),
  });

  const rawText = await res.text();
  let data;
  try {
    data = rawText ? JSON.parse(rawText) : {};
  } catch {
    data = { error: rawText || `HTTP ${res.status}` };
  }

  if (!res.ok) {
    console.error(`[RIG-BUS ERROR]`, JSON.stringify(data, null, 2));
    process.exit(1);
  }
  console.log(JSON.stringify(data, null, 2));
}

main().catch((err) => {
  console.error(`[RIG-BUS FATAL]`, err.message);
  process.exit(1);
});
