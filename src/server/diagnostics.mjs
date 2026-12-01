// Diagnostics export: one JSON file a user can send when something fails.
//
// `buildDiagnostics(sources)` is pure (fake data in, plain object out) and WHITELISTS every field:
// no prompt text, no message contents, no question or answer text, no `raw_text`, no API keys.
// `collectDiagnosticSources(deps)` reads the live data; `writeDiagnosticsFile` writes and prunes.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { backupTimestamp } from './db-backup.mjs';
import { eventLogPath, redactForLog } from './logger.mjs';
import { missionUsageTotals, missionMinutes } from './missions.mjs';

export const DIAGNOSTICS_DIR_NAME = 'diagnostics';
export const KEEP_DIAGNOSTICS = 10;

export const PRIVACY_NOTE =
  'Included: app version, platform, Node version, CLI versions, the configuration with secrets removed, ' +
  'teams and seats (names, roles, CLIs, models, modes; only the length of system prompts), ' +
  'projects (name and the last two folder names), the latest missions, tasks, questions and activity rows ' +
  '(ids, statuses, times, short titles), and the tail of the server event log and the desktop log. ' +
  'Not included: prompt text, chat or bus message contents, question and answer text, raw agent output, ' +
  'tool arguments and command lines, API keys, tokens, cookies, environment values, file contents.';

const here = path.dirname(fileURLToPath(import.meta.url));

/** `version` of the app's package.json ('' when unreadable). */
export function readAppVersion() {
  try {
    return String(JSON.parse(fs.readFileSync(path.resolve(here, '../../package.json'), 'utf8')).version || '');
  } catch {
    return '';
  }
}

const cut = (value, max) => {
  const s = String(value ?? '');
  return s.length > max ? `${s.slice(0, max)}...` : s;
};

/** The last two segments of a folder path (the rest can carry a user name). */
export function lastTwoSegments(p) {
  const parts = String(p ?? '')
    .split(/[\\/]+/)
    .filter(Boolean);
  return parts.slice(-2).join('/');
}

function scalarsOf(obj, { drop = [] } = {}) {
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj)) {
    if (drop.includes(k)) continue;
    if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) out[k] = v;
  }
  return redactForLog(out);
}

/**
 * What an activity row may show in the file, by event type. A RESPONSE summary is the agent's reply,
 * a TOOL_CALL summary holds the command or tool arguments and a BUS_ACTION summary quotes question
 * text, so those are reduced to a length, a tool name or the text before the first quote.
 */
export function safeActivitySummary(eventType, summary) {
  const text = String(summary ?? '');
  switch (String(eventType || '').toUpperCase()) {
    case 'RESPONSE':
      return `<reply, ${text.length} chars>`;
    case 'STDOUT':
      return `<output, ${text.length} chars>`;
    case 'TOOL_CALL': {
      const name = /Tool:\s*([A-Za-z0-9_.:-]+)/.exec(text)?.[1];
      return name ? `Tool: ${name}` : `<command, ${text.length} chars>`;
    }
    case 'BUS_ACTION': {
      const quote = text.indexOf('"');
      const colonQuote = text.indexOf(': "');
      const ends = [quote, colonQuote].filter((i) => i >= 0);
      const head = (ends.length ? text.slice(0, Math.min(...ends)) : text).trim().slice(0, 120);
      return head || '<bus action>';
    }
    case 'STATUS':
      return text.slice(0, 160);
    default:
      return String(redactForLog(text)).slice(0, 200);
  }
}

function tailLines(lines, n) {
  const list = Array.isArray(lines) ? lines.map((l) => String(l)) : [];
  return list.slice(-n).map((l) => redactForLog(l));
}

const USAGE_KEY_RE = /^usage|_usage|input_tokens|output_tokens|total_tokens|cost/i;

function usageOf(row) {
  const out = {};
  for (const [k, v] of Object.entries(row || {})) {
    if (!USAGE_KEY_RE.test(k) || v === null || v === undefined || v === '') continue;
    let val = v;
    if (typeof v === 'string') {
      try {
        val = JSON.parse(v);
      } catch {
        val = cut(v, 200);
      }
    }
    out[k] = val;
  }
  return Object.keys(out).length ? redactForLog(out) : undefined;
}

const USAGE_SUMMARY_FIELDS = ['turns', 'input_tokens', 'output_tokens', 'cached_tokens', 'cost_usd', 'failed', 'refused'];

// Per-CLI totals of the last 7 days: { <cli>: { turns, input_tokens, ... } } (numbers only).
function usageSummaryOf(summary) {
  const out = {};
  for (const [cli, row] of Object.entries(summary && typeof summary === 'object' ? summary : {})) {
    out[cut(cli, 40)] = Object.fromEntries(USAGE_SUMMARY_FIELDS.map((k) => [k, Number(row?.[k]) || 0]));
  }
  return out;
}

