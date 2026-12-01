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
 * Codex-shaped stream (use with cli 'codex'; the model arrives as `-m`):
 *   fake-codex-bigtool            thread.started, a 5 MB command_execution output (one JSON line), then an
 *                                 agent_message carrying an ask-user <rig-action>, turn.completed
 *   fake-codex-longline           thread.started, one JSON line of 9 MB (over the per-line limit), then an
 *                                 agent_message 'after the long line'
 *   fake-codex-nonjson            thread.started, a line that is not JSON, then an agent_message 'real answer'
 *   fake-codex-plain              plain text lines only, no JSON event at all
 *   fake-codex-utf8-split         one agent_message with `ğüşiöç 日本語 🙂`, written in two raw chunks split inside a character
 *   fake-codex-array-message      agent_message whose `content` is an array of text parts
 * Any cli (scenario also read from env FAKE_CLI_SCENARIO when no model argument is passed):
 *   fake-plain-denial-after-json  JSON init line, then the agy headless permission denial as plain stdout, exit 1
 *   fake-plain-fatal-after-json   JSON init line, then `fatal: ...` as plain stdout, exit 1, empty stderr
 * Usage streams (shaped like real recordings; one scenario per CLI, usable through the model argument or
 * FAKE_CLI_SCENARIO):
 *   fake-usage-claude             claude result line with usage (input 4, cache_creation 41068, cache_read 97760,
 *                                 output 1579) and total_cost_usd 0.0099811
 *   fake-usage-claude-fail        claude result line with is_error true, usage (10 / 0 / 0 / 5) and cost 0.001, exit 1
 *   fake-usage-codex              codex agent_message + turn.completed usage (input 116035, cached_input 103424, output 899)
 *   fake-usage-agy                agy init, two step_update events with usage and a result event with the total
 *                                 (input 16321, output 771, cache_read 11426)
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

