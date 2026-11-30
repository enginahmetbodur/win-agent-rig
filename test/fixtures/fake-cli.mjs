#!/usr/bin/env node
/**
 * Fake agent CLI for the real-executor tests. Behaviour is selected by the `--model` value:
 *   fake-ok                       one valid claude stream-json result line, exit 0
 *   fake-exit-early               exit 1 immediately, never reads stdin
 *   fake-hang                     reads stdin, never exits
 *   fake-grandchild-holds-stdout  prints a valid result, spawns a detached grandchild that inherits
 *                                 stdout/stderr and sleeps 30 s, then exits 0 itself. The grandchild
 *                                 pid is written to `fake-cli-grandchild.pid` in the cwd.
 *   fake-json-please-login        stream-json result whose text contains "please log in", exit 0
 *   fake-stderr-auth              writes "not logged in" to stderr, exit 1
 * No `--model` (failover attempts) or an unknown model: prints nothing, exit 0.
 * Every invocation appends one JSON line `{model, argv}` to `fake-cli-calls.log` in the cwd.
 * Internal: `--grandchild` sleeps 30 s and exits.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);

if (argv.includes('--grandchild')) {
  setTimeout(() => process.exit(0), 30_000);
} else {
  main();
}

function argValue(name) {
  const idx = argv.indexOf(name);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : '';
}

function resultLine(text) {
  return (
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: text,
    }) + '\n'
  );
}

function writeThenExit(stream, text, code) {
  stream.write(text, () => process.exit(code));
}

function main() {
  const model = argValue('--model');
  try {
    fs.appendFileSync(
      path.join(process.cwd(), 'fake-cli-calls.log'),
      JSON.stringify({ model, argv }) + '\n',
      'utf8'
    );
  } catch {}

  switch (model) {
    case 'fake-ok':
      process.stdin.resume();
      process.stdin.on('end', () => writeThenExit(process.stdout, resultLine('fake ok response'), 0));
      return;
    case 'fake-exit-early':
      process.exit(1);
      return;
    case 'fake-hang':
      process.stdin.resume();
      setInterval(() => {}, 1 << 30);
      return;
    case 'fake-grandchild-holds-stdout': {
      const self = fileURLToPath(import.meta.url);
      const gc = spawn(process.execPath, [self, '--grandchild'], {
        detached: true,
        stdio: ['ignore', 'inherit', 'inherit'],
        windowsHide: true,
      });
      try {
        fs.writeFileSync(path.join(process.cwd(), 'fake-cli-grandchild.pid'), String(gc.pid), 'utf8');
      } catch {}
      gc.unref();
      writeThenExit(process.stdout, resultLine('grandchild parent done'), 0);
      return;
    }
    case 'fake-json-please-login':
      process.stdin.resume();
      process.stdin.on('end', () =>
        writeThenExit(
          process.stdout,
          resultLine('The README now tells users to please log in before running the tool.'),
          0
        )
      );
      return;
    case 'fake-stderr-auth':
      writeThenExit(process.stderr, 'Error: not logged in\n', 1);
      return;
    default:
      process.exit(0);
  }
}
