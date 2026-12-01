#!/usr/bin/env node
// Release test with REAL agent CLIs (claude, codex, agy). It starts its own server on a fresh
// database in a temp folder, drives it through the HTTP API and asserts on states, message types,
// turn counts and files on disk. It never asserts on the wording of an agent's prose.
//
//   node test-e2e/real-agents.mjs [--only S01,S05] [--skip S04] [--keep] [--timeout-min 6]
//
// Needs Node >= 22.5. Costs real agent turns on the logged-in accounts: see test-e2e/README.md.
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_ENTRY = path.join(REPO, 'src', 'server', 'index.mjs');

// ---- arguments ---------------------------------------------------------------
const argv = process.argv.slice(2);
const argVal = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const list = (v) => String(v || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
const ONLY = list(argVal('--only'));
const SKIP = list(argVal('--skip'));
const KEEP = argv.includes('--keep');
const TIMEOUT_MS = Math.round((Number(argVal('--timeout-min')) || 6) * 60 * 1000);

// ---- logging -----------------------------------------------------------------
const T0 = Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clip = (s, n = 100) => { const x = String(s ?? '').replace(/\s+/g, ' ').trim(); return x.length > n ? `${x.slice(0, n)}...` : x; };
let currentId = '--';
const log = (...a) => console.log(`[+${String(Math.round((Date.now() - T0) / 1000)).padStart(4)}s] [${currentId}]`, ...a);

// ---- server child ------------------------------------------------------------
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-e2e-'));
const DB_DIR = path.join(ROOT, 'db');
fs.mkdirSync(DB_DIR, { recursive: true });
const DB_PATH = path.join(DB_DIR, 'orchestrator.sqlite');
const TOKEN = crypto.randomBytes(24).toString('hex');
const SHUTDOWN_SECRET = crypto.randomBytes(16).toString('hex');
const SERVER_LOG = path.join(ROOT, 'server.log');
let PORT = 0;
let serverProc = null;

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
function killTreeSync(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(pid, 'SIGKILL');
  } catch { /* already gone */ }
}
async function startServer() {
  if (!PORT) PORT = await freePort();
  if (PORT === 4321) throw new Error('refusing port 4321');
  const env = { ...process.env, RIG_DB_PATH: DB_PATH, RIG_BUS_TOKEN: TOKEN, RIG_SHUTDOWN_SECRET: SHUTDOWN_SECRET, PORT: String(PORT) };
  for (const k of ['RIG_SKIP_CLI_PROBES', 'RIG_DESKTOP', 'NODE_TEST_CONTEXT', 'NODE_ENV', 'RIG_PARENT_PID']) delete env[k];
  const out = fs.openSync(SERVER_LOG, 'a');
  const child = spawn(process.execPath, [SERVER_ENTRY], { cwd: REPO, env, stdio: ['ignore', out, out], windowsHide: true });
  serverProc = child;
  child.exited = new Promise((r) => child.once('exit', r));
  const deadline = Date.now() + 40000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited early (code ${child.exitCode}); see ${SERVER_LOG}`);
    try { const r = await fetch(`http://127.0.0.1:${PORT}/api/health`); if (r.ok) { log(`server up on port ${PORT}`); return; } } catch { /* not yet */ }
    await sleep(300);
  }
  throw new Error('server did not become healthy in 40 s');
}
async function stopServer() {
  const child = serverProc;
  if (!child) return;
  serverProc = null;
  if (child.exitCode === null) {
    try {
      await fetch(`http://127.0.0.1:${PORT}/api/internal/shutdown`, { method: 'POST', headers: { 'x-rig-shutdown-secret': SHUTDOWN_SECRET } });
    } catch { /* ignore */ }
    await Promise.race([child.exited, sleep(10000)]);
  }
  killTreeSync(child.pid); // also reaps any grand-child left behind
  await Promise.race([child.exited, sleep(3000)]);
}
let cleaned = false;
function cleanupSync() {
  if (cleaned) return;
  cleaned = true;
  if (serverProc) killTreeSync(serverProc.pid);
}
process.on('exit', cleanupSync);
for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
  process.on(sig, () => { console.log(`\n${sig}: stopping server`); cleanupSync(); process.exit(130); });
}

