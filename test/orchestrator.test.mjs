import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-orch-test-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'orch-test-token-0123456789';

const { createAppServer } = await import('../src/server/index.mjs');
const { db, getSeatById, getTaskById, saveAppConfig, updateSeatState } = await import('../src/server/db.mjs');
const {
  enqueueSeatTurn,
  stopSeatProcess,
  processBusCommand,
  buildHttpMessages,
  buildFailoverHandoffPrompt,
  notifyTeamRosterChanged,
  setProcessExecutorForTest,
  isValidRealModel,
  isCliErrorOutput,
} = await import('../src/server/orchestrator.mjs');
const {
  ensureGitExclude,
  prepareTeamWorkspaces,
  cleanupSeatWorktree,
  getGitStatusSummary,
  buildSeatConstitution,
} = await import('../src/server/workspace.mjs');

// Safety net: the temp dir goes even when the test fails before its own cleanup is registered.
test.after(() => {
  try {
    db.close();
  } catch {}
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('orchestrator P1 lifecycle, timeouts, and worktree hygiene', async (t) => {
  const app = createAppServer({ port: 0, token: process.env.RIG_BUS_TOKEN, ensureSeed: false });
  const port = await app.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = {
    'Content-Type': 'application/json',
    'X-Rig-Token': process.env.RIG_BUS_TOKEN,
  };

  t.after(async () => {
    setProcessExecutorForTest(null);
    await app.close();
    try {
      db.close();
    } catch {}
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const projDir = path.join(tempDir, 'git-repo');
  fs.mkdirSync(projDir, { recursive: true });
  execFileSync('git', ['init'], { cwd: projDir, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projDir, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: projDir, stdio: 'ignore', windowsHide: true });
  fs.writeFileSync(path.join(projDir, 'README.md'), '# Demo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: projDir, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: projDir, stdio: 'ignore', windowsHide: true });

  await fetch(`${baseUrl}/api/teams`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      id: 'team-p1',
      name: 'P1 Squad',
      project_path: projDir,
      use_worktrees: true,
      seats: [
        { id: 'seat-lead-p1', name: 'Lead', role: 'Lead', cli: 'agy', model: 'gemini-4-argon-high', is_lead: true },
        { id: 'seat-w1-p1', name: 'Worker1', role: 'Dev', cli: 'codex', model: 'o4-mini', is_lead: false },
        { id: 'seat-w2-p1', name: 'Worker2', role: 'QA', cli: 'claude', model: 'claude-opus-5-5', is_lead: false },
      ],
    }),
  });

  await fetch(`${baseUrl}/api/saved-projects`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      id: 'proj-p1',
      name: 'P1 Proj',
      project_path: projDir,
      team_id: 'team-p1',
      use_worktrees: true,
    }),
  });

  await t.test('stopSeatProcess cancels turn without triggering SESSION_RECOVERY, FAILOVER, or auto_reroute', async () => {
    const calls = [];
    let abortStartedResolve;
    const abortStarted = new Promise((r) => (abortStartedResolve = r));

    setProcessExecutorForTest(async ({ seat, cliToRun, signal }) => {
      calls.push({ seatId: seat.id, cliToRun });
      abortStartedResolve();
      return await new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve(''), { once: true });
      });
    });

    const p1 = enqueueSeatTurn('seat-w1-p1', 'Run long task 1', { projectId: 'proj-p1' });
    const p2 = enqueueSeatTurn('seat-w1-p1', 'Queued task 2', { projectId: 'proj-p1' });

    await abortStarted;
    const stopped = stopSeatProcess('seat-w1-p1', 'proj-p1');
    assert.equal(stopped, true);
    await Promise.all([p1, p2]);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].seatId, 'seat-w1-p1');
    const seatAfter = getSeatById('seat-w1-p1', 'proj-p1');
    assert.equal(seatAfter.status, 'IDLE');
    assert.equal(seatAfter.current_action, 'Stopped by user');
    setProcessExecutorForTest(null);
  });

  await t.test('turn timeout aborts hung execution and does not deadlock queue', async () => {
    saveAppConfig({
      failover: { enabled: false, auto_reroute: false, turn_timeout_ms: 10000 },
    });
    // Temporarily verify abort signal behavior with fast timeout override via config table
    const row = db.prepare(`SELECT value_json FROM app_config WHERE key = 'main'`).get();
    const cfg = JSON.parse(row.value_json);
    cfg.failover.turn_timeout_ms = 80;
    db.prepare(`UPDATE app_config SET value_json = ? WHERE key = 'main'`).run(JSON.stringify(cfg));

    let attemptCount = 0;
    setProcessExecutorForTest(async ({ signal }) => {
      attemptCount++;
      if (attemptCount === 1) {
        return await new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve(''), { once: true });
        });
      }
      return 'Recovered on next turn';
    });

    await enqueueSeatTurn('seat-lead-p1', 'Hang forever', { projectId: 'proj-p1' });
    const afterTimeout = getSeatById('seat-lead-p1', 'proj-p1');
    assert.equal(afterTimeout.status, 'ERROR');

    // Queue remains functional for subsequent turn
    await enqueueSeatTurn('seat-lead-p1', 'Next turn', { projectId: 'proj-p1' });
    const afterRecovery = getSeatById('seat-lead-p1', 'proj-p1');
    assert.equal(afterRecovery.status, 'IDLE');
    assert.equal(attemptCount, 2);

    setProcessExecutorForTest(null);
    saveAppConfig({ failover: { enabled: true, auto_reroute: true, turn_timeout_ms: 600000 } });
  });

  await t.test('ensureGitExclude is idempotent, worktrees stay clean, and cleanupSeatWorktree guards paths', () => {
    assert.equal(ensureGitExclude(projDir), true);
    assert.equal(ensureGitExclude(projDir), true);

    const excludePath = path.join(projDir, '.git', 'info', 'exclude');
    const excludeLines = fs
      .readFileSync(excludePath, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim() === '.rig-worktrees/' || l.trim() === '.rig-seats/');
    assert.equal(excludeLines.length, 2);

    const teamObj = { id: 'team-p1', name: 'P1 Squad', project_path: projDir, use_worktrees: true };
    const seatsObj = [
      { id: 'seat-lead-p1', name: 'Lead', role: 'Lead', cli: 'agy', is_lead: true, worktree_path: projDir },
      { id: 'seat-w1-p1', name: 'Worker1', role: 'Dev', cli: 'codex', is_lead: false, worktree_path: projDir },
    ];
    const ws = prepareTeamWorkspaces(teamObj, seatsObj, { projectId: 'proj-p1' });
    const workerWt = ws.find((w) => w.seat_id === 'seat-w1-p1').worktree_path;

    // Tracked-file pollution fix: CLAUDE.md/AGENTS.md/GEMINI.md/.mcp.json must NOT be written in worktree root
    assert.equal(fs.existsSync(path.join(workerWt, 'CLAUDE.md')), false);
    assert.equal(fs.existsSync(path.join(workerWt, 'AGENTS.md')), false);
    assert.equal(fs.existsSync(path.join(workerWt, 'GEMINI.md')), false);
    assert.equal(fs.existsSync(path.join(workerWt, '.mcp.json')), false);

    // Git status on both root repo and worker worktree must remain clean
    assert.deepEqual(getGitStatusSummary(projDir), []);
    assert.deepEqual(getGitStatusSummary(workerWt), []);

    // Safety guard: cleanupSeatWorktree refuses paths outside .rig-worktrees
    assert.equal(cleanupSeatWorktree(projDir, projDir), false);
    assert.equal(cleanupSeatWorktree(projDir, path.dirname(projDir)), false);
    assert.equal(cleanupSeatWorktree(projDir, workerWt), true);
    assert.equal(fs.existsSync(workerWt), false);

    // Later subtests run worker turns; a worker without its worktree now fails the turn (S6), so
    // give it the worktree back (same path, branch kept).
    const again = prepareTeamWorkspaces(teamObj, seatsObj, { projectId: 'proj-p1' });
    assert.equal(again.find((w) => w.seat_id === 'seat-w1-p1').worktree_path, workerWt);
  });

  await t.test('no hardcoded user-home paths remain in server, mcp, bin, or desktop sources', () => {
    const serverFiles = [
      'src/server/db.mjs',
      'src/server/index.mjs',
      'src/server/orchestrator.mjs',
      'src/server/workspace.mjs',
      'src/server/security.mjs',
      'src/server/cli-runner.mjs',
      'src/mcp/team-bus-mcp.mjs',
      'bin/rig-bus.mjs',
      'src-tauri/src/main.rs',
    ];
    const userHomePattern = /[A-Za-z]:\\Users\\[^\\/\r\n]+\\|\/Users\/[^\/\r\n]+\/|\/home\/[^\/\r\n]+\//;
    for (const rel of serverFiles) {
      const text = fs.readFileSync(path.resolve(rel), 'utf8');
      assert.equal(userHomePattern.test(text), false, `Found hardcoded user-home path in ${rel}`);
    }
  });

  await t.test('P2 bus role guards, missing from_seat_id rejection, and self-assignment rejection', async () => {
    await assert.rejects(
      () =>
        processBusCommand({
          command: 'assign-task',
          team_id: 'team-p1',
          project_id: 'proj-p1',
          to_seat_id: 'seat-w1-p1',
          title: 'No sender',
        }),
      (err) => err.statusCode === 403
    );

    await assert.rejects(
      () =>
        processBusCommand({
          command: 'assign-task',
          team_id: 'team-p1',
          project_id: 'proj-p1',
          from_seat_id: 'seat-w1-p1',
          to_seat_id: 'seat-w2-p1',
          title: 'Worker trying to assign',
        }),
      (err) => err.statusCode === 403
    );

    await assert.rejects(
      () =>
        processBusCommand({
          command: 'ask-manager',
          team_id: 'team-p1',
          project_id: 'proj-p1',
          from_seat_id: 'seat-lead-p1',
          question: 'Lead asking manager',
        }),
      (err) => err.statusCode === 403
    );

    await assert.rejects(
      () =>
        processBusCommand({
          command: 'assign-task',
          team_id: 'team-p1',
          project_id: 'proj-p1',
          from_seat_id: 'seat-lead-p1',
          to_seat_id: 'seat-lead-p1',
          title: 'Self assign',
        }),
      (err) => err.statusCode === 400
    );
  });

  await t.test('P2 loop circuit breaker stops ping-pong at max_task_hops and safely escapes quotes/newlines', async () => {
    saveAppConfig({ failover: { max_task_hops: 3 } });
    const enqueuedPrompts = [];
    setProcessExecutorForTest(async ({ promptToSend }) => {
      enqueuedPrompts.push(promptToSend);
      return 'OK';
    });

    const assigned = await processBusCommand({
      command: 'assign-task',
      team_id: 'team-p1',
      project_id: 'proj-p1',
      from_seat_id: 'seat-lead-p1',
      to_seat_id: 'seat-w1-p1',
      title: 'Loop test task',
      description: 'Test loop breaker',
    });
    const tId = assigned.task.id;

    // Hop 1: worker asks manager with tricky quotes/newlines
    const q1 = await processBusCommand({
      command: 'ask-manager',
      team_id: 'team-p1',
      project_id: 'proj-p1',
      from_seat_id: 'seat-w1-p1',
      task_id: tId,
      question: 'Line 1 "quoted"\nLine 2 \\ backslash?',
      context: 'Ctx "a"\n"b"',
    });
    assert.equal(q1.question.status, 'PENDING_MANAGER');
    // Wait a tick for Lead turn prompt to be captured
    await new Promise((r) => setTimeout(r, 30));
    const leadPrompt = enqueuedPrompts[enqueuedPrompts.length - 1];
    const match = leadPrompt.match(/<rig-action>\s*(\{[\s\S]*?\})\s*<\/rig-action>/g);
    assert.ok(match && match.length >= 2);
    // Must parse cleanly as JSON even with quotes and newlines
    const secondJson = match[1].replace(/<\/?rig-action>/g, '').trim();
    assert.doesNotThrow(() => JSON.parse(secondJson));

    // Hop 2: manager answers
    const countBeforeAnswer = enqueuedPrompts.length;
    await processBusCommand({
      command: 'answer-agent',
      team_id: 'team-p1',
      project_id: 'proj-p1',
      from_seat_id: 'seat-lead-p1',
      question_id: q1.question.id,
      answer: 'Try option A',
    });
    // The answer starts the worker's resume turn. Wait for it, so that it is not counted as a
    // turn started by the breaker below (on a slow machine it used to start during that wait).
    for (let i = 0; i < 200 && enqueuedPrompts.length === countBeforeAnswer; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(enqueuedPrompts.length, countBeforeAnswer + 1);

    // Hop 3: worker asks again -> hits max_task_hops (3) and triggers circuit breaker!
    const countBeforeBreaker = enqueuedPrompts.length;
    const breakerRes = await processBusCommand({
      command: 'ask-manager',
      team_id: 'team-p1',
      project_id: 'proj-p1',
      from_seat_id: 'seat-w1-p1',
      task_id: tId,
      question: 'Still stuck?',
    });
    assert.equal(breakerRes.circuit_breaker_triggered, true);
    assert.equal(breakerRes.question.status, 'ESCALATED_TO_USER');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(enqueuedPrompts.length, countBeforeBreaker); // No new agent turn enqueued!
    assert.equal(getTaskById(tId).status, 'BLOCKED_MANAGER');

    setProcessExecutorForTest(null);
    saveAppConfig({ failover: { max_task_hops: 8 } });
  });

  await t.test('P2 failover preserves primary seat.model/session_id and respects allow_http_failover', async () => {
    // Enable ollama & agy, disable claude/codex/nvidia, and test allow_http_failover: false
    saveAppConfig({
      providers: {
        agy: { enabled: true },
        claude: { enabled: false },
        codex: { enabled: false },
        ollama: { enabled: true },
        nvidia: { enabled: false },
      },
      failover: { enabled: true, auto_reroute: false, allow_http_failover: false },
    });

    const attemptedClis = [];
    setProcessExecutorForTest(async ({ cliToRun }) => {
      attemptedClis.push(cliToRun);
      throw new Error('agy down');
    });

    // Lead has cli='agy', model='gemini-4-argon-high'; should NOT failover to ollama when allow_http_failover is false
    await enqueueSeatTurn('seat-lead-p1', 'Test no HTTP failover', { projectId: 'proj-p1' });
    assert.ok(!attemptedClis.includes('ollama'));
    assert.ok(attemptedClis.length >= 1 && attemptedClis.every((c) => c === 'agy'));

    // Now test CLI-to-CLI failover preserving primary seat.model & session_id
    saveAppConfig({
      providers: {
        agy: { enabled: true },
        claude: { enabled: true },
        codex: { enabled: false },
        ollama: { enabled: false },
      },
      failover: { enabled: true, auto_reroute: false, allow_http_failover: false },
    });

    let sawIsFailover = false;
    setProcessExecutorForTest(async ({ cliToRun, isFailover }) => {
      if (cliToRun === 'agy') throw new Error('agy failed');
      sawIsFailover = isFailover;
      return 'Handled by claude failover';
    });

    await enqueueSeatTurn('seat-lead-p1', 'Test CLI failover', { projectId: 'proj-p1' });
    assert.equal(sawIsFailover, true);
    const leadAfter = getSeatById('seat-lead-p1', 'proj-p1');
    assert.equal(leadAfter.model, 'gemini-4-argon-high');
    assert.equal(leadAfter.has_session, false);

    setProcessExecutorForTest(null);
    saveAppConfig({
      providers: {
        agy: { enabled: true },
        claude: { enabled: true },
        codex: { enabled: true },
        ollama: { enabled: false },
        nvidia: { enabled: false },
      },
      failover: { enabled: true, auto_reroute: true, allow_http_failover: false },
    });
  });

  await t.test('P2 buildHttpMessages includes system constitution + history, and constitution matches CLI', () => {
    const teamObj = { id: 'team-p1', name: 'P1 Squad', project_path: projDir, use_worktrees: false };
    const claudeConst = buildSeatConstitution(teamObj, { id: 's1', name: 'A', role: 'Lead', cli: 'claude', is_lead: true }, []);
    const codexConst = buildSeatConstitution(teamObj, { id: 's2', name: 'B', role: 'Dev', cli: 'codex', is_lead: false }, []);
    const ollamaConst = buildSeatConstitution(teamObj, { id: 's3', name: 'C', role: 'Dev', cli: 'ollama', is_lead: false }, []);

    assert.match(claudeConst, /MCP tools/i);
    assert.doesNotMatch(codexConst, /MCP tools/i);
    assert.match(claudeConst, /rig-bus/i);
    // codex filters the environment of its shell commands: no rig-bus helper, only <rig-action> blocks.
    assert.doesNotMatch(codexConst, /rig-bus/i);
    assert.match(codexConst, /<rig-action>/);
    assert.doesNotMatch(ollamaConst, /rig-bus|MCP tools/i);

    const leadSeat = getSeatById('seat-lead-p1', 'proj-p1');
    const msgs = buildHttpMessages({
      teamId: 'team-p1',
      projectId: 'proj-p1',
      seat: leadSeat,
      constitution: 'SYSTEM_CONST',
      promptText: 'Current user goal',
      isFailover: true,
    });
    assert.equal(msgs[0].role, 'system');
    assert.match(msgs[0].content, /SYSTEM_CONST/);
    assert.match(msgs[0].content, /FAILOVER NOTICE/);
    assert.equal(msgs[msgs.length - 1].role, 'user');
    assert.equal(msgs[msgs.length - 1].content, 'Current user goal');
  });

  await t.test('P2 chat routes single open escalation cleanly and does not blanket-close multiple escalations', async () => {
    setProcessExecutorForTest(async () => 'Ack');

    // Clear previous questions in proj-p1
    db.prepare(`DELETE FROM questions WHERE project_id = 'proj-p1'`).run();

    // Case 1: Single open escalation -> routed to handleUserQuestionAnswer
    const esc1 = await processBusCommand({
      command: 'escalate-user',
      team_id: 'team-p1',
      project_id: 'proj-p1',
      from_seat_id: 'seat-lead-p1',
      question: 'Single escalation?',
    });
    const chat1 = await fetch(`${baseUrl}/api/teams/team-p1/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ project_id: 'proj-p1', message: 'Use Postgres' }),
    });
    const chat1Json = await chat1.json();
    assert.equal(chat1.status, 200);
    assert.equal(chat1Json.routed_to_escalation, esc1.question.id);

    // Case 2: Two open escalations -> generic chat must NOT close both!
    const escA = await processBusCommand({
      command: 'escalate-user',
      team_id: 'team-p1',
      project_id: 'proj-p1',
      from_seat_id: 'seat-lead-p1',
      question: 'Question A?',
    });
    const escB = await processBusCommand({
      command: 'escalate-user',
      team_id: 'team-p1',
      project_id: 'proj-p1',
      from_seat_id: 'seat-lead-p1',
      question: 'Question B?',
    });
    await fetch(`${baseUrl}/api/teams/team-p1/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ project_id: 'proj-p1', message: 'General status check' }),
    });

    const qStateRes = await fetch(`${baseUrl}/api/teams/team-p1/state?project_id=proj-p1`, { headers });
    const qState = await qStateRes.json();
    const openQs = qState.questions.filter((q) => q.status === 'ESCALATED_TO_USER');
    assert.equal(openQs.length, 2);
    assert.ok(openQs.some((q) => q.id === escA.question.id));
    assert.ok(openQs.some((q) => q.id === escB.question.id));

    // Case 3 (B8): a chat message to a worker that has exactly one open question of its own is that
    // question's answer; it goes to the worker (delivered_to), and the lead gets a project-scoped FYI.
    const workerCalls = [];
    setProcessExecutorForTest(async (opts) => {
      workerCalls.push({ seat: opts.seat.id, prompt: String(opts.promptToSend || '') });
      return 'Ack';
    });
    const direct = await processBusCommand({
      command: 'ask-user',
      team_id: 'team-p1',
      project_id: 'proj-p1',
      from_seat_id: 'seat-w1-p1',
      question: 'Direct worker question?',
    });
    const chat3 = await fetch(`${baseUrl}/api/teams/team-p1/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ project_id: 'proj-p1', target_seat_id: 'seat-w1-p1', message: 'Go with option B' }),
    });
    const chat3Json = await chat3.json();
    assert.equal(chat3.status, 200);
    assert.equal(chat3Json.routed_to_escalation, direct.question.id);
    assert.equal(chat3Json.delivered_to, 'seat-w1-p1');
    for (let i = 0; i < 50 && !workerCalls.length; i++) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(workerCalls.map((c) => c.seat), ['seat-w1-p1']);
    assert.ok(workerCalls[0].prompt.includes('Go with option B'));
    const fyi = db
      .prepare(`SELECT pending_fyi_notice FROM project_seat_states WHERE project_id = 'proj-p1' AND seat_id = 'seat-lead-p1'`)
      .get().pending_fyi_notice;
    assert.ok(fyi.includes(`(${direct.question.id}). Answer: "Go with option B"`), fyi);

    setProcessExecutorForTest(null);
  });

  await t.test('direct chat to worker seat emits direct USER reply while assign-task does not spam USER chat', async () => {
    db.prepare(`DELETE FROM questions WHERE project_id = 'proj-p1'`).run();
    db.prepare(`DELETE FROM messages WHERE project_id = 'proj-p1'`).run();

    setProcessExecutorForTest(async ({ seat }) => {
      if (seat.id === 'seat-w1-p1') {
        return 'Worker direct answer back to user.';
      }
      return 'OK';
    });

    const directRes = await fetch(`${baseUrl}/api/teams/team-p1/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        project_id: 'proj-p1',
        target_seat_id: 'seat-w1-p1',
        message: 'Check API latency please',
      }),
    });
    assert.equal(directRes.status, 200);
    await new Promise((r) => setTimeout(r, 60));

    const stAfterDirect = await fetch(`${baseUrl}/api/teams/team-p1/state?project_id=proj-p1`, {
      headers,
    }).then((r) => r.json());

    const directUserMsg = stAfterDirect.messages.find(
      (m) => m.sender_type === 'USER' && m.recipient_seat_id === 'seat-w1-p1'
    );
    const directWorkerReply = stAfterDirect.messages.find(
      (m) =>
        m.sender_type === 'SEAT' &&
        m.sender_seat_id === 'seat-w1-p1' &&
        m.recipient_type === 'USER' &&
        m.message_type === 'CHAT'
    );
    assert.ok(directUserMsg, 'USER -> Worker message should be recorded');
    assert.ok(directWorkerReply, 'Worker direct reply to USER should be recorded');
    assert.equal(directWorkerReply.content, 'Worker direct answer back to user.');

    setProcessExecutorForTest(null);
  });

  await t.test('OAuth/session error output is rejected and <synthetic> model never overwrites seat model', async () => {
    assert.equal(isValidRealModel('<synthetic>'), false);
    assert.equal(isValidRealModel('synthetic'), false);
    assert.equal(isValidRealModel(''), false);
    assert.equal(isValidRealModel('claude-opus-5-5'), true);
    assert.equal(isValidRealModel('gpt-6.2-sol'), true);

    assert.equal(
      isCliErrorOutput('Failed to authenticate: OAuth session expired and could not be refreshed'),
      true
    );
    assert.equal(
      isCliErrorOutput('error: failed to start conversation: backend returned an empty conversation id'),
      true
    );
    assert.equal(isCliErrorOutput('All tests passed successfully.'), false);

    const beforeSeat = getSeatById('seat-w1-p1');
    updateSeatState('seat-w1-p1', { model: '<synthetic>' });
    const afterSeat = getSeatById('seat-w1-p1');
    assert.equal(afterSeat.model, beforeSeat.model);

    db.prepare(`DELETE FROM tasks WHERE id = 'task-auth-guard'`).run();
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO tasks (id, team_id, project_id, title, description, assigned_seat_id, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`
    ).run('task-auth-guard', 'team-p1', 'proj-p1', 'Auth Guard Task', 'Should fail cleanly', 'seat-w1-p1', now, now);

    // B1 S3: runtime/auth errors are detected by the executor and surface as a rejection;
    // a resolved result is treated as the agent's answer.
    setProcessExecutorForTest(async () => {
      throw new Error('Failed to authenticate: OAuth session expired and could not be refreshed');
    });

    await enqueueSeatTurn('seat-w1-p1', 'Run task', {
      projectId: 'proj-p1',
      taskId: 'task-auth-guard',
    });

    const guardTask = getTaskById('task-auth-guard');
    assert.notEqual(guardTask.status, 'COMPLETED');
    const errSeat = getSeatById('seat-w1-p1', 'proj-p1');
    assert.equal(errSeat.status, 'ERROR');
    assert.equal(errSeat.model, beforeSeat.model);

    setProcessExecutorForTest(null);
  });

  await t.test('failover and auto-reroute forward failure error message and original prompt', async () => {
    const handoff = buildFailoverHandoffPrompt(
      'Build login endpoint',
      [{ cli: 'agy', reason: 'PRIMARY', error: 'Rate limit 429 from primary' }],
      'claude'
    );
    assert.ok(handoff.includes('Rate limit 429 from primary'));
    assert.ok(handoff.includes('Build login endpoint'));

    saveAppConfig({
      providers: {
        agy: { enabled: true },
        claude: { enabled: true },
        codex: { enabled: false },
        ollama: { enabled: false },
        nvidia: { enabled: false },
      },
      failover: {
        enabled: true,
        auto_reroute: true,
        priority: ['agy', 'claude', 'codex'],
      },
    });

    db.prepare(`UPDATE seats SET status = 'IDLE', has_session = 0, cli = 'agy', model = 'gemini-4-argon-high' WHERE id = 'seat-w1-p1'`).run();
    db.prepare(`UPDATE project_seat_states SET status = 'IDLE', has_session = 0 WHERE seat_id = 'seat-w1-p1'`).run();

    const receivedPrompts = [];
    setProcessExecutorForTest(async ({ cliToRun, promptToSend }) => {
      receivedPrompts.push({ cliToRun, promptToSend });
      if (cliToRun === 'agy') {
        throw new Error('Rate limit 429 from primary model');
      }
      return 'Completed via claude failover';
    });

    await enqueueSeatTurn('seat-w1-p1', 'Implement /auth/login handler', { projectId: 'proj-p1' });
    const claudeCall = receivedPrompts.find((c) => c.cliToRun === 'claude');
    assert.ok(claudeCall, 'Fallback CLI should have been called');
    assert.ok(claudeCall.promptToSend.includes('Rate limit 429 from primary model'));
    assert.ok(claudeCall.promptToSend.includes('Implement /auth/login handler'));

    // Auto-reroute across worker seats when all providers fail on primary worker
    const rerouteWorkerId = 'seat-w2-p1';
    db.prepare(`UPDATE seats SET status = 'IDLE', has_session = 0 WHERE id IN ('seat-w1-p1', ?)`).run(rerouteWorkerId);
    db.prepare(`UPDATE project_seat_states SET status = 'IDLE', has_session = 0 WHERE project_id = 'proj-p1' AND seat_id IN ('seat-w1-p1', ?)`).run(rerouteWorkerId);

    const rerouteCalls = [];
    let backupResolve;
    const backupDone = new Promise((r) => (backupResolve = r));
    setProcessExecutorForTest(async ({ seat, promptToSend }) => {
      rerouteCalls.push({ seatId: seat.id, promptToSend });
      if (seat.id === 'seat-w1-p1') {
        throw new Error('Upstream 503 service overloaded');
      }
      if (seat.id === rerouteWorkerId) {
        backupResolve();
      }
      return 'Backup engineer handled task';
    });

    await enqueueSeatTurn('seat-w1-p1', 'Refactor payment queue', { projectId: 'proj-p1' });
    await Promise.race([backupDone, new Promise((r) => setTimeout(r, 1500))]);

    const backupCall = rerouteCalls.find((c) => c.seatId === rerouteWorkerId);
    assert.ok(backupCall, 'Candidate worker should receive auto-rerouted turn');
    assert.ok(backupCall.promptToSend.includes('Upstream 503 service overloaded'));
    assert.ok(backupCall.promptToSend.includes('Refactor payment queue'));

    setProcessExecutorForTest(null);
  });

  await t.test('ephemeral sub-agents spawn recursively up to depth 3, close after report, and stop controls halt team & all', async () => {
    db.prepare(`UPDATE seats SET status = 'IDLE' WHERE team_id = 'team-p1'`).run();
    db.prepare(`UPDATE project_seat_states SET status = 'IDLE' WHERE project_id = 'proj-p1'`).run();

    setProcessExecutorForTest(async () => 'Subtask noted.');

    const spawnDepth2 = await processBusCommand({
      command: 'spawn-subagent',
      team_id: 'team-p1',
      project_id: 'proj-p1',
      from_seat_id: 'seat-w1-p1',
      name: 'Schema Helper',
      role: 'DB inspector',
      title: 'Inspect indexes',
      description: 'Check SQLite indexes',
    });
    assert.equal(spawnDepth2.ok, true);
    assert.equal(spawnDepth2.seat.parent_seat_id, 'seat-w1-p1');
    assert.equal(spawnDepth2.seat.is_ephemeral, true);
    assert.equal(spawnDepth2.seat.depth, 2);

    const spawnDepth3 = await processBusCommand({
      command: 'spawn-subagent',
      team_id: 'team-p1',
      project_id: 'proj-p1',
      from_seat_id: spawnDepth2.seat.id,
      name: 'Index Leaf',
      role: 'Leaf inspector',
      title: 'Check single index',
      description: 'Leaf work',
    });
    assert.equal(spawnDepth3.ok, true);
    assert.equal(spawnDepth3.seat.depth, 3);

    await assert.rejects(
      () =>
        processBusCommand({
          command: 'spawn-subagent',
          team_id: 'team-p1',
          project_id: 'proj-p1',
          from_seat_id: spawnDepth3.seat.id,
          name: 'Too Deep',
          role: 'Too deep',
          title: 'Too deep',
          description: 'Should fail',
        }),
      /Maximum sub-agent depth/
    );

    await new Promise((r) => setTimeout(r, 80));

    const parentWoken = [];
    let parentWokenResolve;
    const parentWokenPromise = new Promise((r) => (parentWokenResolve = r));
    setProcessExecutorForTest(async ({ seat, promptToSend }) => {
      parentWoken.push({ seatId: seat.id, promptToSend });
      if (seat.id === 'seat-w1-p1') parentWokenResolve();
      return 'Parent integrated report';
    });

    const repRes = await processBusCommand({
      command: 'submit-report',
      team_id: 'team-p1',
      project_id: 'proj-p1',
      from_seat_id: spawnDepth2.seat.id,
      task_id: spawnDepth2.task.id,
      summary: 'Indexes look optimal.',
    });
    assert.equal(repRes.ok, true);
    assert.equal(repRes.reported_to, 'seat-w1-p1');
    await Promise.race([parentWokenPromise, new Promise((r) => setTimeout(r, 1500))]);

    const closedSub = getSeatById(spawnDepth2.seat.id, 'proj-p1');
    assert.equal(closedSub.status, 'CLOSED');
    assert.ok(closedSub.closed_at);
    assert.ok(
      parentWoken.some((c) => c.seatId === 'seat-w1-p1' && c.promptToSend.includes('Indexes look optimal.')),
      'Parent worker should wake up with sub-agent report'
    );

    // Team Stop & Emergency Stop All API endpoints
    const stopTeamRes = await fetch(`${baseUrl}/api/teams/team-p1/stop`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ project_id: 'proj-p1' }),
    });
    assert.equal(stopTeamRes.status, 200);
    const stopTeamJson = await stopTeamRes.json();
    assert.equal(stopTeamJson.ok, true);

    const closedDepth3 = getSeatById(spawnDepth3.seat.id, 'proj-p1');
    assert.equal(closedDepth3.status, 'CLOSED');

    const stopAllRes = await fetch(`${baseUrl}/api/system/stop-all`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    assert.equal(stopAllRes.status, 200);
    const stopAllJson = await stopAllRes.json();
    assert.equal(stopAllJson.ok, true);

    setProcessExecutorForTest(null);
  });

  await t.test('roster add/remove immediately notifies active lead and workers', async () => {
    const notifiedCalls = [];
    setProcessExecutorForTest(async ({ seat, promptToSend }) => {
      notifiedCalls.push({ seatId: seat.id, promptToSend });
      return 'Roster synced';
    });

    const createdRes = await fetch(`${baseUrl}/api/teams`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'team-roster-sync',
        name: 'Roster Sync Team',
        seats: [
          { id: 'seat-rs-lead', name: 'Lead Sync', role: 'Lead', cli: 'agy', model: 'gemini-4-argon-high', is_lead: true },
          { id: 'seat-rs-old', name: 'Old Worker', role: 'Legacy', cli: 'agy', model: 'gemini-4-argon-high', is_lead: false },
        ],
      }),
    });
    assert.equal(createdRes.status, 200);

    // Mark lead as having an active session
    db.prepare(`UPDATE seats SET has_session = 1 WHERE id = 'seat-rs-lead'`).run();

    const updatedRes = await fetch(`${baseUrl}/api/teams`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'team-roster-sync',
        name: 'Roster Sync Team',
        seats: [
          { id: 'seat-rs-lead', name: 'Lead Sync', role: 'Lead', cli: 'agy', model: 'gemini-4-argon-high', is_lead: true },
          { id: 'seat-rs-new', name: 'New Specialist', role: 'Rust & Tauri', cli: 'agy', model: 'gemini-4-argon-high', is_lead: false },
        ],
      }),
    });
    assert.equal(updatedRes.status, 200);
    await new Promise((r) => setTimeout(r, 80));

    const leadNotice = notifiedCalls.find((c) => c.seatId === 'seat-rs-lead');
    assert.ok(leadNotice, 'Active Lead seat should be immediately notified of roster change');
    assert.ok(leadNotice.promptToSend.includes('New Specialist'));
    assert.ok(leadNotice.promptToSend.includes('Old Worker'));

    const sysMessages = db
      .prepare(`SELECT * FROM messages WHERE team_id = 'team-roster-sync' AND message_type = 'ROSTER_CHANGE'`)
      .all();
    assert.ok(sysMessages.length >= 1, 'ROSTER_CHANGE system message should be stored');

    void notifyTeamRosterChanged;
    setProcessExecutorForTest(null);
  });

  await t.test('default team templates seed ASP.NET Core & 4.8 squads with 0 projects and resolve prompt placeholders', async () => {
    const { DEFAULT_TEAM_TEMPLATES } = await import('../src/server/default-teams.mjs');
    assert.equal(DEFAULT_TEAM_TEMPLATES.length, 2);

    const coreTpl = DEFAULT_TEAM_TEMPLATES.find((x) => x.id === 'team-aspnet-core');
    const fw48Tpl = DEFAULT_TEAM_TEMPLATES.find((x) => x.id === 'team-aspnet-48');
    assert.ok(coreTpl && fw48Tpl);
    assert.equal(coreTpl.seats.length, 6);
    assert.equal(fw48Tpl.seats.length, 6);
    assert.equal(coreTpl.seats[0].cli, 'claude');
    assert.equal(coreTpl.seats[0].model, 'claude-fable-5-2');
    assert.equal(fw48Tpl.seats[0].model, 'claude-fable-5-2');
    assert.equal(coreTpl.seats.find((s) => s.id === 'seat-core-frontend')?.model, 'gemini-4-neon-high');

    // Clear test DB teams & projects and invoke ensureSeed via createAppServer
    for (const tbl of ['activity_logs', 'messages', 'questions', 'tasks', 'project_seat_states', 'projects', 'seats', 'teams']) {
      db.exec(`DELETE FROM ${tbl}`);
    }
    const seededApp = createAppServer({ port: 0, token: process.env.RIG_BUS_TOKEN, ensureSeed: true });
    await seededApp.start();
    try {
      const seededTeams = db.prepare(`SELECT id, name FROM teams ORDER BY id`).all();
      const seededProjects = db.prepare(`SELECT id FROM projects`).all();
      assert.deepEqual(
        seededTeams.map((x) => x.name).sort(),
        ['ASP.NET 4.8 Ekibi', 'ASP.NET Core Ekibi']
      );
      assert.equal(seededProjects.length, 0);

      const coreSeats = db.prepare(`SELECT * FROM seats WHERE team_id = 'team-aspnet-core'`).all();
      const managerSeat = coreSeats.find((s) => s.is_lead === 1);
      assert.ok(managerSeat);
      const rendered = buildSeatConstitution(
        { id: 'team-aspnet-core', name: 'ASP.NET Core Ekibi', project_path: tempDir, use_worktrees: 1 },
        managerSeat,
        coreSeats
      );
      assert.ok(rendered.includes('TEAM PROTOCOL (shared by every agent)'));
      assert.equal(rendered.includes('{{TEAM_ROSTER}}'), false);
      assert.equal(rendered.includes('{{REPO_PATH}}'), false);
      assert.equal(rendered.includes('{{MAIN_BRANCH}}'), false);
      assert.ok(rendered.includes(tempDir));
    } finally {
      await seededApp.close();
    }
  });
});
