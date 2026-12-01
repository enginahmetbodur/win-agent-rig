import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b20-diagnostics-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'data', 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'b20-diagnostics-token-0123456789abcdef';
process.env.RIG_SKIP_CLI_PROBES = '1';
process.env.RIG_EVENT_LOG_DIR = path.join(tempDir, 'logs-default');
delete process.env.RIG_DESKTOP;
fs.mkdirSync(path.dirname(process.env.RIG_DB_PATH), { recursive: true });

const { logEvent, redactForLog, logTurnEvent } = await import('../src/server/logger.mjs');
const { buildDiagnostics, collectDiagnosticSources, safeActivitySummary } = await import('../src/server/diagnostics.mjs');
const { createAppServer } = await import('../src/server/index.mjs');
const { db, saveAppConfig, getAppConfig, getTeams, getProjects } = await import('../src/server/db.mjs');

const TOKEN = process.env.RIG_BUS_TOKEN;
const app = createAppServer({ port: 0, token: TOKEN, ensureSeed: false });
const port = await app.start();
const baseUrl = `http://127.0.0.1:${port}`;

test.after(async () => {
  await app.close();
  try {
    db.close();
  } catch {}
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function withLogDir(name, extraEnv = {}) {
  const dir = path.join(tempDir, name);
  const saved = {};
  for (const [k, v] of Object.entries({ RIG_EVENT_LOG_DIR: dir, ...extraEnv })) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  return {
    dir,
    file: path.join(dir, 'server-events.log'),
    restore() {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    },
  };
}

test('B20 log: one JSON line per event; errors also reach the console', () => {
  const l = withLogDir('log-basic');
  const calls = [];
  const original = console.error;
  console.error = (...args) => calls.push(args.join(' '));
  try {
    logEvent('info', 'test.one', { team_id: 't1' });
    logEvent('error', 'test.two', { status: 500 });
    logTurnEvent('turn.failed', {
      teamId: 't1',
      seatId: 's1',
      cli: 'claude',
      outcome: 'failed',
      error: new Error('boom'),
    });
  } finally {
    console.error = original;
  }
  const lines = fs
    .readFileSync(l.file, 'utf8')
    .trim()
    .split('\n')
    .map((x) => JSON.parse(x));
  l.restore();
  assert.equal(lines.length, 3);
  assert.deepEqual(
    lines.map((x) => x.event),
    ['test.one', 'test.two', 'turn.failed']
  );
  assert.equal(lines[0].level, 'info');
  assert.equal(lines[0].team_id, 't1');
  assert.ok(!Number.isNaN(Date.parse(lines[0].ts)));
  assert.equal(lines[2].level, 'error');
  assert.equal(lines[2].error, 'boom');
  assert.equal(lines[2].seat_id, 's1');
  assert.equal(calls.length, 2, 'only the two errors reach the console');
  assert.ok(calls.every((c) => !c.includes('\n')), 'one line each');
});

test('B20 log: secrets and long strings are redacted', () => {
  const hex = 'a'.repeat(40);
  const out = redactForLog({
    api_key: 'nvapi-abcdefghijklmnopqrstuvwxyz',
    Authorization: 'Bearer abcdefghijklmnop',
    nested: { session_cookie: 'x', password: 'p', fine: 'ok' },
    note: `launch ${hex} done`,
    long: 'x'.repeat(2000),
    api_key_set: true,
  });
  assert.equal(out.api_key, '<redacted>');
  assert.equal(out.Authorization, '<redacted>');
  assert.equal(out.nested.session_cookie, '<redacted>');
  assert.equal(out.nested.password, '<redacted>');
  assert.equal(out.nested.fine, 'ok');
  assert.ok(!out.note.includes(hex));
  assert.ok(out.note.includes('<redacted>'));
  assert.ok(out.long.length <= 503);
  assert.equal(out.api_key_set, true);

  const l = withLogDir('log-redact');
  logEvent('info', 'test.redact', { token: 'tok-123', text: hex });
  const line = fs.readFileSync(l.file, 'utf8');
  l.restore();
  assert.ok(!line.includes('tok-123'));
  assert.ok(!line.includes(hex));
});

test('B20 log: rotation keeps two old files', () => {
  const l = withLogDir('log-rotate', { RIG_EVENT_LOG_MAX_BYTES: '400' });
  try {
    for (let i = 0; i < 40; i += 1) logEvent('info', 'test.rotate', { i, pad: 'p'.repeat(60) });
  } finally {
    l.restore();
  }
  const names = fs.readdirSync(l.dir).sort();
  assert.deepEqual(names, ['server-events.1.log', 'server-events.2.log', 'server-events.log']);
  assert.ok(fs.statSync(l.file).size > 0);
});

test('B20 log: a non-writable folder does not throw', () => {
  const blocker = path.join(tempDir, 'blocker-file');
  fs.writeFileSync(blocker, 'x');
  const l = withLogDir('unused', { RIG_EVENT_LOG_DIR: path.join(blocker, 'sub') });
  try {
    assert.doesNotThrow(() => logEvent('info', 'test.unwritable', { a: 1 }));
    assert.doesNotThrow(() => logEvent('error', 'test.unwritable', {}));
  } finally {
    l.restore();
  }
});

const FORBIDDEN = {
  raw: 'RAWTEXT-9f3a',
  prompt: 'SYSTEMPROMPT-9f3a',
  question: 'QUESTIONTEXT-9f3a',
  answer: 'ANSWERTEXT-9f3a',
  message: 'MESSAGECONTENT-9f3a',
  apiKey: 'nvapi-9f3aSECRETKEYVALUE0123456789',
  description: 'TASKDESCRIPTION-9f3a',
};

test('B20 diagnostics: the built object has the listed sections and none of the forbidden fields (raw_text, system prompt text, question text, message content, API keys)', () => {
  const diag = buildDiagnostics({
    now: new Date('2026-12-01T10:00:00Z'),
    appVersion: '9.9.9',
    schemaVersion: 7,
    shell: 'desktop',
    clis: {
      claude: { installed: true, version: '2.0.0', path: 'C:\\Users\\someone\\claude.cmd', models: ['m'] },
    },
    config: { providers: { nvidia: { api_key: FORBIDDEN.apiKey, api_key_set: true } }, ui: { theme: 'dark' } },
    teams: [
      {
        id: 't1',
        name: 'Team',
        permission_mode: 'guarded',
        effective_permission_mode: 'guarded',
        seats: [
          {
            id: 's1',
            name: 'Lead',
            role: 'Lead',
            cli: 'claude',
            model: 'opus',
            is_lead: true,
            confinement: 'full',
            system_prompt: FORBIDDEN.prompt,
            content: FORBIDDEN.message,
          },
        ],
        tasks: [{ description: FORBIDDEN.description }],
      },
    ],
    projects: [{ id: 'p1', name: 'Proj', project_path: 'C:\\Users\\someone\\source\\repos\\proj', use_worktrees: 1 }],
    missions: [
      { id: 'm1', team_id: 't1', title: 'T'.repeat(200), status: 'ACTIVE', started_at: 'a', usage_json: '{"input_tokens":5}' },
    ],
    tasks: [
      {
        id: 'k1',
        team_id: 't1',
        status: 'PENDING',
        assigned_seat_id: 's1',
        title: 'x'.repeat(200),
        description: FORBIDDEN.description,
      },
    ],
    questions: [
      {
        id: 'q1',
        team_id: 't1',
        status: 'PENDING_MANAGER',
        from_seat_id: 's1',
        question_text: FORBIDDEN.question,
        user_answer: FORBIDDEN.answer,
        manager_answer: FORBIDDEN.answer,
      },
    ],
    activity: [{ created_at: 'a', seat_id: 's1', event_type: 'X', summary: 'y'.repeat(400), raw_text: FORBIDDEN.raw }],
    eventLogLines: ['{"e":1}'],
    desktopLogLines: ['start'],
  });
  for (const key of [
    'privacy',
    'app',
    'clis',
    'config',
    'teams',
    'projects',
    'missions',
    'tasks',
    'questions',
    'activity',
    'server_events_tail',
    'desktop_log_tail',
  ]) {
    assert.ok(key in diag, `missing section ${key}`);
  }
  assert.equal(diag.app.version, '9.9.9');
  assert.equal(diag.app.schema_version, 7);
  assert.equal(diag.app.shell, 'desktop');
  assert.equal(diag.teams[0].seats[0].system_prompt_length, FORBIDDEN.prompt.length);
  assert.equal(diag.teams[0].seats[0].is_lead, true);
  assert.equal(diag.projects[0].path_tail, 'repos/proj');
  assert.ok(diag.missions[0].title.length <= 83);
  assert.ok(diag.missions[0].usage);
  assert.ok(diag.tasks[0].title.length <= 83);
  assert.ok(diag.activity[0].summary.length <= 203);
  assert.equal(diag.clis.claude.version, '2.0.0');
  assert.equal(diag.config.providers.nvidia.api_key, '<redacted>');
  assert.equal(diag.config.providers.nvidia.api_key_set, true);
  const text = JSON.stringify(diag);
  for (const value of Object.values(FORBIDDEN)) assert.ok(!text.includes(value), `leaked ${value}`);
  assert.ok(!text.includes('someone'), 'no user name path');
  assert.match(diag.privacy, /Not included/);
});

async function post(urlPath, headers = { 'X-Rig-Token': TOKEN }) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: '{}',
  });
  let body = null;
  try {
    body = await res.json();
  } catch {}
  return { status: res.status, body };
}