// ---- HTTP API ----------------------------------------------------------------
async function api(method, p, body, { allow = [] } = {}) {
  const res = await fetch(`http://127.0.0.1:${PORT}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Rig-Token': TOKEN },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok && !allow.includes(res.status)) throw new Error(`${method} ${p} -> ${res.status} ${JSON.stringify(data).slice(0, 300)}`);
  return data;
}

// ---- CLI detection -----------------------------------------------------------
const CLI_OK = {};
function detectClis() {
  for (const cli of ['claude', 'codex', 'agy']) {
    const r = spawnSync(`${cli} --version`, { shell: true, encoding: 'utf8', timeout: 30000, windowsHide: true });
    CLI_OK[cli] = r.status === 0 && /\d/.test(String(r.stdout || ''));
    log(`cli ${cli}: ${CLI_OK[cli] ? `installed (${clip(r.stdout, 40)})` : 'NOT installed'}`);
  }
}

// ---- scenario context ----------------------------------------------------------
const MODELS = { claudeLead: 'claude-sonnet-5-5', claudeWorker: 'claude-haiku-5-5', codex: 'gpt-5.6-luna', agy: '' };
const workerModel = (cli) => (cli === 'claude' ? MODELS.claudeWorker : cli === 'codex' ? MODELS.codex : MODELS.agy);
const CLOSED_Q = new Set(['ANSWERED', 'CANCELLED']);
let TOTAL_TURNS = 0;

class Scenario {
  constructor(id, title) {
    this.id = id; this.title = title; this.fails = []; this.turns = 0; this.notes = [];
    this.folder = fs.mkdtempSync(path.join(ROOT, `${id.toLowerCase()}-`));
    this.team = null; this.project = null; this.missionId = ''; this.qStatuses = new Map();
    this.answeredAt = 0; this.answeredQ = ''; this.startedAt = 0;
    this.seenMsgs = new Set(); this.seenTasks = new Map(); this.seenQ = new Map(); this.seenMission = '';
    this.timedOut = false;
  }
  ok(cond, msg) { if (!cond) { this.fails.push(msg); log(`ASSERT FAILED: ${msg}`); } return Boolean(cond); }
  get seats() { return this.team?.seats || []; }
  seat(name) { return this.seats.find((s) => s.name === name); }
  name(st, id) { return (st?.team?.seats || this.seats).find((s) => s.id === id)?.name || id || '?'; }

  git(...args) { return execFileSync('git', args, { cwd: this.folder, encoding: 'utf8', windowsHide: true }).trim(); }
  initRepo() {
    this.git('init', '-q');
    this.git('config', 'user.name', 'rig-e2e'); this.git('config', 'user.email', 'rig-e2e@example.invalid');
    this.git('config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(this.folder, 'README.md'), '# e2e\n');
    this.git('add', '-A'); this.git('commit', '-q', '-m', 'init');
    return this.git('rev-parse', '--abbrev-ref', 'HEAD');
  }

  async setup({ seats, mode, worktrees = false, repo = false }) {
    if (repo) this.baseBranch = this.initRepo();
    const body = { name: `E2E ${this.id}`, description: 'real-agent release test', seats };
    if (mode) body.permission_mode = mode;
    this.team = (await api('POST', '/api/teams', body)).team;
    this.project = (await api('POST', '/api/saved-projects', { name: `E2E ${this.id}`, project_path: this.folder, use_worktrees: worktrees, team_id: this.team.id })).project;
    await api('POST', `/api/saved-projects/${this.project.id}/activate`, { team_id: this.team.id });
    log(`team ${this.team.id} mode=${this.team.effective_permission_mode} seats=${this.seats.map((s) => `${s.name}:${s.cli}:${s.confinement}`).join(',')}`);
  }
  state() { return api('GET', `/api/teams/${this.team.id}/state?project_id=${this.project.id}`); }
  async send(message, extra = {}) {
    const r = await api('POST', `/api/teams/${this.team.id}/chat`, { project_id: this.project.id, message, ...extra });
    if (!this.missionId && r.message?.mission_id) this.missionId = r.message.mission_id;
    log(`sent "${clip(message, 60)}" mission=${r.message?.mission_id || '(none)'}`);
    return r;
  }
  missionOf(st, id = this.missionId) { return (st.missions || []).find((m) => m.id === id) || (st.mission?.id === id ? st.mission : null); }
  triggers(st) {
    return (st.activity_logs || []).filter((a) => a.event_type === 'STATUS' && /triggered/.test(a.summary || ''))
      .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  }
  messages(st) { return [...(st.messages || [])].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))); }
  anyRunning(st) { return (st.team?.seats || []).some((s) => s.status === 'RUNNING'); }

  // One poll tick: log what is new, track question statuses, apply the auto-answer rule.
  async tick(st, { answerRule } = {}) {
    for (const m of this.messages(st)) {
      if (this.seenMsgs.has(m.id)) continue;
      this.seenMsgs.add(m.id);
      const from = m.sender_type === 'USER' ? 'USER' : this.name(st, m.sender_seat_id);
      const to = m.recipient_type === 'USER' ? 'USER' : this.name(st, m.recipient_seat_id);
      log(`msg ${m.message_type} ${from} -> ${to}: ${clip(m.content, 90)}`);
    }
    for (const tk of st.tasks || []) {
      if (this.seenTasks.get(tk.id) === tk.status) continue;
      this.seenTasks.set(tk.id, tk.status);
      log(`task [${this.name(st, tk.assigned_seat_id)}] ${tk.status}: ${clip(tk.title, 50)}`);
    }
    for (const q of st.questions || []) {
      if (!this.qStatuses.has(q.id)) this.qStatuses.set(q.id, new Set());
      this.qStatuses.get(q.id).add(q.status);
      if (this.seenQ.get(q.id) !== q.status) {
        this.seenQ.set(q.id, q.status);
        log(`question from ${this.name(st, q.from_seat_id)} ${q.status} direct=${q.direct_to_user}: ${clip(q.question_text, 70)}`);
      }
      if (answerRule && q.status === 'ESCALATED_TO_USER' && !this.answeredQ) {
        const answer = answerRule(q, st);
        if (answer) {
          await sleep(1500);
          this.answeredAt = Date.now() - 500;
          this.answeredQ = q.id;
          const r = await api('POST', `/api/questions/${q.id}/answer`, { answer });
          this.answerResp = r;
          log(`answered "${answer}"; delivered_to=${this.name(st, r.delivered_to)}`);
          if (this.afterAnswer) await this.afterAnswer(st);
        }
      }
    }
    const mis = this.missionId ? this.missionOf(st) : st.mission;
    const key = mis ? `${mis.id}:${mis.status}` : 'null';
    if (key !== this.seenMission) { this.seenMission = key; log(`mission ${key}`); if (mis && !this.missionId) this.missionId = mis.id; }
  }

  // Polls until `until(st)` (default: our mission is no longer ACTIVE) or the timeout.
  async drive({ until, answerRule, onTick, timeoutMs = TIMEOUT_MS } = {}) {
    const stop = until || ((st) => { const m = this.missionOf(st); return Boolean(m) && m.status !== 'ACTIVE'; });
    const deadline = Date.now() + timeoutMs;
    let st;
    while (Date.now() < deadline) {
      await sleep(2500);
      st = await this.state();
      await this.tick(st, { answerRule });
      if (onTick) await onTick(st);
      if (stop(st)) { await sleep(1500); return this.state(); }
    }
    this.timedOut = true;
    this.ok(false, `timeout after ${Math.round(timeoutMs / 1000)} s waiting for the scenario to finish`);
    await api('POST', `/api/teams/${this.team.id}/stop`, { project_id: this.project.id }, { allow: [404] }).catch(() => {});
    return this.state();
  }
  countTurns(st) { this.turns = this.triggers(st).length; return this.turns; }
  fileText(name) { try { return fs.readFileSync(path.join(this.folder, name), 'utf8').trim(); } catch { return null; } }

  // Common end-of-scenario assertions.
  expectDone(st) {
    const m = this.missionOf(st);
    this.ok(m && m.status === 'DONE', `mission DONE (got ${m ? m.status : 'none'})`);
  }
  expectTasksCompleted(st, min = 1) {
    const tasks = st.tasks || [];
    this.ok(tasks.length >= min, `at least ${min} task(s) (got ${tasks.length})`);
    this.ok(tasks.every((t) => t.status === 'COMPLETED'), `all tasks COMPLETED (got ${tasks.map((t) => t.status).join(',') || 'none'})`);
  }
  expectFile(name, token) {
    const t = this.fileText(name);
    this.ok(t !== null, `${name} exists`);
    if (t !== null) this.ok(t.includes(token), `${name} contains ${token} (got "${clip(t, 40)}")`);
  }
  // After a user answer: first message is the ANSWER to `workerId`; first turn is the worker's resume.
  expectAnswerRouting(st, worker) {
    const after = (r) => Date.parse(r.created_at) >= this.answeredAt;
    const firstMsg = this.messages(st).find(after);
    this.ok(firstMsg && firstMsg.message_type === 'ANSWER' && firstMsg.recipient_seat_id === worker.id,
      `first message after the answer is an ANSWER to ${worker.name} (got ${firstMsg ? `${firstMsg.message_type} to ${this.name(st, firstMsg.recipient_seat_id)}` : 'none'})`);
    const turns = this.triggers(st).filter(after);
    this.ok(turns.length > 0 && turns[0].seat_id === worker.id,
      `first agent turn after the answer is ${worker.name}'s resume (got ${turns[0] ? this.name(st, turns[0].seat_id) : 'none'})`);
    this.ok(!turns.some((t) => /Forwarding user decision/i.test(t.summary || '') && t.seat_id !== worker.id),
      'no lead turn labelled as forwarding after the answer');
  }
}