/**
 * Builds the diagnostics object from plain data. `sources` fields (all optional):
 * now, appVersion, platform, nodeVersion, shell, schemaVersion, clis, config, teams, projects,
 * missions, tasks, questions, activity, eventLogLines, desktopLogLines.
 */
export function buildDiagnostics(sources = {}) {
  const s = sources || {};
  const teams = (Array.isArray(s.teams) ? s.teams : []).map((t) => ({
    id: t.id,
    name: cut(t.name, 80),
    permission_mode: t.permission_mode || '',
    effective_permission_mode: t.effective_permission_mode || '',
    paused: Boolean(t.paused),
    use_worktrees: Boolean(t.use_worktrees),
    seats: (Array.isArray(t.seats) ? t.seats : []).map((seat) => ({
      id: seat.id,
      name: cut(seat.name, 80),
      role: cut(seat.role, 80),
      cli: seat.cli,
      model: seat.model || '',
      is_lead: Boolean(seat.is_lead),
      confinement: seat.confinement ?? null,
      system_prompt_length: String(seat.system_prompt ?? '').length,
    })),
  }));

  const projects = (Array.isArray(s.projects) ? s.projects : []).map((p) => ({
    id: p.id,
    name: cut(p.name, 80),
    team_id: p.team_id || '',
    use_worktrees: Boolean(p.use_worktrees),
    path_tail: lastTwoSegments(p.project_path),
  }));

  const missions = (Array.isArray(s.missions) ? s.missions : []).slice(0, 20).map((m) => {
    const entry = {
      id: m.id,
      team_id: m.team_id,
      project_id: m.project_id || '',
      title: cut(m.title, 80),
      status: m.status,
      started_at: m.started_at || '',
      ended_at: m.ended_at || '',
    };
    if (m.usage && typeof m.usage === 'object') {
      // Same shape as the mission in /state: usage totals, whole minutes and the limit state.
      entry.usage = Object.fromEntries(
        Object.entries(m.usage).filter(([, v]) => typeof v === 'number' || typeof v === 'boolean')
      );
      entry.minutes = Number(m.minutes) || 0;
      entry.limit_hit = String(m.limit_hit || '');
      entry.limit_extensions = Number(m.limit_extensions) || 0;
    } else {
      const usage = usageOf(m);
      if (usage) entry.usage = usage;
    }
    return entry;
  });

  const tasks = (Array.isArray(s.tasks) ? s.tasks : []).slice(0, 100).map((t) => ({
    id: t.id,
    team_id: t.team_id,
    status: t.status,
    assigned_seat_id: t.assigned_seat_id,
    title: cut(t.title, 80),
    created_at: t.created_at || '',
    updated_at: t.updated_at || '',
  }));

  const questions = (Array.isArray(s.questions) ? s.questions : []).slice(0, 100).map((q) => ({
    id: q.id,
    team_id: q.team_id,
    task_id: q.task_id || '',
    status: q.status,
    asker_seat_id: q.from_seat_id || '',
    to_seat_id: q.to_seat_id || '',
    escalated_to_user: Boolean(q.escalated_to_user),
    direct_to_user: Boolean(q.direct_to_user),
    created_at: q.created_at || '',
    answered_at: q.answered_at || '',
  }));

  const activity = (Array.isArray(s.activity) ? s.activity : []).slice(0, 300).map((a) => ({
    time: a.created_at || '',
    seat_id: a.seat_id || '',
    event_type: a.event_type || '',
    summary: safeActivitySummary(a.event_type, a.summary),
  }));

  const clis = {};
  for (const [name, info] of Object.entries(s.clis && typeof s.clis === 'object' ? s.clis : {})) {
    clis[name] = scalarsOf(info, { drop: ['path', 'resolvedPath', 'resolved_path'] });
  }

  return {
    generated_at: (s.now instanceof Date ? s.now : new Date()).toISOString(),
    privacy: PRIVACY_NOTE,
    app: {
      version: s.appVersion || '',
      platform: s.platform || process.platform,
      node: s.nodeVersion || process.version,
      shell: s.shell || 'web',
      schema_version: s.schemaVersion ?? null,
    },
    clis,
    config: redactForLog(s.config && typeof s.config === 'object' ? s.config : {}),
    teams,
    projects,
    missions,
    usage_summary: usageSummaryOf(s.usageSummary),
    tasks,
    questions,
    activity,
    server_events_tail: tailLines(s.eventLogLines, 500),
    desktop_log_tail: tailLines(s.desktopLogLines, 200),
  };
}

/** Last `n` lines of a text file ('' lines dropped); [] when missing or unreadable. */
export function readTailLines(file, n, { maxBytes = 2 * 1024 * 1024 } = {}) {
  let fd = null;
  try {
    if (!file || !fs.existsSync(file)) return [];
    fd = fs.openSync(file, 'r');
    const { size } = fs.fstatSync(fd);
    const len = Math.min(size, maxBytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean);
    // A partial first line (cut mid-file) is dropped.
    if (size > len) lines.shift();
    return lines.slice(-n);
  } catch {
    return [];
  } finally {
    try {
      if (fd !== null) fs.closeSync(fd);
    } catch {}
  }
}

