import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-fe-test-'));
const projDirA = path.join(tempDir, 'proj-a');
const projDirB = path.join(tempDir, 'proj-b');
fs.mkdirSync(projDirA, { recursive: true });
fs.mkdirSync(projDirB, { recursive: true });

process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'frontend-smoke-token-0123456789abcdef';

const { createAppServer } = await import('../src/server/index.mjs');
const { db } = await import('../src/server/db.mjs');
const { renderSafeMarkdown, getModelsForCli } = await import('../src/public/js/state.js');
const { t, setLocale } = await import('../src/public/js/i18n.js');
const { filterMessagesForSeat, resolveEscalationTargetSeatId } = await import(
  '../src/public/js/chat.js'
);
const { buildGraphEdges } = await import('../src/public/js/graph.js');

function walkFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

test('frontend & integration smoke suite (P3)', async (tCtx) => {
  const app = createAppServer({ port: 0, token: process.env.RIG_BUS_TOKEN, ensureSeed: true });
  const port = await app.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  const authHeaders = {
    'Content-Type': 'application/json',
    'X-Rig-Token': process.env.RIG_BUS_TOKEN,
  };

  tCtx.after(async () => {
    setLocale('en');
    await app.close();
    try {
      db.close();
    } catch {}
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  await tCtx.test('index.html loads offline assets, carries no token, and drops CDN links', async () => {
    const locked = await fetch(`${baseUrl}/`);
    assert.equal(locked.status, 401, 'without a session the locked page is served');
    const lockedHtml = await locked.text();
    assert.equal(lockedHtml.includes(process.env.RIG_BUS_TOKEN), false);
    assert.equal(lockedHtml.includes('src="/js/main.js"'), false);

    const { getLaunchKey } = await import('../src/server/ui-session.mjs');
    const login = await fetch(`${baseUrl}/?k=${getLaunchKey()}`, { redirect: 'manual' });
    assert.equal(login.status, 302);
    const cookie = login.headers.getSetCookie()[0].split(';')[0];
    const res = await fetch(`${baseUrl}/`, { headers: { Cookie: cookie } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const html = await res.text();
    assert.equal(html.includes('rig-token'), false);
    assert.equal(html.includes(process.env.RIG_BUS_TOKEN), false);
    assert.ok(html.includes('href="/tailwind.css"'));
    assert.ok(html.includes('href="/styles.css"'));
    assert.ok(html.includes('src="/js/main.js"'));
    assert.equal(html.includes('cdn.tailwindcss.com'), false);
    assert.equal(html.includes('fonts.googleapis.com'), false);
    assert.equal(html.includes('src="/app.js"'), false);
    assert.equal(fs.existsSync(path.join(REPO_ROOT, 'src/public/app.js')), false);
  });

  await tCtx.test('CSS assets and all src/public/js/*.js modules serve 200 and pass syntax check', async () => {
    for (const cssPath of ['/tailwind.css', '/styles.css']) {
      const res = await fetch(`${baseUrl}${cssPath}`);
      assert.equal(res.status, 200, `${cssPath} failed`);
      assert.match(res.headers.get('content-type') || '', /text\/css/);
      const body = await res.text();
      assert.ok(body.length > 500, `${cssPath} looks unexpectedly small`);
    }

    const jsDir = path.join(REPO_ROOT, 'src/public/js');
    const jsFiles = fs.readdirSync(jsDir).filter((f) => f.endsWith('.js'));
    assert.ok(jsFiles.includes('main.js'));
    assert.ok(jsFiles.includes('i18n.js'));

    for (const file of jsFiles) {
      const res = await fetch(`${baseUrl}/js/${file}`);
      assert.equal(res.status, 200, `/js/${file} returned ${res.status}`);
      assert.match(res.headers.get('content-type') || '', /javascript/);

      await execFileAsync(process.execPath, ['--check', path.join(jsDir, file)], {
        timeout: 5000,
        windowsHide: true,
      });
    }
  });

  await tCtx.test('all index.html data-i18n keys resolve cleanly in en and tr', () => {
    const html = fs.readFileSync(path.join(REPO_ROOT, 'src/public/index.html'), 'utf8');
    const keys = new Set();
    for (const match of html.matchAll(/data-i18n(?:-placeholder|-title)?="([^"]+)"/g)) {
      keys.add(match[1]);
    }
    assert.ok(keys.size >= 30);

    for (const locale of ['en', 'tr']) {
      setLocale(locale);
      for (const key of keys) {
        const val = t(key);
        assert.notEqual(val, key, `Missing ${locale} translation for key: ${key}`);
        assert.ok(val.length > 0, `Empty ${locale} translation for key: ${key}`);
      }
    }
    setLocale('en');
  });

  await tCtx.test('zero hardcoded user-home paths remain anywhere in src/, bin/, or src-tauri/src/', () => {
    const targets = [
      ...walkFiles(path.join(REPO_ROOT, 'src')),
      ...walkFiles(path.join(REPO_ROOT, 'bin')),
      ...walkFiles(path.join(REPO_ROOT, 'src-tauri', 'src')),
    ];
    const userHomePattern = /[A-Za-z]:\\Users\\[^\\/\r\n]+\\|\/Users\/[^\/\r\n]+\/|\/home\/[^\/\r\n]+\//;
    for (const filePath of targets) {
      const content = fs.readFileSync(filePath, 'utf8');
      assert.equal(
        userHomePattern.test(content),
        false,
        `Found hardcoded user-home path reference in ${path.relative(REPO_ROOT, filePath)}`
      );
    }
  });

  await tCtx.test('renderSafeMarkdown renders rich GFM markdown while blocking XSS payloads', () => {
    const out = renderSafeMarkdown(
      '<script>alert(1)</script> <img src=x onerror=alert(2)> [bad](javascript:alert(3)) **bold** `inline`\n- item 1'
    );
    assert.equal(out.includes('<script>'), false);
    assert.equal(out.includes('<img'), false);
    assert.equal(out.includes('<a '), false);
    assert.ok(out.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(out.includes('&lt;img src=x onerror=alert(2)&gt;'));
    assert.ok(out.includes('<strong>bold</strong>'));
    assert.ok(out.includes('<code class="rig-inline-code">inline</code>'));
    assert.ok(out.includes('<ul><li>item 1</li></ul>'));

    const rich = renderSafeMarkdown([
      '# Title 1',
      '## Section 2',
      '### Sub 3',
      '> Quoted line',
      '---',
      '1. First step',
      '2. Second ~~old~~ step with `foo*bar*` and [Docs](https://example.com)',
      '- [x] Done task',
      '- [ ] Open task',
      '| ColA | ColB |',
      '| --- | --- |',
      '| val1 | **val2** |',
      '```js',
      'const x = "<xss>";',
      '```',
    ].join('\n'));

    assert.ok(rich.includes('<h1>Title 1</h1>'));
    assert.ok(rich.includes('<h2>Section 2</h2>'));
    assert.ok(rich.includes('<h3>Sub 3</h3>'));
    assert.ok(rich.includes('<blockquote><p>Quoted line</p></blockquote>'));
    assert.ok(rich.includes('<hr />'));
    assert.ok(rich.includes('<ol><li>First step</li><li>Second <del>old</del> step with <code class="rig-inline-code">foo*bar*</code> and <a href="https://example.com" target="_blank" rel="noopener noreferrer">Docs</a></li></ol>'));
    assert.ok(rich.includes('is-checked'));
    assert.ok(rich.includes('<table><thead><tr><th>ColA</th><th>ColB</th></tr></thead><tbody><tr><td>val1</td><td><strong>val2</strong></td></tr></tbody></table>'));
    assert.ok(rich.includes('<div class="rig-code-lang">js</div>'));
    assert.ok(rich.includes('&lt;xss&gt;'));
    assert.equal(rich.includes('<p><div class="rig-code-wrap">'), false);
  });

  await tCtx.test('team system_prompt & multi-project isolation round-trip over HTTP API', async () => {
    const createTeamRes = await fetch(`${baseUrl}/api/teams`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        name: 'Smoke Test Team',
        description: 'Custom prompt verification',
        project_path: projDirA,
        seats: [
          {
            name: 'Lead',
            role: 'Team Manager',
            cli: 'claude',
            model: 'sonnet',
            is_lead: true,
            system_prompt: 'Always ask Backend before deploying.',
          },
          {
            name: 'Backend',
            role: 'Backend Developer',
            cli: 'codex',
            model: 'gpt-5.4',
            is_lead: false,
            system_prompt: 'Focus on SQLite invariants.',
          },
        ],
      }),
    });
    assert.equal(createTeamRes.status, 200);
    const createdTeam = (await createTeamRes.json()).team;
    assert.ok(createdTeam.id);

    const leadSeat = createdTeam.seats.find((s) => s.is_lead);
    const backendSeat = createdTeam.seats.find((s) => !s.is_lead);
    assert.equal(leadSeat.system_prompt, 'Always ask Backend before deploying.');
    assert.equal(backendSeat.system_prompt, 'Focus on SQLite invariants.');

    // Re-save the team without losing custom prompts
    const updateTeamRes = await fetch(`${baseUrl}/api/teams`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        id: createdTeam.id,
        name: 'Smoke Test Team Updated',
        description: createdTeam.description,
        project_path: projDirA,
        seats: createdTeam.seats.map((s) => ({ ...s })),
      }),
    });
    assert.equal(updateTeamRes.status, 200);

    // Create two projects sharing the same independent team
    const projARes = await fetch(`${baseUrl}/api/saved-projects`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        name: 'Smoke Project A',
        project_path: projDirA,
        team_id: createdTeam.id,
        use_worktrees: false,
      }),
    });
    assert.equal(projARes.status, 200);
    const projA = (await projARes.json()).project;

    const projBRes = await fetch(`${baseUrl}/api/saved-projects`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        name: 'Smoke Project B',
        project_path: projDirB,
        team_id: createdTeam.id,
        use_worktrees: false,
      }),
    });
    assert.equal(projBRes.status, 200);
    const projB = (await projBRes.json()).project;

    const stateARes = await fetch(
      `${baseUrl}/api/teams/${createdTeam.id}/state?project_id=${projA.id}`,
      { headers: { 'X-Rig-Token': process.env.RIG_BUS_TOKEN } }
    );
    assert.equal(stateARes.status, 200);
    const stateA = await stateARes.json();
    assert.equal(stateA.team.name, 'Smoke Test Team Updated');
    assert.equal(
      stateA.team.seats.find((s) => s.id === leadSeat.id)?.system_prompt,
      'Always ask Backend before deploying.'
    );
    assert.equal(
      stateA.team.seats.find((s) => s.id === leadSeat.id)?.worktree_path,
      projDirA
    );

    const stateBRes = await fetch(
      `${baseUrl}/api/teams/${createdTeam.id}/state?project_id=${projB.id}`,
      { headers: { 'X-Rig-Token': process.env.RIG_BUS_TOKEN } }
    );
    assert.equal(stateBRes.status, 200);
    const stateB = await stateBRes.json();
    assert.equal(
      stateB.team.seats.find((s) => s.id === leadSeat.id)?.worktree_path,
      projDirB
    );

    // Delete Project A; Team and Project B must remain intact
    const delRes = await fetch(`${baseUrl}/api/saved-projects/${projA.id}`, {
      method: 'DELETE',
      headers: { 'X-Rig-Token': process.env.RIG_BUS_TOKEN },
    });
    assert.equal(delRes.status, 200);

    const savedAfterDel = await fetch(`${baseUrl}/api/saved-projects`, {
      headers: { 'X-Rig-Token': process.env.RIG_BUS_TOKEN },
    }).then((r) => r.json());
    assert.equal(savedAfterDel.projects.some((p) => p.id === projA.id), false);
    assert.equal(savedAfterDel.projects.some((p) => p.id === projB.id), true);

    const teamAfterDel = await fetch(`${baseUrl}/api/teams/${createdTeam.id}/state?project_id=${projB.id}`, {
      headers: { 'X-Rig-Token': process.env.RIG_BUS_TOKEN },
    });
    assert.equal(teamAfterDel.status, 200);
  });

  await tCtx.test('multiple independent teams without project_path and unassigned project assign/unassign/detach', async () => {
    const createdIds = [];
    for (let i = 1; i <= 3; i++) {
      const res = await fetch(`${baseUrl}/api/teams`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          name: `Independent Squad ${i}`,
          description: `Multi-team test ${i}`,
          seats: [
            { name: `Lead ${i}`, role: 'Manager', cli: 'agy', is_lead: true },
            { name: `Worker ${i}`, role: 'Backend', cli: 'codex', is_lead: false },
          ],
        }),
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.team.project_path, '');
      createdIds.push(data.team.id);
    }

    const teamsRes = await fetch(`${baseUrl}/api/teams`, {
      headers: { 'X-Rig-Token': process.env.RIG_BUS_TOKEN },
    });
    const teamsData = await teamsRes.json();
    for (const id of createdIds) {
      assert.ok(teamsData.teams.some((tm) => tm.id === id), `Team ${id} missing from GET /api/teams`);
    }

    // Create project explicitly unassigned (team_id: '')
    const projDirUnassigned = path.join(tempDir, 'proj-unassigned');
    fs.mkdirSync(projDirUnassigned, { recursive: true });
    const createProjRes = await fetch(`${baseUrl}/api/saved-projects`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        name: 'Unassigned Project',
        project_path: projDirUnassigned,
        team_id: '',
        use_worktrees: false,
      }),
    });
    assert.equal(createProjRes.status, 200);
    const proj = (await createProjRes.json()).project;
    assert.equal(proj.team_id, '');

    // Assign Team 2
    const assignRes = await fetch(`${baseUrl}/api/saved-projects/${proj.id}/activate`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ team_id: createdIds[1] }),
    });
    assert.equal(assignRes.status, 200);
    const assigned = await assignRes.json();
    assert.equal(assigned.project.team_id, createdIds[1]);
    assert.equal(assigned.team.id, createdIds[1]);

    // Explicitly unassign Team 2
    const unassignRes = await fetch(`${baseUrl}/api/saved-projects/${proj.id}/activate`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ team_id: '' }),
    });
    assert.equal(unassignRes.status, 200);
    const unassigned = await unassignRes.json();
    assert.equal(unassigned.project.team_id, '');
    assert.equal(unassigned.team, null);

    // Re-assign Team 3, then delete Team 3 -> project remains intact with team_id === ''
    await fetch(`${baseUrl}/api/saved-projects/${proj.id}/activate`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ team_id: createdIds[2] }),
    });
    const delTeamRes = await fetch(`${baseUrl}/api/teams/${createdIds[2]}`, {
      method: 'DELETE',
      headers: { 'X-Rig-Token': process.env.RIG_BUS_TOKEN },
    });
    assert.equal(delTeamRes.status, 200);

    const savedAfterTeamDel = await fetch(`${baseUrl}/api/saved-projects`, {
      headers: { 'X-Rig-Token': process.env.RIG_BUS_TOKEN },
    }).then((r) => r.json());
    const detachedProj = savedAfterTeamDel.projects.find((p) => p.id === proj.id);
    assert.ok(detachedProj);
    assert.equal(detachedProj.team_id, '');
  });

  await tCtx.test('async git worktree project save returns promptly and finishes worktree prep in background', async () => {
    const gitProjDir = path.join(tempDir, 'proj-git-wt');
    fs.mkdirSync(gitProjDir, { recursive: true });
    await execFileAsync('git', ['init'], { cwd: gitProjDir, windowsHide: true });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitProjDir, windowsHide: true });
    await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: gitProjDir, windowsHide: true });
    fs.writeFileSync(path.join(gitProjDir, 'README.md'), '# test repo\n', 'utf8');
    await execFileAsync('git', ['add', 'README.md'], { cwd: gitProjDir, windowsHide: true });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: gitProjDir, windowsHide: true });

    const teamRes = await fetch(`${baseUrl}/api/teams`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        name: 'Async Worktree Team',
        seats: [
          { name: 'Lead', role: 'Manager', cli: 'agy', is_lead: true },
          { name: 'Worker1', role: 'Backend', cli: 'codex', is_lead: false },
          { name: 'Worker2', role: 'Frontend', cli: 'claude', is_lead: false },
        ],
      }),
    });
    assert.equal(teamRes.status, 200);
    const team = (await teamRes.json()).team;

    const projRes = await fetch(`${baseUrl}/api/saved-projects`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        name: 'Async Worktree Proj',
        project_path: gitProjDir,
        team_id: team.id,
        use_worktrees: true,
      }),
    });
    assert.equal(projRes.status, 200);
    const proj = (await projRes.json()).project;

    // Wait for background worktree creation to finish cleanly
    const workerSeat = team.seats.find((s) => !s.is_lead);
    const expectedWt = path.join(gitProjDir, '.rig-worktrees', team.id, workerSeat.id);
    let ready = false;
    for (let i = 0; i < 40; i++) {
      if (fs.existsSync(path.join(expectedWt, '.rig-seats', team.id, workerSeat.id, 'CONSTITUTION.md'))) {
        ready = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(ready, true, 'Background parallel worktree preparation did not complete in time');
    assert.ok(proj.id);
  });

  await tCtx.test('frontend ESM import/export bindings and DOM IDs resolve cleanly', () => {
    const jsDir = path.join(REPO_ROOT, 'src/public/js');
    const files = fs.readdirSync(jsDir).filter((f) => f.endsWith('.js'));
    const exportsMap = new Map();

    for (const f of files) {
      const src = fs.readFileSync(path.join(jsDir, f), 'utf8');
      const ex = new Set();
      for (const m of src.matchAll(/export\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z0-9_$]+)/g)) {
        ex.add(m[1]);
      }
      for (const m of src.matchAll(/export\s*\{([^}]+)\}/g)) {
        for (const part of m[1].split(',')) {
          const name = part.trim().split(/\s+as\s+/).pop().trim();
          if (name) ex.add(name);
        }
      }
      exportsMap.set(f, ex);
    }

    const html = fs.readFileSync(path.join(REPO_ROOT, 'src/public/index.html'), 'utf8');
    const allJs = files.map((f) => fs.readFileSync(path.join(jsDir, f), 'utf8')).join('\n');

    for (const f of files) {
      const src = fs.readFileSync(path.join(jsDir, f), 'utf8');
      for (const m of src.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]\.\/([^'"]+)['"]/g)) {
        const target = m[2];
        const targetExports = exportsMap.get(target);
        assert.ok(targetExports, `Missing imported file ${target} in ${f}`);
        for (const part of m[1].split(',')) {
          const raw = part.trim();
          if (!raw) continue;
          const orig = raw.split(/\s+as\s+/)[0].trim();
          assert.ok(targetExports.has(orig), `${f} imports missing export "${orig}" from ${target}`);
        }
      }

      for (const m of src.matchAll(/getElementById\(\s*['"]([A-Za-z0-9_-]+)['"]\s*\)/g)) {
        const id = m[1];
        assert.ok(
          html.includes(`id="${id}"`) || allJs.includes(`id="${id}"`),
          `Missing DOM element #${id} referenced in ${f}`
        );
      }
    }
  });

  await tCtx.test('per-agent chat filtering, escalation focus resolution, and CLI model dropdown catalogs', async () => {
    const messages = [
      { id: 'm1', sender_type: 'USER', recipient_type: 'SEAT', recipient_seat_id: 'lead-1', message_type: 'CHAT', content: 'hi lead' },
      { id: 'm2', sender_type: 'SEAT', sender_seat_id: 'lead-1', recipient_type: 'SEAT', recipient_seat_id: 'w-1', message_type: 'TASK_ASSIGN', content: 'do work' },
      { id: 'm3', sender_type: 'SEAT', sender_seat_id: 'w-1', recipient_type: 'SEAT', recipient_seat_id: 'lead-1', message_type: 'QUESTION', content: 'how?' },
      { id: 'm4', sender_type: 'SEAT', sender_seat_id: 'lead-1', recipient_type: 'SEAT', recipient_seat_id: 'w-1', message_type: 'ANSWER', content: 'like this' },
      { id: 'm5', sender_type: 'SEAT', sender_seat_id: 'w-1', recipient_type: 'SEAT', recipient_seat_id: 'lead-1', message_type: 'REPORT', content: 'done' },
      { id: 'm6', sender_type: 'SEAT', sender_seat_id: 'lead-1', recipient_type: 'USER', message_type: 'ESCALATION', content: 'need user decision' },
      { id: 'm7', sender_type: 'USER', recipient_type: 'SEAT', recipient_seat_id: 'w-1', message_type: 'CHAT', content: 'direct ping worker' },
      { id: 'm8', sender_type: 'SEAT', sender_seat_id: 'w-1', recipient_type: 'USER', message_type: 'CHAT', content: 'direct worker reply' },
    ];

    const leadChat = filterMessagesForSeat(messages, 'lead-1');
    assert.deepEqual(
      leadChat.map((m) => m.id),
      ['m1', 'm6']
    );

    const workerChat = filterMessagesForSeat(messages, 'w-1');
    assert.deepEqual(
      workerChat.map((m) => m.id),
      ['m7', 'm8']
    );

    const teamData = {
      team: {
        seats: [
          { id: 'lead-1', is_lead: true, name: 'Lead' },
          { id: 'w-1', is_lead: false, name: 'Backend' },
        ],
      },
    };
    assert.equal(
      resolveEscalationTargetSeatId(teamData, { message_type: 'ESCALATION', sender_seat_id: 'lead-1' }),
      'lead-1'
    );
    assert.equal(
      resolveEscalationTargetSeatId(teamData, { status: 'ESCALATED_TO_USER', from_seat_id: 'w-1' }),
      'w-1' // the asker, not the lead (F6: workers and sub-agents may ask the user directly)
    );

    const agyModels = getModelsForCli('agy');
    const claudeModels = getModelsForCli('claude');
    const codexModels = getModelsForCli('codex');
    assert.ok(agyModels.includes('gemini-4-argon-high'));
    assert.ok(agyModels.includes('gpt-oss-120b-medium'));
    assert.ok(claudeModels.includes('claude-opus-5-5'));
    assert.ok(claudeModels.includes('opus'));
    assert.ok(codexModels.includes('gpt-6.2-sol'));
    assert.ok(codexModels.includes('o4-mini'));
    assert.equal(agyModels.includes('o4-mini'), false);
    assert.ok(getModelsForCli('claude', 'my-custom-tag').includes('my-custom-tag'));

    // The seat model picker lives in Teams Studio now (F1): a <select> carrying class row-model.
    const studioSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/public/js/teams-studio.js'), 'utf8');
    assert.match(studioSrc, /<select\b[^>]*\bclass="[^"]*\brow-model\b/);
    assert.equal(/<input\b[^>]*\bclass="[^"]*\brow-model["\s]/.test(studioSrc), false);
    const modalsSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/public/js/modals.js'), 'utf8');
    assert.ok(modalsSrc.includes('export function renderTeamSelectOptions('));

    const [{ renderTeamSelectOptions }, { state }] = await Promise.all([
      import('../src/public/js/modals.js'),
      import('../src/public/js/state.js'),
    ]);
    const prevTeams = state.teams;
    try {
      state.teams = [
        {
          id: 'team-1',
          name: 'Alpha',
          seats: [
            { id: 's1', is_ephemeral: false },
            { id: 's2', is_ephemeral: true },
          ],
        },
      ];
      const withSelected = renderTeamSelectOptions('team-1');
      assert.ok(withSelected.includes('value=""'));
      assert.ok(withSelected.includes('value="team-1" selected'));
      assert.ok(withSelected.includes('Alpha (1)'));
      const unassignedOnly = renderTeamSelectOptions('');
      assert.ok(unassignedOnly.includes('value="" selected'));
    } finally {
      state.teams = prevTeams;
    }

    for (const loc of ['en', 'tr']) {
      setLocale(loc);
      for (const k of [
        'chat_agent_empty_title',
        'chat_agent_empty_desc',
        'chat_input_agent_ph',
        'toast_agent_asking',
        'model_custom_option',
        'model_custom_ph',
        'cli_logged_in',
        'cli_login_needed',
        'cli_update_avail',
        'cli_btn_login',
        'cli_btn_update',
        'cli_btn_refresh',
        'toast_cli_terminal_opened',
        'btn_stop_team',
        'btn_stop_all',
        'subagent_badge',
        'status_CLOSED',
        'legend_subagent',
        'chat_resize_title',
        'toast_roster_updated',
        'toast_cli_login_detected',
        'toast_cli_update_detected',
      ]) {
        assert.notEqual(
          t(k, { name: 'Lead', cli: 'CLAUDE', ver: '2.1.332', cmd: 'claude auth login', seats: 1, tasks: 1 }),
          k
        );
      }
    }
    setLocale('en');

    // Verify graph edges include a solid parent -> ephemeral sub-agent edge (sky tone, as in the design)
    const edgesWithSub = buildGraphEdges(
      { id: 'lead-1', is_lead: true, status: 'IDLE' },
      [{ id: 'w-1', is_lead: false, status: 'RUNNING', is_ephemeral: false }],
      [{ id: 'task-sub', assigned_seat_id: 'sub-1', status: 'IN_PROGRESS' }],
      [],
      [],
      [{ id: 'sub-1', parent_seat_id: 'w-1', is_ephemeral: true, status: 'RUNNING' }]
    );
    const subEdge = edgesWithSub.find((e) => e.from === 'w-1' && e.to === 'sub-1');
    assert.ok(subEdge, 'Graph should render a solid edge from parent worker to ephemeral sub-agent');
    assert.equal(subEdge.dashed, false, 'parent -> sub-agent edge is solid');
    assert.equal(subEdge.kind, 'subagent');
    assert.equal(subEdge.tone, 'sky');

    const htmlSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/public/index.html'), 'utf8');
    for (const domId of ['btnStopAll', 'btnStopTeam', 'chatComposerResizer', 'btnExpandChatInput']) {
      assert.ok(htmlSrc.includes(`id="${domId}"`), `index.html should contain #${domId}`);
    }

    const mainSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/public/js/main.js'), 'utf8');
    const initBody = mainSrc.slice(mainSrc.indexOf('async function init()'));
    assert.equal(
      initBody.includes('await loadHealth'),
      false,
      'init() must not block teams/projects/WebSocket behind slow loadHealth()'
    );
    assert.ok(mainSrc.includes('renderCliBadges'), 'main.js should filter disabled CLI badges');
  });

  await tCtx.test('F2 page skeleton: required region ids exist, removed ids are gone, new keys resolve', async () => {
    const html = fs.readFileSync(path.join(REPO_ROOT, 'src/public/index.html'), 'utf8');
    const required = [
      // global frame
      'primaryIconRail', 'tabBtnGraph', 'tabBtnTeams', 'tabBtnMatrix', 'tabBtnTasks', 'taskCountTab',
      'btnStopAll', 'btnOpenConfig',
      // header
      'activeProjectToolbar', 'headerWorkspaceGroup', 'projectSwitcherBtn', 'projectSwitcherMenu',
      'activeProjectStatusDot', 'activeProjectTitle', 'activeProjectBranch', 'btnNewProject', 'btnEditProject',
      'headerScreenGroup', 'headerScreenTitle', 'headerScreenSub', 'quickJumpInput', 'quickJumpDropdown',
      'runtimeSummary', 'wsBadge', 'winControls', 'btnWinMin', 'btnWinMax', 'btnWinClose',
      // workspace
      'viewWorkspace', 'workspaceMissionCard', 'missionEyebrow', 'missionBypassBadge', 'missionPausedPill',
      'missionTitle', 'missionMeta', 'btnPauseTeam', 'btnStopTeam', 'missionSteps',
      'workspaceViewHeading', 'workspaceAgentCountBadge', 'btnWorkspaceModeLanes', 'btnWorkspaceModeGraph',
      'lanesAxis', 'viewLanesCanvas', 'viewGraphCanvas', 'graphStatusStrip', 'statsSummary',
      'chatForm', 'chatTargetSelect', 'chatInput', 'chatSendBtn', 'chatComposerResizer', 'btnExpandChatInput',
      'workspaceInbox', 'escalatedBox', 'escalatedCountBadge', 'escalatedList', 'inboxEmpty',
      'activityHeading', 'activityFeed',
      'inspectorDrawer', 'btnCloseInspector', 'inspectorTitle', 'inspectorSubtitle', 'btnStopSeat', 'btnResetSeat',
      'inspTabChat', 'inspTabActivity', 'inspTabTerminal', 'inspTabFiles',
      'inspectorChat', 'chatStream', 'inspectorActivity', 'inspectorTerminal', 'inspectorFiles',
      // matrix
      'viewMatrixCanvas', 'matrixInbox', 'matrixInboxCount', 'matrixInboxList', 'matrixActivityFeed',
    ];
    for (const id of required) {
      assert.ok(html.includes(`id="${id}"`), `index.html should contain #${id}`);
    }
    const removed = [
      'leftDock', 'projectsDockList', 'teamsDockList', 'leftResizer', 'rightResizer', 'btnToggleLeftDock',
      'btnToggleIconRail', 'btnBrowseProjectBar', 'activeProjectPathText', 'activeProjectIsolationBadge',
      'activeTeamQuickSelect', 'cliBadges', 'btnToggleRightPanel', 'btnSwapPanels', 'rightPanel',
      'rightTabChat', 'rightTabInspector', 'rightChatPane', 'rightInspectorPane', 'btnEditTeam',
      'btnCloneProject', 'btnNewTeam', 'btnThemeToggle', 'btnLocaleToggle',
      // the team modal is gone (F1): Teams Studio is the only team editor
      'teamModal', 'formTeamName', 'seatRowsContainer', 'btnSaveTeam',
    ];
    for (const id of removed) {
      assert.equal(html.includes(`id="${id}"`), false, `index.html should no longer contain #${id}`);
    }
    // The workspace inbox and the drawer are siblings of the main column inside the workspace view.
    const ws = html.slice(html.indexOf('id="viewWorkspace"'), html.indexOf('id="viewTeamsStudio"'));
    for (const id of ['workspaceMissionCard', 'chatForm', 'workspaceInbox', 'inspectorDrawer', 'chatStream']) {
      assert.ok(ws.includes(`id="${id}"`), `#${id} should live inside #viewWorkspace`);
    }
    assert.ok(
      ws.indexOf('id="chatForm"') > ws.indexOf('id="viewLanesCanvas"') &&
        ws.indexOf('id="chatForm"') < ws.indexOf('id="workspaceInbox"'),
      'composer sits under the lanes card in the main column'
    );
    const cssOrder = ['css/fonts.css', '/tailwind.css', '/styles.css', 'css/header.css', 'css/lanes.css', 'css/graph.css', 'css/studio.css', 'css/matrix.css', 'css/inbox.css', 'css/settings.css'];
    let lastIdx = -1;
    for (const href of cssOrder) {
      const idx = html.indexOf(`href="${href.startsWith('/') ? href : '/' + href}"`);
      assert.ok(idx > lastIdx, `stylesheet ${href} linked in order`);
      lastIdx = idx;
    }

    for (const loc of ['en', 'tr']) {
      setLocale(loc);
      for (const k of ['hdr_studio_title', 'hdr_studio_sub', 'hdr_matrix_title', 'hdr_matrix_sub', 'hdr_tasks_title', 'hdr_tasks_sub']) {
        assert.notEqual(t(k), k, `missing ${loc} key ${k}`);
      }
      assert.ok(t('runtimes_ready', { count: 3 }).includes('3'), `runtimes_ready must interpolate {count} in ${loc}`);
    }
    setLocale('en');

    const { normalizeInspectorTab, escapeClosesInspector } = await import('../src/public/js/layout.js');
    assert.equal(normalizeInspectorTab('chat'), 'chat');
    assert.equal(normalizeInspectorTab('files'), 'files');
    assert.equal(normalizeInspectorTab('bogus'), 'activity');
    assert.equal(normalizeInspectorTab(undefined), 'activity');
    assert.equal(escapeClosesInspector({ drawerOpen: true, modalOpen: false, menuOpen: false }), true);
    assert.equal(escapeClosesInspector({ drawerOpen: false, modalOpen: false, menuOpen: false }), false);
    assert.equal(escapeClosesInspector({ drawerOpen: true, modalOpen: true, menuOpen: false }), false);
    assert.equal(escapeClosesInspector({ drawerOpen: true, modalOpen: false, menuOpen: true }), false);

    assert.equal(fs.existsSync(path.join(REPO_ROOT, 'src/public/js/dock.js')), false, 'dock.js is removed');
  });
});