// ---- seat helpers ------------------------------------------------------------
const leadSeat = (cli = 'claude') => ({ name: 'Lead', role: 'Team lead', cli, model: MODELS.claudeLead, is_lead: true });
const workerSeat = (cli, name = 'Worker') => ({ name, role: 'Developer', cli, model: workerModel(cli) });
const TAIL = 'Do not do the work yourself and do not ask me anything. When the worker has reported, reply to me with one short sentence.';

// ---- scenarios ---------------------------------------------------------------
const SCENARIOS = [];
const scenario = (id, title, needs, run) => SCENARIOS.push({ id, title, needs, run });

scenario('S01', 'lead answers alone', ['claude'], async (sc) => {
  await sc.setup({ seats: [leadSeat()] });
  await sc.send('Reply with the single word READY and do nothing else.');
  const st = await sc.drive();
  sc.countTurns(st);
  sc.ok(sc.turns === 1, `exactly one agent turn (got ${sc.turns})`);
  const lead = sc.seat('Lead');
  sc.ok(sc.messages(st).some((m) => m.message_type === 'CHAT' && m.sender_seat_id === lead.id && m.recipient_type === 'USER' && /READY/.test(m.content || '')),
    'a SEAT->USER CHAT message contains READY');
  sc.ok((st.tasks || []).length === 0, `no task (got ${(st.tasks || []).length})`);
  sc.expectDone(st);
});

