// UI-SESSION (review finding C1): the UI token is never served to an unauthenticated local client.
// The dashboard is reached through a launch key that is traded once for an HttpOnly session cookie.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, '..');
const PUBLIC_DIR = path.join(REPO_ROOT, 'src', 'public');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b5-session-'));
const UI_TOKEN = 'b5-ui-token-0123456789abcdef0123456789';
const LAUNCH_KEY = 'b5launchkey'.padEnd(64, '7');
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = UI_TOKEN;
process.env.RIG_LAUNCH_KEY = LAUNCH_KEY;

const db = await import('../src/server/db.mjs');
const { saveTeam } = await import('../src/server/team-store.mjs');
const orch = await import('../src/server/orchestrator.mjs');
const { setCliResolverForTest } = await import('../src/server/cli-process.mjs');
const runtime = await import('../src/server/runtime.mjs');
const { buildChildEnv } = await import('../src/server/child-env.mjs');
const { getLaunchKey, getLaunchUrl } = await import('../src/server/ui-session.mjs');
const { createAppServer } = await import('../src/server/index.mjs');

const fakeTarget = { command: process.execPath, prefixArgs: [path.join(here, 'fixtures', 'fake-cli.mjs')] };
setCliResolverForTest({ agy: fakeTarget, claude: fakeTarget, codex: fakeTarget });

const app = createAppServer({ port: 0, token: UI_TOKEN, ensureSeed: false });
const port = await app.start();
const baseUrl = `http://127.0.0.1:${port}`;
const sessionIds = new Set();

test.after(async () => {
  orch.setProcessExecutorForTest(async () => 'ok');
  for (let i = 0; i < 3; i++) await Promise.allSettled([...runtime.seatQueues.values()]);
  orch.setProcessExecutorForTest(null);
  setCliResolverForTest(null);
  await app.close();
  try {
    db.db.close();
  } catch {}
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function login() {
  const res = await fetch(`${baseUrl}/?k=${LAUNCH_KEY}`, { redirect: 'manual' });
  const setCookie = res.headers.getSetCookie();
  const m = /rig_session=([0-9a-f]+)/.exec(setCookie.join('\n'));
  if (m) sessionIds.add(m[1]);
  return { res, setCookie, cookie: m ? `rig_session=${m[1]}` : '' };
}

function filesContaining(dir, needle) {
  const hits = [];
  const walk = (d) => {
    let entries = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (e.name === 'node_modules' || e.name === '.git' || e.name === 'target') continue;
        walk(p);
      } else {
        try {
          if (fs.readFileSync(p).includes(needle)) hits.push(p);
        } catch {}
      }
    }
  };
  walk(dir);
  return hits;
}

const CSP_RE = /default-src 'self'; script-src 'self';.*frame-ancestors 'none'/;

test('launch key: taken from RIG_LAUNCH_KEY (>= 32 chars) and put in the launch URL', () => {
  assert.equal(getLaunchKey(), LAUNCH_KEY);
  // Removed from the server environment so no child (git, CLI probes, terminals) can inherit it.
  assert.equal(process.env.RIG_LAUNCH_KEY, undefined);
  assert.equal(getLaunchUrl(4321), `http://127.0.0.1:4321/?k=${LAUNCH_KEY}`);
});

test('GET / without a session cookie: 401 locked page with CSP, no token, no key', async () => {
  const res = await fetch(`${baseUrl}/`);
  assert.equal(res.status, 401);
  assert.match(res.headers.get('content-security-policy') || '', CSP_RE);
  const html = await res.text();
  assert.equal(html.includes(UI_TOKEN), false);
  assert.equal(html.includes(LAUNCH_KEY), false);
  assert.equal(html.includes('rig-token'), false);
  assert.match(html, /desktop app/i);
  const direct = await fetch(`${baseUrl}/index.html`);
  assert.equal(direct.status, 401);
  const mixedCase = await fetch(`${baseUrl}/Index.html`);
  assert.notEqual(mixedCase.status, 200, 'a case variant of index.html must not bypass the gate');
});