const codexLine = (o) => JSON.stringify(o) + '\n';
const codexStart = () => codexLine({ type: 'thread.started', thread_id: 'fake-thread-1' });
const codexMessage = (text) => codexLine({ type: 'item.completed', item: { id: 'm', type: 'agent_message', text } });
const codexDone = () => codexLine({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
const codexCommand = (output) =>
  codexLine({ type: 'item.completed', item: { id: 'c', type: 'command_execution', command: 'Get-Content -Raw db.sqlite', aggregated_output: output, exit_code: 0 } });

const UTF8_PROBE = 'ğüşiöç 日本語 🙂';
// A function (hoisted), not a const: main() runs before this module body reaches the const lines.
function plainDenial() {
  return 'a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied';
}

function afterStdin(fn) {
  process.stdin.resume();
  process.stdin.on('end', fn);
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
  // `FAKE_CLI_SCENARIO` selects the scenario for CLIs whose model is not passed as an argument (agy).
  const model = argValue('--model') || argValue('-m') || process.env.FAKE_CLI_SCENARIO || '';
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
    case 'fake-usage-claude':
      afterStdin(() =>
        writeThenExit(
          process.stdout,
          JSON.stringify({
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: 'usage claude reply',
            total_cost_usd: 0.0099811,
            usage: {
              input_tokens: 4,
              cache_creation_input_tokens: 41068,
              cache_read_input_tokens: 97760,
              output_tokens: 1579,
              output_tokens_details: { thinking_tokens: 1025 },
            },
          }) + '\n',
          0
        )
      );
      return;
    case 'fake-usage-claude-fail':
      afterStdin(() =>
        writeThenExit(
          process.stdout,
          JSON.stringify({
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            result: 'usage claude failed',
            total_cost_usd: 0.001,
            usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 5 },
          }) + '\n',
          1
        )
      );
      return;
    case 'fake-usage-codex':
      afterStdin(() =>
        writeThenExit(
          process.stdout,
          codexStart() +
            codexMessage('usage codex reply') +
            codexLine({
              type: 'turn.completed',
              usage: {
                input_tokens: 116035,
                cached_input_tokens: 103424,
                cache_write_input_tokens: 0,
                output_tokens: 899,
                reasoning_output_tokens: 375,
              },
            }),
          0
        )
      );
      return;
    case 'fake-usage-agy': {
      const su = (index, usage) =>
        JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'fake-conv', step_index: index, state: 'DONE', step_type: 'agent_response', usage } }) + '\n';
      afterStdin(() =>
        writeThenExit(
          process.stdout,
          JSON.stringify({ event: 'init', conversation_id: 'fake-conv' }) + '\n' +
            su(1, { input_tokens: 13483, output_tokens: 698, thinking_tokens: 591, cache_read_tokens: 0, total_tokens: 14181 }) +
            su(3, { input_tokens: 2838, output_tokens: 73, thinking_tokens: 30, cache_read_tokens: 11426, total_tokens: 2911 }) +
            JSON.stringify({
              event: 'result',
              result: {
                conversation_id: 'fake-conv',
                status: 'SUCCESS',
                response: 'usage agy reply',
                usage: { input_tokens: 16321, output_tokens: 771, thinking_tokens: 621, cache_read_tokens: 11426, total_tokens: 17092 },
              },
            }) + '\n',
          0
        )
      );
      return;
    }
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
    case 'fake-codex-bigtool':
      afterStdin(() =>
        writeThenExit(
          process.stdout,
          codexStart() +
            codexCommand('0'.repeat(5 * 1024 * 1024)) +
            codexMessage('Finished.\n<rig-action>{"command":"ask-user","question":"Approve big?"}</rig-action>') +
            codexDone(),
          0
        )
      );
      return;
    case 'fake-codex-longline':
      afterStdin(() =>
        writeThenExit(
          process.stdout,
          codexStart() + codexCommand('1'.repeat(9 * 1024 * 1024)) + codexMessage('after the long line') + codexDone(),
          0
        )
      );
      return;
    case 'fake-codex-nonjson':
      afterStdin(() =>
        writeThenExit(process.stdout, codexStart() + 'this line is not json\n' + codexMessage('real answer') + codexDone(), 0)
      );
      return;
    case 'fake-codex-plain':
      afterStdin(() => writeThenExit(process.stdout, 'plain line one\nplain line two\n', 0));
      return;
    case 'fake-codex-utf8-split': {
      // One agent_message line with multi-byte text, written as two raw chunks that split the
      // 3-byte character U+65E5 after its first byte.
      afterStdin(() => {
        const whole = Buffer.from(codexStart() + codexMessage(UTF8_PROBE) + codexDone(), 'utf8');
        const cut = whole.indexOf(Buffer.from('日', 'utf8')) + 1;
        process.stdout.write(whole.subarray(0, cut), () => {
          setTimeout(() => writeThenExit(process.stdout, whole.subarray(cut), 0), 80);
        });
      });
      return;
    }
    case 'fake-codex-array-message':
      afterStdin(() =>
        writeThenExit(
          process.stdout,
          codexStart() +
            codexLine({
              type: 'item.completed',
              item: {
                id: 'm',
                type: 'agent_message',
                content: [{ type: 'output_text', text: 'part one, ' }, { type: 'image' }, { type: 'output_text', text: 'part two' }],
              },
            }) +
            codexDone(),
          0
        )
      );
      return;
    case 'fake-plain-denial-after-json':
      // A JSON init event, then the permission denial as plain stdout, exit 1, nothing on stderr.
      process.stdin.resume();
      process.stdin.on('error', () => {});
      writeThenExit(process.stdout, JSON.stringify({ event: 'init' }) + '\n' + plainDenial() + '\n', 1);
      return;
    case 'fake-plain-fatal-after-json':
      process.stdin.resume();
      process.stdin.on('error', () => {});
      writeThenExit(
        process.stdout,
        JSON.stringify({ type: 'system', subtype: 'init' }) + '\n' + 'fatal: the workspace volume is unavailable\n',
        1
      );
      return;
    case 'fake-stderr-auth':
      writeThenExit(process.stderr, 'Error: not logged in\n', 1);
      return;
    default:
      process.exit(0);
  }
}