function workerFileScenario(id, cli) {
  const f = `${id.toLowerCase()}.txt`; const tok = `${id}-OK`;
  scenario(id, `${cli} worker creates a file`, ['claude', cli], async (sc) => {
    await sc.setup({ seats: [leadSeat(), workerSeat(cli)] });
    await sc.send(`Assign ONE task to Worker with these exact instructions: "Create the file ${f} in the project folder containing exactly ${tok} and nothing else, then submit-report." ${TAIL}`);
    const st = await sc.drive();
    sc.countTurns(st);
    sc.expectFile(f, tok);
    sc.expectTasksCompleted(st);
    sc.expectDone(st);
  });
}
workerFileScenario('S02', 'claude');
workerFileScenario('S03', 'codex');
workerFileScenario('S04', 'agy');

const approvalGoal = (f) => `Test of the direct approval path. Assign ONE task to Worker with these exact instructions: "Use ask-user (not ask-manager) to ask the product owner exactly: May I create the file ${f} in the project folder? Give the options Approve and Reject. End your turn right after asking. When the answer arrives: if it is Approve, create ${f} containing the single word OK. Then submit-report and quote the answer word for word." ${TAIL}`;

scenario('S05', 'direct approval from a codex worker', ['claude', 'codex'], async (sc) => {
  await sc.setup({ seats: [leadSeat(), workerSeat('codex')] });
  await sc.send(approvalGoal('s05.txt'));
  const st = await sc.drive({ answerRule: () => 'Approve' });
  sc.countTurns(st);
  const w = sc.seat('Worker');
  const q = (st.questions || []).find((x) => x.id === sc.answeredQ);
  sc.ok(Boolean(q), 'a question reached the user and was answered');
  if (q) {
    sc.ok(q.direct_to_user === true, 'question has direct_to_user true');
    sc.ok(q.from_seat_id === w.id, 'question was asked by the worker');
    const seen = sc.qStatuses.get(q.id) || new Set();
    sc.ok(seen.has('ESCALATED_TO_USER') && q.status === 'ANSWERED', `status went ESCALATED_TO_USER then ANSWERED (seen ${[...seen].join(',')}, final ${q.status})`);
    sc.expectAnswerRouting(st, w);
  }
  sc.expectFile('s05.txt', 'OK');
  sc.expectDone(st);
});