test('GET /?k=<wrong> answers 403 with the locked page', async () => {
  const res = await fetch(`${baseUrl}/?k=${'0'.repeat(64)}`, { redirect: 'manual' });
  assert.equal(res.status, 403);
  assert.match(res.headers.get('content-security-policy') || '', CSP_RE);
  assert.equal(res.headers.getSetCookie().length, 0);
  assert.equal((await res.text()).includes(UI_TOKEN), false);
});

test('GET /?k=<key> answers 302 with an HttpOnly SameSite=Strict cookie; the page then loads without a token', async () => {
  const { res, setCookie, cookie } = await login();
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/');
  assert.equal(setCookie.length, 1);
  assert.match(setCookie[0], /^rig_session=[0-9a-f]{64}; /);
  assert.match(setCookie[0], /HttpOnly/);
  assert.match(setCookie[0], /SameSite=Strict/);
  assert.match(setCookie[0], /Path=\//);
  const page = await fetch(`${baseUrl}/`, { headers: { Cookie: cookie } });
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.match(page.headers.get('content-security-policy') || '', CSP_RE);
  const html = await page.text();
  assert.ok(html.includes('src="/js/main.js"'));
  assert.equal(html.includes(UI_TOKEN), false);
  assert.equal(html.includes('rig-token'), false);
  const bogus = await fetch(`${baseUrl}/`, { headers: { Cookie: `rig_session=${'a'.repeat(64)}` } });
  assert.equal(bogus.status, 401);
});

test('the locked page itself is public and carries the CSP', async () => {
  const res = await fetch(`${baseUrl}/locked.html`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy') || '', CSP_RE);
});

test('API with the session cookie: GET works, writes need X-Rig-UI and a same-origin Origin', async () => {
  const { cookie } = await login();
  const get = await fetch(`${baseUrl}/api/teams`, { headers: { Cookie: cookie } });
  assert.equal(get.status, 200);
  const noCookie = await fetch(`${baseUrl}/api/teams`);
  assert.equal(noCookie.status, 401);

  const body = JSON.stringify({ ui: { theme: 'light' } });
  const json = { 'Content-Type': 'application/json', Cookie: cookie };
  const missingHeader = await fetch(`${baseUrl}/api/config`, { method: 'POST', headers: json, body });
  assert.equal(missingHeader.status, 403);
  const withHeader = await fetch(`${baseUrl}/api/config`, {
    method: 'POST',
    headers: { ...json, 'X-Rig-UI': '1', Origin: baseUrl },
    body,
  });
  assert.equal(withHeader.status, 200);
  const foreign = await fetch(`${baseUrl}/api/config`, {
    method: 'POST',
    headers: { ...json, 'X-Rig-UI': '1', Origin: 'http://evil.example' },
    body,
  });
  assert.equal(foreign.status, 403);
});

test('header-token access and unauthenticated health still work', async () => {
  const res = await fetch(`${baseUrl}/api/teams`, { headers: { 'X-Rig-Token': UI_TOKEN } });
  assert.equal(res.status, 200);
  const bearer = await fetch(`${baseUrl}/api/teams`, { headers: { Authorization: `Bearer ${UI_TOKEN}` } });
  assert.equal(bearer.status, 200);
  const health = await fetch(`${baseUrl}/api/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
});

function wsOutcome(headers, query = '') {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${query}`, { headers });
    ws.on('open', () => {
      ws.close();
      resolve('open');
    });
    ws.on('error', () => resolve('rejected'));
  });
}

test('WebSocket: cookie + own Origin accepted; foreign or missing Origin rejected; token still works', async () => {
  const { cookie } = await login();
  assert.equal(await wsOutcome({ Cookie: cookie, Origin: baseUrl }), 'open');
  assert.equal(await wsOutcome({ Cookie: cookie, Origin: `http://localhost:${port}` }), 'open');
  assert.equal(await wsOutcome({ Cookie: cookie, Origin: 'http://evil.example' }), 'rejected');
  assert.equal(await wsOutcome({ Cookie: cookie }), 'rejected');
  assert.equal(await wsOutcome({ Origin: baseUrl }), 'rejected');
  assert.equal(await wsOutcome({}, `?token=${UI_TOKEN}`), 'open');
  assert.equal(await wsOutcome({ 'X-Rig-Token': UI_TOKEN }), 'open');
});

test('agent environment never contains RIG_LAUNCH_KEY (inherit and minimal)', () => {
  const base = { ...process.env, RIG_LAUNCH_KEY: LAUNCH_KEY, Path: process.env.Path || process.env.PATH || '' };
  for (const policy of ['inherit', 'minimal']) {
    const env = buildChildEnv(base, { RIG_SERVER_URL: baseUrl }, ['RIG_LAUNCH_KEY'], { policy });
    const names = Object.keys(env).map((k) => k.toUpperCase());
    assert.equal(names.includes('RIG_LAUNCH_KEY'), false, `${policy} leaks RIG_LAUNCH_KEY`);
    assert.equal(Object.values(env).some((v) => String(v).includes(LAUNCH_KEY)), false);
  }
});

test('after a full turn neither the launch key nor a session id is in the DB, temp dir, project or turn config', async () => {
  await login();
  db.saveAppConfig({ providers: { agy: { enabled: false }, claude: { enabled: true }, codex: { enabled: true } } });
  const projDir = path.join(tempDir, 'proj-b5');
  fs.mkdirSync(projDir, { recursive: true });
  const team = saveTeam({
    id: 'b5team',
    name: 'B5',
    description: '',
    project_path: projDir,
    use_worktrees: false,
    seats: [{ id: 'b5team-lead', name: 'Lead', role: 'Lead', cli: 'claude', model: '', is_lead: true }],
  });
  const seen = [];
  orch.setProcessExecutorForTest(async (opts) => {
    seen.push({ env: JSON.stringify(opts.env || {}), cfg: fs.readFileSync(opts.mcpConfigPath, 'utf8') });
    return 'done';
  });
  await orch.enqueueSeatTurn(`${team.id}-lead`, 'hello', { projectId: '' });
  assert.equal(seen.length, 1);
  const secrets = [LAUNCH_KEY, ...sessionIds];
  assert.ok(sessionIds.size >= 1);
  for (const s of secrets) {
    assert.equal(seen[0].env.includes(s), false, 'turn env holds a UI secret');
    assert.equal(seen[0].cfg.includes(s), false, 'turn MCP config holds a UI secret');
    assert.deepEqual(filesContaining(tempDir, s), [], 'temp dir (DB, WAL, project) holds a UI secret');
    assert.deepEqual(filesContaining(REPO_ROOT, s), [], 'project folder holds a UI secret');
  }
});

test('index.html and locked.html: no inline script body, no inline event handler, no token meta tag', () => {
  for (const file of ['index.html', 'locked.html']) {
    const html = fs.readFileSync(path.join(PUBLIC_DIR, file), 'utf8');
    for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      assert.match(m[1], /\bsrc=/, `${file}: <script> without src`);
      assert.equal(m[2].trim(), '', `${file}: inline script body`);
    }
    assert.equal(/\son[a-z]+\s*=/i.test(html), false, `${file}: inline event handler attribute`);
    assert.equal(html.includes('rig-token'), false, `${file}: token meta tag`);
  }
  const index = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  const boot = index.indexOf('src="/js/theme-boot.js"');
  assert.ok(boot > 0 && boot < index.indexOf('</head>'), 'theme-boot.js is loaded in <head>');
  assert.equal(/<script[^>]*theme-boot\.js[^>]*\b(defer|async|type="module")/.test(index), false);
});