test('B20 diagnostics: missions carry usage and the file has a per-CLI usage summary', async () => {
  const now = new Date();
  const iso = now.toISOString();
  db.prepare(`INSERT INTO teams (id, name, project_path, created_at) VALUES ('t-b20u', 'B20U', ?, ?)`).run(tempDir, iso);
  db.prepare(
    `INSERT INTO missions (id, team_id, project_id, title, status, started_at, created_at, limit_hit, limit_extensions)
     VALUES ('mis-b20u', 't-b20u', '', 'Usage', 'ACTIVE', ?, ?, 'turns', 2)`
  ).run(new Date(now.getTime() - 5 * 60000 - 1000).toISOString(), iso);
  const ins = db.prepare(
    `INSERT INTO turn_usage (team_id, project_id, mission_id, seat_id, cli, model, started_at, ended_at, duration_ms,
       input_tokens, output_tokens, cached_tokens, cost_usd, attempts, outcome)
     VALUES ('t-b20u', '', 'mis-b20u', 's', ?, 'm', ?, ?, 1, ?, ?, ?, ?, 1, ?)`
  );
  const old = new Date(now.getTime() - 8 * 86400000).toISOString();
  ins.run('claude', iso, iso, 100, 10, 5, 0.5, 'ok');
  ins.run('claude', iso, iso, 50, 5, 0, null, 'failed');
  ins.run('codex', iso, iso, 7, 3, 1, null, 'refused');
  ins.run('claude', old, old, 9999, 9999, 9999, 9, 'ok'); // older than 7 days: not in the summary

  const sources = await collectDiagnosticSources({
    db,
    getAppConfig,
    getTeams,
    getProjects,
    getClis: async () => ({}),
  });
  const diag = buildDiagnostics(sources);
  const m = diag.missions.find((x) => x.id === 'mis-b20u');
  assert.deepEqual(m.usage, { turns: 4, input_tokens: 10156, output_tokens: 10017, cached_tokens: 10005, cost_usd: 9.5, cost_known: false });
  assert.equal(m.minutes, 5);
  assert.equal(m.limit_hit, 'turns');
  assert.equal(m.limit_extensions, 2);
  assert.deepEqual(diag.usage_summary.claude, { turns: 2, input_tokens: 150, output_tokens: 15, cached_tokens: 5, cost_usd: 0.5, failed: 1, refused: 0 });
  assert.deepEqual(diag.usage_summary.codex, { turns: 1, input_tokens: 7, output_tokens: 3, cached_tokens: 1, cost_usd: 0, failed: 0, refused: 1 });
});