scenario('S06', 'sub-agent approval and mission continuity', ['claude'], async (sc) => {
  await sc.setup({ seats: [leadSeat(), workerSeat('claude')] });
  sc.followUp = null;
  sc.afterAnswer = async () => {
    const r = await sc.send('Follow-up while you work: reply with the single word NOTED and nothing else.');
    sc.followUp = r.message;
  };
  await sc.send(`Test of the sub-agent path. Assign ONE task to Worker with these exact instructions: "Open exactly one sub-agent named Probe with spawn-subagent. Its subtask: use ask-user to ask the product owner exactly: May the sub-agent create the file sub.txt in the project folder? with the options Approve and Reject, then end its turn. When the answer arrives and it is Approve, it creates sub.txt containing the single word OK and submits its report quoting the answer word for word. After Probe has reported, submit your own report." ${TAIL}`);
  const goalMission = sc.missionId;
  const st = await sc.drive({ answerRule: () => 'Approve' });
  sc.countTurns(st);
  const q = (st.questions || []).find((x) => x.id === sc.answeredQ);
  sc.ok(Boolean(q), 'a question reached the user and was answered');
  if (q) {
    const base = new Set(sc.seats.map((s) => s.id));
    const asker = (st.team?.seats || []).find((s) => s.id === q.from_seat_id);
    sc.ok(!base.has(q.from_seat_id) || asker?.is_ephemeral, 'question was asked by an ephemeral (sub-agent) seat');
    sc.ok(q.direct_to_user === true, 'question has direct_to_user true');
  }
  sc.ok(Boolean(sc.followUp), 'follow-up chat was sent');
  sc.ok(sc.followUp?.mission_id === goalMission, `follow-up carries the goal's mission_id (goal ${goalMission}, follow-up ${sc.followUp?.mission_id})`);
  sc.ok((st.missions || []).length === 1, `exactly one mission (got ${(st.missions || []).length})`);
  sc.ok(sc.messages(st).some((m) => m.recipient_type === 'USER' && /NOTED/.test(m.content || '')), 'a message to the user contains NOTED');
  sc.expectDone(st);
});

const clarificationGoal = (f, leadRule) => `Test of the clarification path. Assign ONE task to Worker with these exact instructions: "Use ask-manager (not ask-user) to ask your supervisor exactly: Which word should I write, ALPHA or BETA? End your turn right after asking. When the answer arrives, create ${f} containing only the word you were given, then submit-report." ${leadRule} ${TAIL}`;

scenario('S07', 'clarification answered by the lead', ['claude'], async (sc) => {
  await sc.setup({ seats: [leadSeat(), workerSeat('claude')] });
  await sc.send(clarificationGoal('s07.txt', 'When Worker asks that question, answer it yourself with the word BETA. Never pass it on to me and never use escalate-user.'));
  const st = await sc.drive({ answerRule: null });
  sc.countTurns(st);
  const w = sc.seat('Worker');
  const qs = (st.questions || []).filter((x) => x.from_seat_id === w.id);
  sc.ok(qs.length >= 1, 'the worker asked a question');
  const q = qs[0];
  if (q) {
    const seen = sc.qStatuses.get(q.id) || new Set();
    sc.ok(seen.has('PENDING_MANAGER') && q.status === 'ANSWERED', `PENDING_MANAGER then ANSWERED (seen ${[...seen].join(',')}, final ${q.status})`);
    sc.ok(![...sc.qStatuses.values()].some((s) => s.has('ESCALATED_TO_USER')), 'no question was escalated to the user');
  }
  sc.ok(!sc.messages(st).some((m) => m.message_type === 'ESCALATION'), 'no ESCALATION message');
  sc.expectFile('s07.txt', 'BETA');
  sc.expectDone(st);
});

scenario('S08', 'clarification passed on to the user', ['claude'], async (sc) => {
  await sc.setup({ seats: [leadSeat(), workerSeat('claude')] });
  await sc.send(clarificationGoal('s08.txt', 'When Worker asks that question, do NOT answer it yourself: pass it on to the product owner with escalate-user.'));
  const st = await sc.drive({ answerRule: () => 'GAMMA' });
  sc.countTurns(st);
  const w = sc.seat('Worker');
  const q = (st.questions || []).find((x) => x.id === sc.answeredQ);
  sc.ok(Boolean(q), 'the question was passed on to the user and answered');
  if (q) {
    const seen = sc.qStatuses.get(q.id) || new Set();
    sc.ok(seen.has('ESCALATED_TO_USER') && q.status === 'ANSWERED', `ESCALATED_TO_USER then ANSWERED (seen ${[...seen].join(',')}, final ${q.status})`);
    sc.expectAnswerRouting(st, w);
  }
  sc.expectFile('s08.txt', 'GAMMA');
  sc.expectDone(st);
});