/** `%LOCALAPPDATA%\Win-Agent-Rig\logs\server.log` (the desktop shell's log); '' when unknown. */
export function desktopLogPath(env = process.env) {
  if (env.RIG_DESKTOP_LOG_PATH) return path.resolve(env.RIG_DESKTOP_LOG_PATH);
  if (env.NODE_TEST_CONTEXT || process.platform !== 'win32' || !env.LOCALAPPDATA) return '';
  return path.join(env.LOCALAPPDATA, 'Win-Agent-Rig', 'logs', 'server.log');
}

/**
 * Reads the live data into the `sources` shape of buildDiagnostics. `deps`: db, getAppConfig,
 * getTeams, getProjects, getClis (async; should answer from the health cache), env.
 */
export async function collectDiagnosticSources({ db, getAppConfig, getTeams, getProjects, getClis, env = process.env }) {
  const all = (sql, ...args) => {
    try {
      return db.prepare(sql).all(...args);
    } catch {
      return [];
    }
  };
  let schemaVersion = null;
  try {
    schemaVersion = Number(db.prepare(`SELECT MAX(version) AS v FROM schema_version`).get()?.v) || 0;
  } catch {}
  let clis = {};
  try {
    clis = (await Promise.race([
      getClis(),
      new Promise((resolve) => setTimeout(() => resolve({}), 15000).unref()),
    ])) || {};
  } catch {}
  const teams = getTeams();
  const projects = getProjects();
  return {
    now: new Date(),
    appVersion: readAppVersion(),
    platform: process.platform,
    nodeVersion: process.version,
    shell: env.RIG_DESKTOP === '1' ? 'desktop' : 'web',
    schemaVersion,
    clis,
    config: getAppConfig({ includeSecrets: false }),
    teams,
    projects,
    missions: all(`SELECT * FROM missions ORDER BY started_at DESC LIMIT 20`).map((m) => ({
      ...m,
      usage: missionUsageTotals(m.id),
      minutes: missionMinutes(m),
    })),
    usageSummary: Object.fromEntries(
      all(
        `SELECT cli, COUNT(*) AS turns, COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens, COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
                COALESCE(SUM(cost_usd), 0) AS cost_usd,
                COALESCE(SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
                COALESCE(SUM(CASE WHEN outcome = 'refused' THEN 1 ELSE 0 END), 0) AS refused
           FROM turn_usage WHERE started_at >= ? GROUP BY cli`,
        new Date(Date.now() - 7 * 86400000).toISOString()
      ).map((r) => [r.cli || 'unknown', r])
    ),
    tasks: all(`SELECT * FROM tasks ORDER BY created_at DESC LIMIT 100`),
    questions: all(`SELECT * FROM questions ORDER BY created_at DESC LIMIT 100`),
    // Explicit column list: `raw_text` is never read.
    activity: all(
      `SELECT created_at, seat_id, event_type, summary FROM activity_logs ORDER BY id DESC LIMIT 300`
    ).reverse(),
    eventLogLines: readTailLines(eventLogPath(env), 500),
    desktopLogLines: readTailLines(desktopLogPath(env), 200),
  };
}

const FILE_RE = /^diag-(\d{8}-\d{6})(?:-(\d+))?\.json$/;

function pruneDiagnostics(dir, keep) {
  const mine = fs
    .readdirSync(dir)
    .map((name) => ({ name, m: FILE_RE.exec(name) }))
    .filter((e) => e.m)
    .map((e) => ({ name: e.name, stamp: e.m[1], n: Number(e.m[2] || 0) }))
    .sort((a, b) => (a.stamp === b.stamp ? a.n - b.n : a.stamp.localeCompare(b.stamp)));
  for (const old of mine.slice(0, Math.max(0, mine.length - keep))) {
    try {
      fs.rmSync(path.join(dir, old.name), { force: true });
    } catch {}
  }
}

/** Writes `<dir>/diag-<UTC yyyyMMdd-HHmmss>.json`, keeps the newest `keep`. Returns { path, bytes }. */
export function writeDiagnosticsFile(dir, diagnostics, { now = new Date(), keep = KEEP_DIAGNOSTICS } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const stamp = backupTimestamp(now);
  let target = path.join(dir, `diag-${stamp}.json`);
  for (let n = 2; fs.existsSync(target); n += 1) target = path.join(dir, `diag-${stamp}-${n}.json`);
  const text = JSON.stringify(diagnostics, null, 2);
  fs.writeFileSync(target, text, 'utf8');
  pruneDiagnostics(dir, keep);
  return { path: target, bytes: Buffer.byteLength(text, 'utf8') };
}
