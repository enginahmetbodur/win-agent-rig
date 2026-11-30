// F1-W1: DOM-free teams service (versioned team / seat writes, template, clone, model options).
import test from 'node:test';
import assert from 'node:assert/strict';

const svc = await import('../src/public/js/teams-service.js');
const { state } = await import('../src/public/js/state.js');

const calls = [];
let responder = () => ({ status: 200, body: { ok: true } });

globalThis.fetch = async (url, opts = {}) => {
  const call = { url: String(url), method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : undefined };
  calls.push(call);
  const { status, body } = responder(call);
  return { ok: status >= 200 && status < 300, status, json: async () => body };
};

function reset(fn) {
  calls.length = 0;
  responder = fn;
}

const seat = (id, extra = {}) => ({ id, name: id, role: 'r', cli: 'claude', model: 'm', ...extra });
const team = (extra = {}) => ({
  id: 't1',
  name: 'Team One',
  description: 'desc',
  version: 3,
  seats: [seat('lead', { is_lead: true }), seat('w1'), seat('w2'), seat('eph', { is_ephemeral: true })],
  ...extra,
});

test('buildTemplateSeats returns 4 seats with exactly 1 lead, lead first, codex/claude fallbacks', () => {
  const all = svc.buildTemplateSeats(() => true, (cli) => `${cli}-default`);
  assert.equal(all.length, 4);
  assert.equal(all.filter((s) => s.is_lead).length, 1);
  assert.equal(all[0].is_lead, true);
  assert.deepEqual(all.map((s) => s.cli), ['agy', 'agy', 'codex', 'claude']);
  assert.equal(all[2].model, 'codex-default');
  for (const s of all) assert.ok(s.name && s.role && s.model);

  const onlyClaude = svc.buildTemplateSeats((id) => id === 'claude', (cli) => `${cli}-d`);
  assert.deepEqual(onlyClaude.map((s) => s.cli), ['claude', 'claude', 'claude', 'claude']);
});

test('createTeamFromTemplate POSTs /api/teams with the template seats and no id', async () => {
  reset(({ body }) => ({ status: 200, body: { ok: true, team: { id: 'new', version: 1, ...body } } }));
  state.teams = [];
  const created = await svc.createTeamFromTemplate({
    name: 'Squad',
    isEnabled: () => true,
    getDefaultModel: (c) => `${c}-m`,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, '/api/teams');
  assert.equal(calls[0].body.name, 'Squad');
  assert.equal(calls[0].body.id, undefined);
  assert.equal(calls[0].body.seats.length, 4);
  assert.equal(created.id, 'new');
  assert.ok(state.teams.some((tm) => tm.id === 'new'), 'the new team is applied to state.teams');
});

test('a 409 throws StaleVersionError carrying the server team', async () => {
  const serverTeam = team({ version: 7 });
  reset(() => ({
    status: 409,
    body: { ok: false, error: 'Version conflict', code: 'version_conflict', current_version: 7, team: serverTeam },
  }));
  await assert.rejects(
    () => svc.patchSeat('t1', 'w1', { name: 'X' }, 3),
    (err) => {
      assert.ok(err instanceof svc.StaleVersionError);
      assert.equal(err.serverTeam.version, 7);
      assert.equal(err.currentVersion, 7);
      return true;
    }
  );
});

test('other HTTP errors throw TeamApiError with code and a translated message fallback', async () => {
  reset(() => ({ status: 400, body: { ok: false, error: 'Two leads', code: 'multiple_leads' } }));
  await assert.rejects(
    () => svc.saveTeamMeta('t1', { name: 'N' }, 3),
    (err) => {
      assert.ok(err instanceof svc.TeamApiError);
      assert.equal(err.status, 400);
      assert.equal(err.code, 'multiple_leads');
      assert.ok(svc.errorMessage(err).length > 0);
      return true;
    }
  );
  const unknown = new svc.TeamApiError('Server said so', { status: 400, code: 'no_such_code_xyz' });
  assert.equal(svc.errorMessage(unknown), 'Server said so');
});

test('patchSeat sends the patch keys and expected_version via PATCH; empty role is sent as ""', async () => {
  reset(() => ({ status: 200, body: { ok: true, team: team({ version: 4 }), seat: seat('w1') } }));
  state.teams = [team()];
  await svc.patchSeat('t1', 'w1', { name: 'Back', role: '', bogus: 1 }, 3);
  assert.equal(calls[0].method, 'PATCH');
  assert.equal(calls[0].url, '/api/teams/t1/seats/w1');
  assert.deepEqual(calls[0].body, { name: 'Back', role: '', expected_version: 3 });
  assert.equal(state.teams[0].version, 4, 'the returned team replaces the stale one');
});

test('a write updates teamData.team version but keeps its project-scoped seats', async () => {
  const scopedSeats = [seat('lead', { is_lead: true, git: { branch: 'b' } })];
  state.teamData = { project_id: 'p1', team: { id: 't1', version: 3, name: 'Old', seats: scopedSeats } };
  reset(() => ({ status: 200, body: { ok: true, team: team({ version: 5, name: 'New' }) } }));
  await svc.patchSeat('t1', 'w1', { role: 'x' }, 3);
  assert.equal(state.teamData.team.version, 5);
  assert.equal(state.teamData.team.name, 'New');
  assert.equal(state.teamData.team.seats, scopedSeats);
  state.teamData = null;
});

test('patchSeat rejects an empty name on the client without a request', async () => {
  reset(() => ({ status: 200, body: { ok: true } }));
  await assert.rejects(() => svc.patchSeat('t1', 'w1', { name: '   ' }, 3), (err) => {
    assert.ok(err instanceof svc.ValidationError);
    assert.equal(err.code, 'seat_name_required');
    return true;
  });
  assert.equal(calls.length, 0);
});

test('setLead is patchSeat({ is_lead: true })', async () => {
  reset(() => ({ status: 200, body: { ok: true, team: team({ version: 4 }) } }));
  await svc.setLead('t1', 'w2', 3);
  assert.deepEqual(calls[0].body, { is_lead: true, expected_version: 3 });
  assert.equal(calls[0].url, '/api/teams/t1/seats/w2');
});

test('saveTeamMeta validates the name, then PATCHes /api/teams/:id', async () => {
  reset(() => ({ status: 200, body: { ok: true, team: team({ version: 4, name: 'Renamed' }) } }));
  await assert.rejects(() => svc.saveTeamMeta('t1', { name: '' }, 3), (err) => err.code === 'team_name_required');
  assert.equal(calls.length, 0);
  const saved = await svc.saveTeamMeta('t1', { name: ' Renamed ', description: 'd' }, 3);
  assert.equal(calls[0].method, 'PATCH');
  assert.equal(calls[0].url, '/api/teams/t1');
  assert.deepEqual(calls[0].body, { name: 'Renamed', description: 'd', expected_version: 3 });
  assert.equal(saved.name, 'Renamed');
});

test('addSeat POSTs { seat, expected_version } and returns team and seat', async () => {
  reset(() => ({ status: 201, body: { ok: true, team: team({ version: 4 }), seat: seat('w3') } }));
  const res = await svc.addSeat('t1', { name: 'N', role: 'R', cli: 'claude', model: 'm' }, 3);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, '/api/teams/t1/seats');
  assert.equal(calls[0].body.expected_version, 3);
  assert.equal(calls[0].body.seat.name, 'N');
  assert.equal(res.seat.id, 'w3');
});