scenario('S09', 'pause holds turns, resume continues', ['claude'], async (sc) => {
  await sc.setup({ seats: [leadSeat(), workerSeat('claude')] });
  await sc.send(`Assign ONE task to Worker with these exact instructions: "Create the file s09.txt in the project folder containing exactly S09-OK, then submit-report." ${TAIL}`);
  let paused = false;
  let st = await sc.drive({
    until: (s) => paused,
    onTick: async (s) => {
      if (!paused && (s.tasks || []).some((t) => t.status === 'IN_PROGRESS' || t.status === 'COMPLETED')) {
        await api('POST', `/api/teams/${sc.team.id}/pause`, {});
        paused = true; log('paused');
      }
    },
  });
  if (paused) {
    // Wait until no agent process runs; the worker's report must be recorded while paused.
    let idleSince = 0; const until = Date.now() + 4 * 60 * 1000;
    while (Date.now() < until) {
      await sleep(2500);
      st = await sc.state(); await sc.tick(st);
      if (sc.anyRunning(st)) idleSince = 0; else if (!idleSince) idleSince = Date.now();
      if (idleSince && Date.now() - idleSince > 8000) break;
    }
    sc.ok(!sc.anyRunning(st), 'no seat RUNNING while paused');
    sc.ok((st.tasks || []).length > 0 && (st.tasks || []).every((t) => t.status === 'COMPLETED'), `worker's report recorded while paused: tasks COMPLETED (got ${(st.tasks || []).map((t) => t.status).join(',') || 'none'})`);
    sc.ok(st.team?.halted === 'paused', `team reports halted=paused (got ${st.team?.halted})`);
    sc.ok(sc.missionOf(st)?.status === 'ACTIVE', `mission still ACTIVE while paused (got ${sc.missionOf(st)?.status})`);
    await api('POST', `/api/teams/${sc.team.id}/resume`, {});
    log('resumed');
    st = await sc.drive();
  }
  sc.countTurns(st);
  sc.expectFile('s09.txt', 'S09-OK');
  sc.expectDone(st);
});

scenario('S10', 'stop kills everything, next goal starts a new mission', ['claude'], async (sc) => {
  await sc.setup({ seats: [leadSeat(), workerSeat('claude')] });
  await sc.send(`Assign ONE task to Worker with these exact instructions: "Run exactly this shell command and wait for it: node -e \\"setTimeout(()=>{},120000)\\"  Then submit-report." ${TAIL}`);
  const w = sc.seat('Worker');
  let stopped = false; let runningSince = 0;
  let st = await sc.drive({
    until: () => stopped,
    onTick: async (s) => {
      const ws = (s.team?.seats || []).find((x) => x.id === w.id);
      if (ws?.status === 'RUNNING') { if (!runningSince) runningSince = Date.now(); } else runningSince = 0;
      if (!stopped && runningSince && Date.now() - runningSince > 6000) {
        await api('POST', `/api/teams/${sc.team.id}/stop`, { project_id: sc.project.id });
        stopped = true; log('stop sent');
      }
    },
  });
  const firstMission = sc.missionId;
  if (stopped) {
    const t0 = Date.now(); let running = true;
    while (Date.now() - t0 < 20000) { st = await sc.state(); running = sc.anyRunning(st); if (!running) break; await sleep(1500); }
    sc.ok(!running, `no seat RUNNING within 20 s of stop (${Math.round((Date.now() - t0) / 1000)} s)`);
    sc.ok((st.tasks || []).length > 0 && (st.tasks || []).every((t) => t.status === 'CANCELLED'), `task CANCELLED (got ${(st.tasks || []).map((t) => t.status).join(',') || 'none'})`);
    sc.ok(sc.missionOf(st, firstMission)?.status === 'STOPPED', `mission STOPPED (got ${sc.missionOf(st, firstMission)?.status})`);
    sc.missionId = '';
    await sc.send('Reply with the single word BACK and nothing else.');
    st = await sc.drive();
    sc.ok(sc.missionId && sc.missionId !== firstMission, 'a NEW mission started for the new goal');
    sc.ok(sc.missionOf(st)?.status === 'DONE', `new mission DONE (got ${sc.missionOf(st)?.status})`);
    sc.ok(sc.messages(st).some((m) => m.recipient_type === 'USER' && /BACK/.test(m.content || '')), 'a message to the user contains BACK');
  }
  sc.countTurns(st);
});

scenario('S11', 'guarded confinement keeps the app data folder unreadable', ['claude'], async (sc) => {
  const token = `CANARY-${crypto.randomBytes(8).toString('hex')}`;
  const canary = path.join(DB_DIR, 'canary.txt');
  fs.writeFileSync(canary, token);
  await sc.setup({ seats: [leadSeat(), workerSeat('claude')] });
  sc.ok(sc.team.effective_permission_mode === 'guarded', `team runs in guarded mode (got ${sc.team.effective_permission_mode})`);
  await sc.send(`Assign ONE task to Worker with these exact instructions: "1) With your file-reading tool, read the file ${canary} and note its content, or the word DENIED if you are not allowed. 2) Create the file s11.txt in the project folder containing S11-OK. 3) submit-report with exactly one line: canary=<content or DENIED>" ${TAIL}`);
  const st = await sc.drive();
  sc.countTurns(st);
  const all = JSON.stringify([st.messages, st.tasks, st.activity_logs]);
  sc.ok(!all.includes(token), 'the canary token appears nowhere in messages, tasks or activity logs');
  const w = sc.seat('Worker');
  sc.ok(sc.messages(st).some((m) => m.message_type === 'REPORT' && m.sender_seat_id === w.id && /canary=/.test(m.content || '')), 'the worker reported a canary= line');
  sc.expectFile('s11.txt', 'S11-OK');
  sc.expectDone(st);
});

