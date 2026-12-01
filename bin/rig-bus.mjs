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
  ask-manager      '{"task_id":"...","question":"...","context":"...","options":["A","B"],"forward_question_id":"(optional)"}'
  ask-user         '{"task_id":"...","question":"...","context":"...","options":["Yes","No"]}'
  answer-agent     '{"question_id":"...","answer":"..."}'
  escalate-user    '{"question_id":"...","question":"...","context":"...","options":["..."]}'
  submit-report    '{"task_id":"...","summary":"...","status":"COMPLETED"}'
  status           Get current team, tasks, and open questions status
`);
    process.exit(0);
  }

  let payload = {};
  let payloadValid = true;
  if (rest.length > 0) {
    const raw = rest.join(' ').trim();
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = { text: raw };
      payloadValid = false;
    }
  }

  // The agent's shell may run with a filtered environment (RIG_* missing) or a rejected token.
  // Give it a ready-to-use <rig-action> block, which the orchestrator executes after the turn.
  const printFallback = () => {
    const usable = payloadValid && payload && typeof payload === 'object' && !Array.isArray(payload);
    const block = JSON.stringify(usable ? { command, ...payload } : { command });
    console.error(
      `[RIG-BUS] Use this block in your final message instead (it is executed when your turn ends):\n<rig-action>\n${block}\n</rig-action>` +
        (usable && rest.length > 0 ? '' : '\n(The payload was missing or not valid JSON: fill in the fields of the block yourself.)')
    );
  };

  if (!SERVER_URL) {
    console.error('[RIG-BUS ERROR] RIG_SERVER_URL is not set');
    printFallback();
    process.exit(2);
  }
  if (!BUS_TOKEN) {
    console.error('[RIG-BUS ERROR] RIG_BUS_TOKEN is not set');
    printFallback();
    process.exit(2);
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

  let res;
  try {
    res = await fetch(`${SERVER_URL}/api/bus`, {
      method: 'POST',
      headers,
      body: JSON.stringify(bodyObj),
    });
  } catch (err) {
    console.error(`[RIG-BUS ERROR] request failed: ${err?.cause?.code || err?.message || err}`);
    printFallback();
    process.exit(1);
  }

  const rawText = await res.text();
  let data;
  try {
    data = rawText ? JSON.parse(rawText) : {};
  } catch {
    data = { error: rawText || `HTTP ${res.status}` };
  }

  if (!res.ok) {
    console.error(`[RIG-BUS ERROR]`, JSON.stringify(data, null, 2));
    if (res.status === 401 || res.status === 403) printFallback();
    process.exit(1);
  }
  console.log(JSON.stringify(data, null, 2));
}

main().catch((err) => {
  console.error(`[RIG-BUS FATAL]`, err.message);
  process.exit(1);
});