test('B20 diagnostics: activity rows carry no reply text, no command lines and no quoted question text', () => {
  const reply = '✅ MasterChief canary=DENIED; file=created; node=v26.13.0';
  const rows = [
    ['RESPONSE', reply, `<reply, ${reply.length} chars>`],
    ['TOOL_CALL', '🛠️ Tool: Bash (rm -rf secret)', 'Tool: Bash'],
    ['TOOL_CALL', '🛠️ pwsh -Command "cat .env"', `<command, ${'🛠️ pwsh -Command "cat .env"'.length} chars>`],
    ['BUS_ACTION', 'ask-user: "Which password should I use?"', 'ask-user'],
    ['BUS_ACTION', 'Question to user "Is the key abc?"', 'Question to user'],
    ['BUS_ACTION', '"only a quote"', '<bus action>'],
    ['STATUS', 'x'.repeat(200), 'x'.repeat(160)],
    ['STATUS', 'Working on task', 'Working on task'],
    ['STDOUT', 'some raw output', '<output, 15 chars>'],
    ['STDERR', 'y'.repeat(300), 'y'.repeat(200)],
    ['ERROR', 'Bearer abcdefgh12345678', '<redacted>'],
    ['SOMETHING_NEW', 'z'.repeat(250), 'z'.repeat(200)],
  ];
  for (const [type, text, expected] of rows) {
    assert.equal(safeActivitySummary(type, text), expected, `${type}: ${text.slice(0, 30)}`);
  }
  const diag = buildDiagnostics({
    activity: rows.map(([type, text], i) => ({ created_at: 'now', seat_id: 's', event_type: type, summary: text, id: i })),
  });
  assert.deepEqual(diag.activity.map((a) => a.summary), rows.map((r) => r[2]));
  const json = JSON.stringify(diag);
  for (const leak of ['canary=DENIED', 'rm -rf', 'cat .env', 'Which password', 'Is the key', 'some raw output']) {
    assert.ok(!json.includes(leak), leak);
  }
  assert.match(diag.privacy, /tool arguments and command lines/);
});