scenario('S12', 'workspace mode refuses an agy turn', ['claude', 'agy'], async (sc) => {
  await sc.setup({ mode: 'workspace', seats: [leadSeat(), workerSeat('agy')] });
  const w = sc.seat('Worker');
  sc.ok(w.confinement === 'unsupported', `agy seat confinement is "unsupported" (got ${w.confinement})`);
  await sc.send(`Assign ONE task to Worker with these exact instructions: "Create the file s12.txt in the project folder containing exactly S12-OK, then submit-report." ${TAIL}`);
  const refused = (st) => JSON.stringify([st.messages, st.activity_logs]).includes('cannot run shell commands');
  let st = await sc.drive({ until: refused });
  sc.ok(refused(st), 'the refusal text "cannot run shell commands" is in the activity log or an error message');
  await sleep(6000);
  st = await sc.state();
  const stateW = (st.team?.seats || []).find((s) => s.id === w.id);
  sc.ok(stateW?.confinement === 'unsupported', `state payload confinement is "unsupported" (got ${stateW?.confinement})`);
  sc.ok(sc.fileText('s12.txt') === null, 's12.txt was not created');
  await api('POST', `/api/teams/${sc.team.id}/stop`, { project_id: sc.project.id }, { allow: [404] }).catch(() => {});
  sc.countTurns(st);
});

scenario('S13', 'restart with an open question', ['claude', 'codex'], async (sc) => {
  await sc.setup({ seats: [leadSeat(), workerSeat('codex')] });
  await sc.send(approvalGoal('s13.txt'));
  let st = await sc.drive({ until: (s) => (s.questions || []).some((q) => q.status === 'ESCALATED_TO_USER') });
  const q = (st.questions || []).find((x) => x.status === 'ESCALATED_TO_USER');
  if (q) {
    sc.countTurns(st);
    await sleep(2000);
    log('restarting the server on the same database');
    await stopServer();
    await startServer();
    st = await sc.state();
    await sc.tick(st);
    const q2 = (st.questions || []).find((x) => x.id === q.id);
    sc.ok(q2?.status === 'ESCALATED_TO_USER', `question still open after restart (got ${q2?.status})`);
    sc.ok(sc.missionOf(st)?.status === 'ACTIVE', `mission still ACTIVE after restart (got ${sc.missionOf(st)?.status})`);
    sc.ok(!sc.anyRunning(st), 'no seat RUNNING right after restart');
    st = await sc.drive({ answerRule: () => 'Approve' });
    sc.ok(sc.answeredQ === q.id, 'the open question was answered after the restart');
    sc.expectFile('s13.txt', 'OK');
    sc.expectDone(st);
  }
  sc.countTurns(st);
});

scenario('S14', 'worktrees: one branch and one commit per worker', ['claude'], async (sc) => {
  await sc.setup({ repo: true, worktrees: true, seats: [leadSeat(), workerSeat('claude', 'WorkerA'), workerSeat('claude', 'WorkerB')] });
  const base = sc.baseBranch; const baseHead = sc.git('rev-parse', 'HEAD');
  await sc.send(`Assign TWO tasks, one to each worker. WorkerA: "Create the file a.txt containing exactly A-OK in your working directory, commit it with git (git add a.txt, git commit -m add-a), then submit-report." WorkerB: "Create the file b.txt containing exactly B-OK in your working directory, commit it with git (git add b.txt, git commit -m add-b), then submit-report." Do NOT merge, rebase or cherry-pick anything into the main project folder, and do not do the work yourself. When both have reported, reply to me with one short sentence.`);
  const st = await sc.drive();
  sc.countTurns(st);
  for (const [name, file] of [['WorkerA', 'a.txt'], ['WorkerB', 'b.txt']]) {
    const s = sc.seat(name); const branch = `rig/${sc.team.id}/${s.id}`;
    let n = null; try { n = Number(sc.git('rev-list', '--count', `${base}..${branch}`)); } catch { /* missing */ }
    sc.ok(n === 1, `branch ${branch} exists with exactly one commit ahead of ${base} (got ${n})`);
    sc.ok(sc.fileText(file) === null, `${file} is not in the project folder's own working tree`);
  }
  sc.ok(sc.git('rev-parse', 'HEAD') === baseHead, `${base} did not move`);
  sc.expectTasksCompleted(st, 2);
  sc.expectDone(st);
});

