import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b1-http-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'test-token-b1-http-0123456789abcdef';

const { createAppServer, contentTypeFor } = await import('../src/server/index.mjs');
const { db } = await import('../src/server/db.mjs');

function rawRequest(port, text) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    let data = '';
    sock.setEncoding('utf8');
    sock.on('data', (c) => {
      data += c;
    });
    sock.on('end', () => resolve(data));
    sock.on('close', () => resolve(data));
    sock.on('error', reject);
    sock.setTimeout(3000, () => {
      sock.destroy();
      resolve(data);
    });
    sock.write(text);
  });
}

const INDEX_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/server/index.mjs');

// Runs the server main entry in a child process with a temp database; killed after 15 s.
function runMainEntry(extraEnv) {
  return new Promise((resolve) => {
    const env = { ...process.env, RIG_BUS_TOKEN: process.env.RIG_BUS_TOKEN, ...extraEnv };
    delete env.RIG_PARENT_PID;
    const child = spawn(process.execPath, [INDEX_PATH], { env, windowsHide: true });
    let output = '';
    child.stdout.on('data', (c) => (output += c));
    child.stderr.on('data', (c) => (output += c));
    const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

function listenOnFreePort() {
  return new Promise((resolve, reject) => {
    const blocker = net.createServer();
    blocker.once('error', reject);
    blocker.listen(0, '127.0.0.1', () => resolve(blocker));
  });
}

test('B1 HTTP hardening', async (t) => {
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

  await t.test('malformed Host header returns 4xx and server stays up', async () => {
    const response = await rawRequest(
      port,
      'GET /api/health HTTP/1.1\r\nHost: [::\r\nConnection: close\r\n\r\n'
    );
    const statusLine = response.split('\r\n')[0];
    const match = /^HTTP\/1\.1 (\d{3})/.exec(statusLine);
    assert.ok(match, `expected an HTTP status line, got: ${JSON.stringify(statusLine)}`);
    const status = Number(match[1]);
    assert.ok(status >= 400 && status < 500, `expected 4xx, got ${status}`);

    const health = await fetch(`${baseUrl}/api/health`);
    assert.equal(health.status, 200);
  });

  await t.test('oversized ws frame closes socket, server survives', async () => {
    const closeCode = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${process.env.RIG_BUS_TOKEN}`, {
        headers: { Origin: `http://127.0.0.1:${port}` },
      });
      const timer = setTimeout(() => {
        try {
          ws.terminate();
        } catch {}
        reject(new Error('socket was not closed after an oversized frame'));
      }, 5000);
      ws.on('open', () => {
        ws.send(Buffer.alloc((1 << 20) + 1024, 0x61));
      });
      ws.on('close', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      ws.on('error', () => {});
    });
    assert.equal(closeCode, 1009);

    const health = await fetch(`${baseUrl}/api/health`);
    assert.equal(health.status, 200);
  });

  await t.test('start() rejects when port busy', async () => {
    const blocker = await listenOnFreePort();
    const busyPort = blocker.address().port;
    const busyApp = createAppServer({
      port: busyPort,
      token: process.env.RIG_BUS_TOKEN,
      ensureSeed: false,
    });
    try {
      await assert.rejects(busyApp.start(), (err) => err?.code === 'EADDRINUSE');
      // The main entry retries once on port 0 after EADDRINUSE; the same app must be able to.
      const retryPort = await busyApp.start(0);
      assert.ok(Number.isInteger(retryPort) && retryPort > 0 && retryPort !== busyPort);
      const health = await fetch(`http://127.0.0.1:${retryPort}/api/health`);
      assert.equal(health.status, 200);
    } finally {
      await busyApp.close();
      await new Promise((r) => blocker.close(r));
    }
  });

  await t.test('main entry exits 3 when another live instance owns the database', async () => {
    const childDb = path.join(tempDir, 'owned.sqlite');
    // The test process itself is the live "other instance".
    fs.writeFileSync(
      `${path.resolve(childDb)}.lock`,
      JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() })
    );
    const { code, output } = await runMainEntry({ RIG_DB_PATH: childDb });
    assert.equal(code, 3, output);
    assert.match(output, new RegExp(`pid ${process.pid}`));
  });

  await t.test('main entry exits 2 when an explicit PORT is busy', async () => {
    const blocker = await listenOnFreePort();
    try {
      const childDb = path.join(tempDir, 'busy-port.sqlite');
      const { code, output } = await runMainEntry({
        RIG_DB_PATH: childDb,
        PORT: String(blocker.address().port),
      });
      assert.equal(code, 2, output);
      assert.ok(!fs.existsSync(`${path.resolve(childDb)}.lock`), 'instance lock must be released');
    } finally {
      await new Promise((r) => blocker.close(r));
    }
  });

  await t.test('woff2 is served as font/woff2', () => {
    assert.equal(contentTypeFor('.woff2'), 'font/woff2');
    assert.equal(contentTypeFor('.WOFF2'), 'font/woff2');
    assert.equal(contentTypeFor('.js'), 'application/javascript; charset=utf-8');
    assert.equal(contentTypeFor('.unknown'), 'text/plain; charset=utf-8');
  });
});