function runMainEntry(extraEnv) {
  const dir = fs.mkdtempSync(path.join(tempDir, 'banner-'));
  const env = {
    ...process.env,
    RIG_DB_PATH: path.join(dir, 'banner.sqlite'),
    LOCALAPPDATA: dir,
    PORT: '0',
    RIG_PARENT_PID: String(process.pid),
    RIG_LAUNCH_KEY: LAUNCH_KEY,
    ...extraEnv,
  };
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(REPO_ROOT, 'src', 'server', 'index.mjs')], {
      env,
      cwd: dir,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    const timer = setTimeout(() => child.kill(), 20000);
    child.stdout.on('data', (d) => {
      out += d;
      if (out.includes('Team-Bus API')) child.kill();
    });
    child.stderr.on('data', (d) => {
      out += d;
    });
    child.on('error', reject);
    child.on('exit', () => {
      clearTimeout(timer);
      resolve(out);
    });
  });
}

test('banner: web mode prints the launch URL; RIG_DESKTOP=1 never prints the key', async () => {
  const web = await runMainEntry({ RIG_DESKTOP: '' });
  assert.match(web, /Team-Bus API/);
  assert.match(web, new RegExp(`http://127\\.0\\.0\\.1:\\d+/\\?k=${LAUNCH_KEY}`));
  const desktop = await runMainEntry({ RIG_DESKTOP: '1' });
  assert.match(desktop, /Team-Bus API/);
  assert.equal(desktop.includes(LAUNCH_KEY), false);
});