test('B20 diagnostics: the route writes a file, answers its path, and keeps the newest ten', async () => {
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO teams (id, name, project_path, created_at) VALUES (?, ?, ?, ?)`).run(
    't-b20',
    'B20',
    tempDir,
    now
  );
  db.prepare(
    `INSERT INTO seats (id, team_id, name, role, cli, model, is_lead, worktree_path, system_prompt, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
  ).run('s-b20', 't-b20', 'Lead', 'Lead', 'claude', 'opus', tempDir, FORBIDDEN.prompt, now);
  db.prepare(
    `INSERT INTO questions (id, team_id, from_seat_id, to_seat_id, question_text, user_answer, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run('q-b20', 't-b20', 's-b20', 's-b20', FORBIDDEN.question, FORBIDDEN.answer, now);
  db.prepare(
    `INSERT INTO messages (id, team_id, sender_type, recipient_type, message_type, content, created_at)
     VALUES (?, ?, 'user', 'seat', 'chat', ?, ?)`
  ).run('m-b20', 't-b20', FORBIDDEN.message, now);
  db.prepare(
    `INSERT INTO activity_logs (team_id, seat_id, event_type, summary, raw_text, created_at)
     VALUES (?, ?, 'TEST', 'did a thing', ?, ?)`
  ).run('t-b20', 's-b20', FORBIDDEN.raw, now);
  saveAppConfig({ providers: { nvidia: { api_key: FORBIDDEN.apiKey } } });
  logEvent('info', 'test.before_export', { n: 1 });

  const diagDir = path.join(path.dirname(process.env.RIG_DB_PATH), 'diagnostics');
  fs.mkdirSync(diagDir, { recursive: true });
  fs.writeFileSync(path.join(diagDir, 'diag-20200101-000000.json'), '{}');

  const first = await post('/api/diagnostics/export');
  assert.equal(first.status, 200);
  assert.equal(first.body.ok, true);
  assert.ok(first.body.path.startsWith(diagDir));
  assert.match(path.basename(first.body.path), /^diag-\d{8}-\d{6}(-\d+)?\.json$/);
  const text = fs.readFileSync(first.body.path, 'utf8');
  assert.equal(first.body.bytes, Buffer.byteLength(text, 'utf8'));
  const diag = JSON.parse(text);
  assert.ok(diag.teams.some((t) => t.id === 't-b20'));
  assert.ok(diag.activity.some((a) => a.summary === 'did a thing'));
  assert.ok(diag.server_events_tail.some((l) => l.includes('test.before_export')));
  assert.ok(diag.app.schema_version >= 1);
  for (const [name, value] of Object.entries(FORBIDDEN)) {
    if (name === 'description') continue;
    assert.ok(!text.includes(value), `leaked ${value}`);
  }

  for (let i = 0; i < 12; i += 1) {
    const r = await post('/api/diagnostics/export');
    assert.equal(r.status, 200);
  }
  const files = fs.readdirSync(diagDir).filter((n) => n.startsWith('diag-'));
  assert.equal(files.length, 10);
  assert.ok(!files.includes('diag-20200101-000000.json'));
});

test('B20 diagnostics: the route needs dashboard authentication', async () => {
  const none = await post('/api/diagnostics/export', {});
  assert.equal(none.status, 401);
  const wrong = await post('/api/diagnostics/export', { 'X-Rig-Token': 'wrong-token-value' });
  assert.equal(wrong.status, 401);
});
