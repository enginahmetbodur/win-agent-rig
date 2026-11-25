import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-db-test-'));
const dbPath = path.join(tempDir, 'test.sqlite');
process.env.RIG_DB_PATH = dbPath;
process.env.RIG_BUS_TOKEN = 'db-test-token-0123456789';

const { createAppServer } = await import('../src/server/index.mjs');
const {
  db,
  insertMessage,
  getTeamMessages,
  updateSeatState,
  getSeatById,
} = await import('../src/server/db.mjs');

test('db scoping, pagination, and project isolation (P0)', async (t) => {
  const app = createAppServer({ port: 0, token: process.env.RIG_BUS_TOKEN, ensureSeed: false });
  const port = await app.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = {
    'Content-Type': 'application/json',
    'X-Rig-Token': process.env.RIG_BUS_TOKEN,
  };

  t.after(async () => {
    await app.close();
    try {
      db.close();
    } catch {}
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const projADir = path.join(tempDir, 'projA');
  const projBDir = path.join(tempDir, 'projB');
  fs.mkdirSync(projADir, { recursive: true });
  fs.mkdirSync(projBDir, { recursive: true });

  // Create one team
  const teamRes = await fetch(`${baseUrl}/api/teams`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      id: 'team-shared',
      name: 'Shared Team',
      project_path: projADir,
      use_worktrees: false,
      seats: [
        { id: 'seat-lead', name: 'Lead', role: 'Lead', cli: 'claude', is_lead: true },
        { id: 'seat-dev', name: 'Dev', role: 'Backend', cli: 'codex', is_lead: false },
      ],
    }),
  });
  assert.equal(teamRes.status, 200);

  // Create two projects sharing the same team
  const pARes = await fetch(`${baseUrl}/api/saved-projects`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      id: 'proj-alpha',
      name: 'Alpha',
      project_path: projADir,
      team_id: 'team-shared',
      use_worktrees: false,
    }),
  });
  assert.equal(pARes.status, 200);

  const pBRes = await fetch(`${baseUrl}/api/saved-projects`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      id: 'proj-beta',
      name: 'Beta',
      project_path: projBDir,
      team_id: 'team-shared',
      use_worktrees: false,
    }),
  });
  assert.equal(pBRes.status, 200);

  await t.test('getTeamMessages returns newest N messages in chronological order', () => {
    for (let i = 1; i <= 250; i++) {
      insertMessage({
        team_id: 'team-shared',
        project_id: 'proj-alpha',
        sender_type: 'USER',
        recipient_type: 'SEAT',
        recipient_seat_id: 'seat-lead',
        message_type: 'CHAT',
        content: `msg-${i}`,
      });
    }
    const msgs = getTeamMessages('team-shared', 200, 'proj-alpha');
    assert.equal(msgs.length, 200);
    assert.equal(msgs[0].content, 'msg-51');
    assert.equal(msgs[199].content, 'msg-250');
  });

  await t.test('project state, seat sessions, tasks, and deletion are isolated across projects', async () => {
    // Seed project A runtime state
    updateSeatState('seat-lead', {
      project_id: 'proj-alpha',
      status: 'WAITING_USER',
      has_session: true,
      session_id: 'sess-alpha-123',
      current_action: 'Waiting in Alpha',
    });
    db.prepare(
      `INSERT INTO tasks (id, team_id, project_id, assigned_seat_id, created_by_seat_id, title, description, status, created_at, updated_at)
       VALUES ('task-alpha-1', 'team-shared', 'proj-alpha', 'seat-dev', 'seat-lead', 'Alpha Task', 'Desc', 'IN_PROGRESS', ?, ?)`
    ).run(new Date().toISOString(), new Date().toISOString());

    // Beta must see zero bleed from Alpha
    const stateBRes = await fetch(`${baseUrl}/api/teams/team-shared/state?project_id=proj-beta`, {
      headers,
    });
    assert.equal(stateBRes.status, 200);
    const stateB = await stateBRes.json();
    assert.equal(stateB.tasks.length, 0);
    assert.equal(stateB.messages.length, 0);
    assert.equal(stateB.questions.length, 0);
    const betaLead = stateB.team.seats.find((s) => s.id === 'seat-lead');
    assert.equal(betaLead.has_session, false);
    assert.equal(betaLead.session_id, '');
    assert.equal(betaLead.status, 'IDLE');

    // Add a Beta task so we verify Beta survives Alpha deletion
    db.prepare(
      `INSERT INTO tasks (id, team_id, project_id, assigned_seat_id, created_by_seat_id, title, description, status, created_at, updated_at)
       VALUES ('task-beta-1', 'team-shared', 'proj-beta', 'seat-dev', 'seat-lead', 'Beta Task', 'Desc', 'IN_PROGRESS', ?, ?)`
    ).run(new Date().toISOString(), new Date().toISOString());

    // Delete Alpha
    const delRes = await fetch(`${baseUrl}/api/saved-projects/proj-alpha`, {
      method: 'DELETE',
      headers,
    });
    assert.equal(delRes.status, 200);

    // Alpha rows must be completely deleted
    assert.equal(
      db.prepare(`SELECT COUNT(*) AS c FROM tasks WHERE project_id = 'proj-alpha'`).get().c,
      0
    );
    assert.equal(
      db.prepare(`SELECT COUNT(*) AS c FROM messages WHERE project_id = 'proj-alpha'`).get().c,
      0
    );
    assert.equal(
      db.prepare(`SELECT COUNT(*) AS c FROM project_seat_states WHERE project_id = 'proj-alpha'`).get().c,
      0
    );

    // Shared team and Beta must remain intact
    assert.equal(db.prepare(`SELECT COUNT(*) AS c FROM teams WHERE id = 'team-shared'`).get().c, 1);
    assert.equal(
      db.prepare(`SELECT COUNT(*) AS c FROM tasks WHERE project_id = 'proj-beta'`).get().c,
      1
    );
  });

  await t.test('reset-session clears session_id and preserves isolation', async () => {
    updateSeatState('seat-dev', {
      project_id: 'proj-beta',
      has_session: true,
      session_id: 'codex-thread-999',
      status: 'IDLE',
    });

    const resetRes = await fetch(`${baseUrl}/api/seats/seat-dev/reset-session`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ project_id: 'proj-beta' }),
    });
    assert.equal(resetRes.status, 200);
    const seatAfter = getSeatById('seat-dev', 'proj-beta');
    assert.equal(seatAfter.has_session, false);
    assert.equal(seatAfter.session_id, '');
  });

  await t.test('startup resets seats stuck in RUNNING status', () => {
    db.prepare(`UPDATE seats SET status = 'RUNNING' WHERE id = 'seat-lead'`).run();
    db.prepare(
      `UPDATE project_seat_states SET status = 'RUNNING' WHERE project_id = 'proj-beta' AND seat_id = 'seat-lead'`
    ).run();

    // Load db.mjs in a fresh child process against the same temp DB
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { getSeatById, db } from './src/server/db.mjs'; const s = getSeatById('seat-lead', 'proj-beta'); console.log(JSON.stringify(s)); db.close();`,
      ],
      {
        env: { ...process.env, RIG_DB_PATH: dbPath },
        encoding: 'utf8',
      }
    ).trim();
    const parsed = JSON.parse(out);
    assert.equal(parsed.status, 'IDLE');
    assert.equal(parsed.current_action, 'Recovered after restart');
  });
});