test('api.js fetchJson: X-Rig-UI + same-origin credentials, error details, one redirect on 401', async () => {
  const calls = [];
  const assigned = [];
  const prevFetch = globalThis.fetch;
  const hadLocation = 'location' in globalThis;
  const prevLocation = globalThis.location;
  let next = { status: 409, body: { ok: false, error: 'Nested repository', code: 'nested_repo' } };
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, opts });
    const { status, body } = next;
    return { ok: status < 400, status, json: async () => body };
  };
  globalThis.location = { assign: (u) => assigned.push(u) };
  try {
    const { fetchJson } = await import('../src/public/js/api.js');
    const err = await fetchJson('/api/x', { method: 'POST', body: '{}' }).catch((e) => e);
    assert.equal(err.message, 'Nested repository');
    assert.equal(err.code, 'nested_repo');
    assert.equal(err.status, 409);
    assert.deepEqual(err.body, next.body);
    assert.equal(calls[0].opts.headers['X-Rig-UI'], '1');
    assert.equal(calls[0].opts.credentials, 'same-origin');
    assert.equal('X-Rig-Token' in calls[0].opts.headers, false);

    next = { status: 401, body: { ok: false, error: 'Unauthorized', code: 'unauthorized' } };
    await fetchJson('/api/a').catch(() => {});
    await fetchJson('/api/b').catch(() => {});
    assert.deepEqual(assigned, ['/'], 'navigates to / once');
  } finally {
    globalThis.fetch = prevFetch;
    if (hadLocation) globalThis.location = prevLocation;
    else delete globalThis.location;
  }
});

test('teams-service writes send X-Rig-UI and same-origin credentials, never a token header', async () => {
  const calls = [];
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true, status: 200, json: async () => ({ ok: true, team: { id: 't1', version: 4, seats: [] } }) };
  };
  try {
    const svc = await import('../src/public/js/teams-service.js');
    await svc.saveTeamMeta('t1', { name: 'N' }, 3);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.headers['X-Rig-UI'], '1');
    assert.equal('X-Rig-Token' in calls[0].opts.headers, false);
    assert.equal(calls[0].opts.credentials, 'same-origin');
  } finally {
    globalThis.fetch = prevFetch;
  }
  const api = await import('../src/public/js/api.js');
  assert.equal('getRigToken' in api, false, 'the token getter is gone');
});

test('config.js: the settings modal traps focus on open and releases it on every close path', () => {
  const src = fs.readFileSync(path.join(PUBLIC_DIR, 'js', 'config.js'), 'utf8');
  assert.match(src, /import \{ trapFocus \} from '\.\/focus-trap\.js';/);
  const open = src.slice(src.indexOf('export function openConfigModal('), src.indexOf('function closeConfigModal('));
  assert.match(open, /releaseConfigTrap = trapFocus\(modal, \{ onEscape: \(\) => closeConfigModal\(\{ revert: true \}\) \}\)/);
  const close = src.slice(src.indexOf('function closeConfigModal('), src.indexOf('async function saveConfigFromModal('));
  assert.match(close, /releaseConfigTrap = null;\s*release\?\.\(\);/);
  // Every path that hides the modal goes through closeConfigModal.
  assert.equal((src.match(/'configModal'\)\?\.classList\.add\('hidden'\)/g) || []).length, 1);
});

test('ws.js connects to /ws without a token query', () => {
  const src = fs.readFileSync(path.join(PUBLIC_DIR, 'js', 'ws.js'), 'utf8');
  assert.equal(/token=/.test(src), false);
  assert.match(src, /\/ws`\)/);
});