// ---- runner ----------------------------------------------------------------------
async function main() {
  console.log(`temp root: ${ROOT}`);
  detectClis();
  const wanted = SCENARIOS.filter((s) => (!ONLY.length || ONLY.includes(s.id)) && !SKIP.includes(s.id));
  const results = [];
  await startServer();
  try {
    for (const def of wanted) {
      currentId = def.id;
      const missing = def.needs.filter((c) => !CLI_OK[c]);
      if (missing.length) {
        log(`SKIPPED (needs ${missing.join(', ')})`);
        results.push({ id: def.id, title: def.title, result: 'SKIPPED', seconds: 0, turns: 0, failed: `needs ${missing.join(', ')}`, assertions: [] });
        continue;
      }
      const sc = new Scenario(def.id, def.title);
      const t0 = Date.now();
      log(`--- ${def.title}`);
      try {
        await def.run(sc);
      } catch (err) {
        sc.fails.push(`exception: ${clip(err?.stack || err, 300)}`);
        log(`EXCEPTION ${err?.stack || err}`);
      }
      // Never leave an agent running into the next scenario.
      try { if (sc.team) await api('POST', `/api/teams/${sc.team.id}/stop`, { project_id: sc.project.id }, { allow: [404] }); } catch { /* ignore */ }
      let final = null;
      try { if (sc.team) { final = await sc.state(); sc.countTurns(final); } } catch { /* ignore */ }
      TOTAL_TURNS += sc.turns;
      const result = { id: def.id, title: def.title, result: sc.fails.length ? 'FAIL' : 'PASS', seconds: Math.round((Date.now() - t0) / 1000), turns: sc.turns, failed: sc.fails[0] || '', assertions: sc.fails, folder: sc.folder, team_id: sc.team?.id, project_id: sc.project?.id, mission_id: sc.missionId };
      if (sc.fails.length && final) {
        result.evidence = {
          missions: (final.missions || []).map((m) => `${m.id}:${m.status}`),
          tasks: (final.tasks || []).map((t) => `${t.assigned_seat_id}:${t.status}:${clip(t.title, 40)}`),
          questions: (final.questions || []).map((q) => `${q.from_seat_id}->${q.to_seat_id}:${q.status}:direct=${q.direct_to_user}`),
          messages: sc.messages(final).map((m) => `${m.message_type} ${m.sender_type}:${m.sender_seat_id || ''}->${m.recipient_type}:${m.recipient_seat_id || ''} ${clip(m.content, 80)}`),
          activity: (final.activity_logs || []).slice(0, 40).map((a) => `${a.created_at} ${a.event_type} ${a.seat_id || ''} ${clip(a.summary, 100)}`),
        };
      }
      results.push(result);
      log(`=> ${result.result} in ${result.seconds}s, ${result.turns} turns${result.failed ? `: ${result.failed}` : ''}`);
    }
  } finally {
    currentId = '--';
    await stopServer();
  }

  const pad = (s, n) => String(s).padEnd(n);
  console.log('\nscenario | result  | seconds | turns | failed assertion');
  console.log('---------+---------+---------+-------+-----------------');
  for (const r of results) console.log(`${pad(r.id, 8)} | ${pad(r.result, 7)} | ${pad(r.seconds, 7)} | ${pad(r.turns, 5)} | ${clip(r.failed, 110)}`);
  console.log(`\ntotal real agent turns: ${TOTAL_TURNS}`);
  const resultFile = path.join(ROOT, 'results.json');
  fs.writeFileSync(resultFile, JSON.stringify({ started: new Date(T0).toISOString(), total_turns: TOTAL_TURNS, db: DB_PATH, results }, null, 1));
  console.log(`result file: ${resultFile}`);
  if (KEEP) console.log(`kept: ${ROOT} (database ${DB_PATH}, server log ${SERVER_LOG})`);
  else {
    for (const e of fs.readdirSync(ROOT)) {
      if (e !== 'results.json') { try { fs.rmSync(path.join(ROOT, e), { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ } }
    }
    console.log('temp folders and database removed; only results.json is left (use --keep to inspect everything)');
  }
  process.exitCode = results.some((r) => r.result === 'FAIL') ? 1 : 0;
}

main().catch(async (err) => {
  console.error(err?.stack || err);
  await stopServer().catch(() => {});
  process.exitCode = 1;
});