test('removeSeat refuses the lead and the last persistent seat; otherwise DELETEs with ?expected_version', async () => {
  reset(() => ({ status: 200, body: { ok: true, team: team({ version: 4 }) } }));
  state.teams = [team()];
  await assert.rejects(() => svc.removeSeat('t1', 'lead', 3), (err) => err.code === 'seat_is_lead');
  const solo = team({ seats: [seat('only'), seat('eph', { is_ephemeral: true })] });
  await assert.rejects(() => svc.removeSeat('t1', 'only', 3, solo), (err) => err.code === 'seat_last');
  assert.equal(calls.length, 0);
  await svc.removeSeat('t1', 'w1', 3);
  assert.equal(calls[0].method, 'DELETE');
  assert.equal(calls[0].url, '/api/teams/t1/seats/w1?expected_version=3');
});

test('cloneTeam POSTs a new team with team id and seat ids stripped', async () => {
  state.teams = [team()];
  reset(({ body }) => ({ status: 200, body: { ok: true, team: { id: 'c1', version: 1, ...body } } }));
  const clone = await svc.cloneTeam('t1', { name: 'Copy' });
  assert.equal(calls[0].url, '/api/teams');
  assert.equal(calls[0].body.id, undefined);
  assert.equal(calls[0].body.name, 'Copy');
  assert.equal(calls[0].body.seats.length, 3, 'ephemeral seats are not cloned');
  for (const s of calls[0].body.seats) assert.equal(s.id, undefined);
  assert.equal(calls[0].body.seats.filter((s) => s.is_lead).length, 1);
  assert.equal(clone.id, 'c1');
});

test('deleteTeam DELETEs the team and clears selections pointing at it', async () => {
  state.teams = [team()];
  state.studioSelectedTeamId = 't1';
  reset(() => ({ status: 200, body: { ok: true } }));
  assert.equal(await svc.deleteTeam(team()), true);
  assert.equal(calls[0].method, 'DELETE');
  assert.equal(calls[0].url, '/api/teams/t1');
  assert.equal(state.studioSelectedTeamId, null);
  assert.equal(state.teams.length, 0);
});

test('renderModelOptionsHtml marks the selected model, escapes, and appends __custom__', () => {
  const html = svc.renderModelOptionsHtml('claude', 'b', ['a', 'b', '<x>'], 'a');
  assert.match(html, /<option value="b" selected>b<\/option>/);
  assert.doesNotMatch(html, /<option value="a" selected>/);
  assert.match(html, /&lt;x&gt;/);
  assert.match(html, /<option value="__custom__">[^<]+<\/option>$/);
  const fallback = svc.renderModelOptionsHtml('claude', 'zzz', ['a', 'b'], 'b');
  assert.match(fallback, /<option value="b" selected>/);
});

test('fetchProviderModels uses the cache, fetches ollama/nvidia once, and returns [] on errors', async () => {
  state.providerModels = { claude: ['c1'] };
  reset(() => ({ status: 200, body: { ok: true, models: ['llama3', { id: 'qwen' }, { name: 'mistral' }, {}] } }));
  assert.deepEqual(await svc.fetchProviderModels('claude'), ['c1']);
  assert.equal(calls.length, 0);
  assert.deepEqual(await svc.fetchProviderModels('ollama'), ['llama3', 'qwen', 'mistral']);
  assert.equal(calls[0].url, '/api/config/test-provider');
  assert.deepEqual(calls[0].body, { provider: 'ollama' });
  assert.deepEqual(state.providerModels.ollama, ['llama3', 'qwen', 'mistral']);
  await svc.fetchProviderModels('ollama');
  assert.equal(calls.length, 1, 'cached after the first fetch');
  reset(() => ({ status: 500, body: { ok: false, error: 'down' } }));
  assert.deepEqual(await svc.fetchProviderModels('nvidia'), []);
  assert.deepEqual(await svc.fetchProviderModels('codex'), []);
});
