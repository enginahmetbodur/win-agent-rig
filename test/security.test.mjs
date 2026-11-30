import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-sec-test-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'test-token-0123456789abcdef0123456789';

const { createAppServer } = await import('../src/server/index.mjs');
const { db } = await import('../src/server/db.mjs');
const {
  safeStaticPath,
  assertSafeId,
  assertSafeModel,
  assertSafeSessionId,
  encryptSecret,
  decryptSecret,
} = await import('../src/server/security.mjs');
const {
  parseWindowsCmdShim,
  compareSemver,
  parseAgyModelsOutput,
  classifyAgyProbeResult,
  checkInstalledClisAsync,
} = await import('../src/server/cli-runner.mjs');

test('security suite (P0)', async (t) => {
  const app = createAppServer({ port: 0, token: process.env.RIG_BUS_TOKEN, ensureSeed: false });
  const port = await app.start();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await app.close();
    try {
      db.close();
    } catch {}
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  await t.test('no wildcard CORS and foreign Origin rejected on HTTP & OPTIONS', async () => {
    const preflight = await fetch(`${baseUrl}/api/teams`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(preflight.status, 403);
    assert.notEqual(preflight.headers.get('access-control-allow-origin'), '*');

    const foreignGet = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(foreignGet.status, 403);
    assert.notEqual(foreignGet.headers.get('access-control-allow-origin'), '*');

    const validOrigin = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: `http://localhost:${port}` },
    });
    assert.equal(validOrigin.status, 200);
    assert.equal(validOrigin.headers.get('access-control-allow-origin'), `http://localhost:${port}`);
  });

  await t.test('API auth enforcement and health gating', async () => {
    const unauthHealth = await fetch(`${baseUrl}/api/health`);
    assert.equal(unauthHealth.status, 200);
    const unauthJson = await unauthHealth.json();
    assert.deepEqual(unauthJson, { ok: true });

    const unauthTeams = await fetch(`${baseUrl}/api/teams`);
    assert.equal(unauthTeams.status, 401);

    const wrongToken = await fetch(`${baseUrl}/api/teams`, {
      headers: { 'X-Rig-Token': 'wrong-token' },
    });
    assert.equal(wrongToken.status, 401);

    const authTeams = await fetch(`${baseUrl}/api/teams`, {
      headers: { 'X-Rig-Token': process.env.RIG_BUS_TOKEN },
    });
    assert.equal(authTeams.status, 200);

    const authHealth = await fetch(`${baseUrl}/api/health`, {
      headers: { Authorization: `Bearer ${process.env.RIG_BUS_TOKEN}` },
    });
    assert.equal(authHealth.status, 200);
    const fullHealth = await authHealth.json();
    assert.equal(fullHealth.ok, true);
    assert.ok(fullHealth.clis);
  });

  await t.test('WebSocket requires valid token and allowed origin', async () => {
    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
          ws.on('open', () => {
            ws.close();
            resolve();
          });
          ws.on('error', reject);
        })
    );

    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          const ws = new WebSocket(
            `ws://127.0.0.1:${port}/ws?token=${process.env.RIG_BUS_TOKEN}`,
            { headers: { Origin: 'https://evil.example' } }
          );
          ws.on('open', () => {
            ws.close();
            resolve();
          });
          ws.on('error', reject);
        })
    );

    await new Promise((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/ws?token=${process.env.RIG_BUS_TOKEN}`,
        { headers: { Origin: `http://127.0.0.1:${port}` } }
      );
      ws.on('open', () => {
        ws.close();
        resolve();
      });
      ws.on('error', reject);
    });
  });

  await t.test('static file traversal & sibling prefix bypass blocked', async () => {
    const publicDir = path.resolve('src/public');
    assert.equal(safeStaticPath(publicDir, '/../public-bak/secret.txt'), null);
    assert.equal(safeStaticPath(publicDir, '/../../package.json'), null);
    assert.equal(safeStaticPath(publicDir, '/%2e%2e/server/index.mjs'), null);
    assert.ok(safeStaticPath(publicDir, '/index.html'));

    const rawRes = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/../package.json',
          method: 'GET',
        },
        (res) => resolve(res.statusCode)
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(rawRes, 403);
  });

  await t.test('index.html is not served without a session: locked page, no token, no-store, CSP', async () => {
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.match(res.headers.get('content-security-policy') || '', /script-src 'self'/);
    const html = await res.text();
    assert.equal(html.includes(process.env.RIG_BUS_TOKEN), false);
    assert.equal(html.includes('rig-token'), false);
    const source = fs.readFileSync(new URL('../src/public/index.html', import.meta.url), 'utf8');
    assert.equal(source.includes('rig-token'), false, 'the token meta tag is gone from index.html');
  });

  await t.test('request body exceeding 2MB returns 413', async () => {
    const huge = JSON.stringify({ data: 'x'.repeat(2 * 1024 * 1024 + 512) });
    const res = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Rig-Token': process.env.RIG_BUS_TOKEN,
      },
      body: huge,
    });
    assert.equal(res.status, 413);
  });

  await t.test('NVIDIA key encrypted at rest and test-provider SSRF key exfil blocked', async () => {
    const enc = encryptSecret('nvapi-super-secret-123');
    assert.ok(enc.startsWith('enc:v1:'));
    assert.notEqual(enc, 'nvapi-super-secret-123');
    assert.equal(decryptSecret(enc), 'nvapi-super-secret-123');

    const saveRes = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Rig-Token': process.env.RIG_BUS_TOKEN,
      },
      body: JSON.stringify({
        providers: {
          nvidia: {
            enabled: true,
            endpoint: 'https://integrate.api.nvidia.com/v1',
            api_key: 'nvapi-secret-key-999',
          },
        },
      }),
    });
    assert.equal(saveRes.status, 200);
    const saveJson = await saveRes.json();
    assert.equal(saveJson.config.providers.nvidia.api_key, undefined);
    assert.equal(saveJson.config.providers.nvidia.api_key_set, true);

    const row = db.prepare(`SELECT value_json FROM app_config WHERE key = 'main'`).get();
    assert.ok(!row.value_json.includes('nvapi-secret-key-999'));

    // Attacker tries to exfiltrate stored key by changing endpoint without re-entering api_key
    const exfilRes = await fetch(`${baseUrl}/api/config/test-provider`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Rig-Token': process.env.RIG_BUS_TOKEN,
      },
      body: JSON.stringify({
        provider: 'nvidia',
        endpoint: 'https://attacker.example.com/v1',
      }),
    });
    assert.equal(exfilRes.status, 400);
    const exfilJson = await exfilRes.json();
    assert.match(exfilJson.error, /Endpoint changed/i);
  });

  await t.test('command-injection ID/model/session validators and API ID guard', async () => {
    assert.throws(() => assertSafeModel('$(Start-Process calc)'));
    assert.throws(() => assertSafeModel('o4-mini" && calc'));
    assert.throws(() => assertSafeSessionId('abc"; calc'));
    assert.throws(() => assertSafeId('../escape', 'team_id'));
    assert.equal(assertSafeModel('qwen/qwen2.5-coder-32b-instruct'), 'qwen/qwen2.5-coder-32b-instruct');

    const badTeamRes = await fetch(`${baseUrl}/api/teams`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Rig-Token': process.env.RIG_BUS_TOKEN,
      },
      body: JSON.stringify({
        id: 'team-$(calc)',
        name: 'Bad Team',
        seats: [{ name: 'Lead', role: 'Lead', cli: 'claude', is_lead: true }],
      }),
    });
    assert.equal(badTeamRes.status, 400);
  });

  await t.test('parseWindowsCmdShim resolves npm .exe and node+.js shims without shell', () => {
    const shimDir = path.join(tempDir, 'shims');
    const claudeBinDir = path.join(shimDir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin');
    const codexBinDir = path.join(shimDir, 'node_modules', '@openai', 'codex', 'bin');
    fs.mkdirSync(claudeBinDir, { recursive: true });
    fs.mkdirSync(codexBinDir, { recursive: true });

    const claudeExe = path.join(claudeBinDir, 'claude.exe');
    const codexJs = path.join(codexBinDir, 'codex.js');
    fs.writeFileSync(claudeExe, '');
    fs.writeFileSync(codexJs, '');

    const claudeCmd = path.join(shimDir, 'claude.cmd');
    fs.writeFileSync(
      claudeCmd,
      `@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n`
    );
    const codexCmd = path.join(shimDir, 'codex.cmd');
    fs.writeFileSync(
      codexCmd,
      `@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n`
    );

    const parsedClaude = parseWindowsCmdShim(claudeCmd);
    assert.equal(parsedClaude.command, claudeExe);
    assert.deepEqual(parsedClaude.prefixArgs, []);

    const parsedCodex = parseWindowsCmdShim(codexCmd);
    assert.equal(parsedCodex.command, process.execPath);
    assert.deepEqual(parsedCodex.prefixArgs, [codexJs]);
  });

  await t.test('CLI helpers & POST /api/cli/action enforce auth and allowlists', async () => {
    assert.equal(compareSemver('2.1.331', '2.1.332'), -1);
    assert.equal(compareSemver('0.172.0', '0.172.0'), 0);
    assert.equal(compareSemver('2.2.0', '2.1.9'), 1);

    const parsedAgy = parseAgyModelsOutput(
      'Available models:\n  - gemini-4-neon-high\n  gemini-4-argon-high\n  claude-opus-5-5-high\n\nError: none'
    );
    assert.deepEqual(parsedAgy, [
      'gemini-4-neon-high',
      'gemini-4-argon-high',
      'claude-opus-5-5-high',
    ]);

    const unauthAction = await fetch(`${baseUrl}/api/cli/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cli: 'claude', action: 'login' }),
    });
    assert.equal(unauthAction.status, 401);

    const badCliAction = await fetch(`${baseUrl}/api/cli/action`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Rig-Token': process.env.RIG_BUS_TOKEN,
      },
      body: JSON.stringify({ cli: 'bash', action: 'login' }),
    });
    assert.equal(badCliAction.status, 400);

    const badVerbAction = await fetch(`${baseUrl}/api/cli/action`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Rig-Token': process.env.RIG_BUS_TOKEN,
      },
      body: JSON.stringify({ cli: 'claude', action: 'rm -rf' }),
    });
    assert.equal(badVerbAction.status, 400);

    const unauthStopTeam = await fetch(`${baseUrl}/api/teams/team-x/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(unauthStopTeam.status, 401);

    const unauthStopAll = await fetch(`${baseUrl}/api/system/stop-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(unauthStopAll.status, 401);

    const agyAuthOk = classifyAgyProbeResult({ models: ['gemini-4-argon-high'] });
    assert.equal(agyAuthOk.logged_in, true);
    const agyTimeoutWithCache = classifyAgyProbeResult({
      models: [],
      error: { killed: true, message: 'Command timed out' },
      cachedModels: ['gemini-4-argon-high'],
    });
    assert.equal(agyTimeoutWithCache.logged_in, true);
    const agyTimeoutNoCache = classifyAgyProbeResult({
      models: [],
      error: { killed: true, message: 'Command timed out' },
      cachedModels: [],
    });
    assert.equal(agyTimeoutNoCache.logged_in, null);
    const agyRealAuthErr = classifyAgyProbeResult({
      models: [],
      stderr: 'Error: not logged in. Please log in first.',
      cachedModels: ['gemini-4-argon-high'],
    });
    assert.equal(agyRealAuthErr.logged_in, false);

    const cliHealthDisabled = await checkInstalledClisAsync({
      providers: {
        agy: { enabled: true },
        claude: { enabled: false },
        codex: { enabled: true },
        ollama: { enabled: false },
        nvidia: { enabled: false },
      },
    });
    assert.equal(cliHealthDisabled.claude.enabled, false);
    assert.equal(cliHealthDisabled.ollama.enabled, false);
    assert.equal(cliHealthDisabled.ollama.logged_in, null);
    assert.equal(cliHealthDisabled.nvidia.enabled, false);
    assert.equal(cliHealthDisabled.nvidia.logged_in, null);
  });

  await t.test('POST /api/internal/shutdown enforces secret and triggers clean stop', async () => {
    let shutdownTriggered = false;
    const secApp = createAppServer({
      port: 0,
      token: process.env.RIG_BUS_TOKEN,
      ensureSeed: false,
      shutdownSecret: 'internal-secret-998877',
      onShutdownRequested: () => {
        shutdownTriggered = true;
      },
    });
    const secPort = await secApp.start();
    const secUrl = `http://127.0.0.1:${secPort}`;
    try {
      const noSecretRes = await fetch(`${secUrl}/api/internal/shutdown`, { method: 'POST' });
      assert.equal(noSecretRes.status, 403);

      const badSecretRes = await fetch(`${secUrl}/api/internal/shutdown`, {
        method: 'POST',
        headers: { 'X-Rig-Shutdown-Secret': 'wrong-secret' },
      });
      assert.equal(badSecretRes.status, 403);
      assert.equal(shutdownTriggered, false);

      const okRes = await fetch(`${secUrl}/api/internal/shutdown`, {
        method: 'POST',
        headers: { 'X-Rig-Shutdown-Secret': 'internal-secret-998877' },
      });
      assert.equal(okRes.status, 200);
      const okJson = await okRes.json();
      assert.equal(okJson.ok, true);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(shutdownTriggered, true);
    } finally {
      await secApp.close();
    }
  });
});
