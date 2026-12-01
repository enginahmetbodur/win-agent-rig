// F3b: Teams Studio can-spawn checkbox, team permission mode select, bypass / halt chips.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const studio = await import('../src/public/js/teams-studio.js');
const svc = await import('../src/public/js/teams-service.js');

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const studioSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/public/js/teams-studio.js'), 'utf8');
const studioCss = fs.readFileSync(path.join(REPO_ROOT, 'src/public/css/studio.css'), 'utf8');

// Fake translator: never depends on English text (the F3b keys are added by another writer).
const fakeT = (key, vars = {}) => (vars && vars.mode !== undefined ? `${key}[${vars.mode}]` : key);

const baseValues = (extra = {}) => ({
  name: 'Back',
  role: 'API',
  cli: 'claude',
  model: 'm',
  system_prompt: '',
  makeLead: false,
  canSpawn: true,
  ...extra,
});

test('seatPatchFromForm sends can_spawn_subagents only when it changed', () => {
  const on = { id: 'w1', can_spawn_subagents: true };
  assert.equal('can_spawn_subagents' in studio.seatPatchFromForm(on, baseValues({ canSpawn: true })), false);
  assert.equal(studio.seatPatchFromForm(on, baseValues({ canSpawn: false })).can_spawn_subagents, false);

  const off = { id: 'w1', can_spawn_subagents: false };
  assert.equal('can_spawn_subagents' in studio.seatPatchFromForm(off, baseValues({ canSpawn: false })), false);
  assert.equal(studio.seatPatchFromForm(off, baseValues({ canSpawn: true })).can_spawn_subagents, true);
});

test('seatPatchFromForm treats a missing can_spawn_subagents as true (server default)', () => {
  const legacy = { id: 'w1' };
  assert.equal('can_spawn_subagents' in studio.seatPatchFromForm(legacy, baseValues({ canSpawn: true })), false);
  assert.equal(studio.seatPatchFromForm(legacy, baseValues({ canSpawn: false })).can_spawn_subagents, false);
});

test('seatPatchFromForm keeps the base fields and adds is_lead only when promoting', () => {
  const patch = studio.seatPatchFromForm({ id: 'w1' }, baseValues());
  assert.deepEqual(patch, { name: 'Back', role: 'API', cli: 'claude', model: 'm', system_prompt: '' });
  assert.equal(studio.seatPatchFromForm({ id: 'w1' }, baseValues({ makeLead: true })).is_lead, true);
});

test('permissionOptions lists inherit + four modes (guarded first), app default in the inherit label, two experimental', () => {
  const opts = studio.permissionOptions('workspace', fakeT);
  assert.deepEqual(opts.map((o) => o.value), ['', 'guarded', 'bypass', 'workspace', 'readonly']);
  assert.equal(opts[0].label, 'studio_permission_inherit[cfg_sec_mode_workspace]');
  assert.deepEqual(opts.map((o) => o.experimental), [false, false, false, true, true]);
  assert.match(opts[3].label, /cfg_sec_mode_workspace/);
  assert.match(opts[3].label, /cfg_sec_experimental/);
  assert.match(opts[4].label, /cfg_sec_mode_readonly/);
  assert.match(opts[4].label, /cfg_sec_experimental/);
  assert.doesNotMatch(opts[1].label, /cfg_sec_experimental/);
  assert.doesNotMatch(opts[2].label, /cfg_sec_experimental/);
});

test('permissionOptions falls back to guarded for an unknown or empty app default', () => {
  assert.equal(studio.permissionOptions('', fakeT)[0].label, 'studio_permission_inherit[cfg_sec_mode_guarded]');
  assert.equal(studio.permissionOptions('nope', fakeT)[0].label, 'studio_permission_inherit[cfg_sec_mode_guarded]');
  assert.equal(studio.permissionOptions(undefined, fakeT)[0].label, 'studio_permission_inherit[cfg_sec_mode_guarded]');
});

test('teamStatusBadgesHtml shows the bypass chip only for an effective bypass mode', () => {
  const bypass = studio.teamStatusBadgesHtml({ effective_permission_mode: 'bypass', permission_mode: '' }, fakeT);
  assert.match(bypass, /class="rig-badge-bypass"/);
  assert.match(bypass, /title="mission_bypass_title"/);
  assert.match(bypass, />mission_bypass_badge</);
  for (const mode of ['workspace', 'readonly', undefined]) {
    const html = studio.teamStatusBadgesHtml({ effective_permission_mode: mode, permission_mode: 'bypass' }, fakeT);
    assert.doesNotMatch(html, /rig-badge-bypass/, `no chip for ${mode}`);
  }
});

test('teamStatusBadgesHtml shows the Paused / Stopped pill from team.halted', () => {
  const paused = studio.teamStatusBadgesHtml({ halted: 'paused' }, fakeT);
  assert.match(paused, /class="rig-pill rig-pill-warn"[^>]*>mission_paused</);
  assert.doesNotMatch(paused, /mission_stopped/);
  const stopped = studio.teamStatusBadgesHtml({ halted: 'stopped' }, fakeT);
  assert.match(stopped, /class="rig-pill rig-pill-danger"[^>]*>mission_stopped</);
  assert.equal(studio.teamStatusBadgesHtml({ halted: null }, fakeT), '');
  assert.equal(studio.teamStatusBadgesHtml({ halted: true }, fakeT), '');
  assert.equal(studio.teamStatusBadgesHtml(null, fakeT), '');
});

test('template seats and the new-seat draft carry can_spawn_subagents: true', () => {
  for (const s of svc.buildTemplateSeats(() => true, (c) => `${c}-m`)) assert.equal(s.can_spawn_subagents, true);
  assert.equal(svc.buildNewSeatDraft(() => true, (c) => `${c}-m`).can_spawn_subagents, true);
});

test('static: the F3b hooks are replaced by the can-spawn checkbox and the permission select', () => {
  assert.equal(studioSrc.includes('<!-- F3b: can-spawn -->'), false);
  assert.equal(studioSrc.includes('<!-- F3b: permission -->'), false);
  assert.match(studioSrc, /id="studioAgentCanSpawn"/);
  assert.match(studioSrc, /aria-describedby="studioAgentCanSpawnHelp"/);
  assert.match(studioSrc, /class="team-edit-permission\b/);
  assert.match(studioSrc, /permission_mode:/, 'the permission mode is sent through saveTeamMeta');
  // 409 "Reload" re-applies the user's values: the checkbox is read and restored with the rest.
  assert.match(studioSrc, /canSpawn: el\.canSpawn \? el\.canSpawn\.checked : true/);
  assert.match(studioSrc, /el\.canSpawn\.checked = v\.canSpawn/);
});

test('static: the legacy onAssignTeamToActiveProject branch is gone', () => {
  assert.equal(studioSrc.includes('onAssignTeamToActiveProject'), false);
  assert.equal(studioSrc.includes('teams_assign_open_project_first'), false);
});

test('static: studio.css guards .hidden for the new classes and uses shadow tokens', () => {
  for (const cls of ['rig-studio-spawn', 'rig-studio-card-name-row', 'rig-studio-chips']) {
    assert.match(studioCss, new RegExp(`\\.${cls}\\.hidden`), `${cls}.hidden guard`);
  }
  assert.equal(/rgba\(27,\s*29,\s*34/.test(studioCss), false, 'raw ink shadows replaced by tokens');
});
