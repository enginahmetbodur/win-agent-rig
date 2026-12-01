// F7: guarded permission mode in the UI (options, badge, seat tags, extra allowed folders).
import test from 'node:test';
import assert from 'node:assert/strict';

const { permissionModeOptions, normalizeConfig, normalizeSecurity, parseDirLines } = await import(
  '../src/public/js/config.js'
);
const { guardBadgeFor, seatConfinementTag } = await import('../src/public/js/team-halt.js');
const { permissionOptions, confinementTagHtml, teamStatusBadgesHtml } = await import(
  '../src/public/js/teams-studio.js'
);
const { DICTS } = await import('../src/public/js/i18n.js');

test('F7 modes: guarded is the first option and all four modes have a label and a description in en and tr', () => {
  for (const lang of ['en', 'tr']) {
    const tr = (k) => DICTS[lang][k] ?? k;
    const opts = permissionModeOptions(tr);
    assert.deepEqual(opts.map((o) => o.value), ['guarded', 'bypass', 'workspace', 'readonly']);
    for (const o of opts) {
      assert.ok(DICTS[lang][`cfg_sec_mode_${o.value}`], `${lang} label ${o.value}`);
      assert.ok(DICTS[lang][`cfg_sec_mode_${o.value}_desc`], `${lang} desc ${o.value}`);
      assert.equal(o.label, DICTS[lang][`cfg_sec_mode_${o.value}`]);
      assert.equal(o.desc, DICTS[lang][`cfg_sec_mode_${o.value}_desc`]);
    }
    assert.deepEqual(opts.filter((o) => o.experimental).map((o) => o.value), ['workspace', 'readonly']);
  }
  assert.equal(DICTS.en.cfg_sec_mode_guarded, 'Guarded (recommended)');
  assert.equal(DICTS.tr.cfg_sec_mode_guarded, 'Korumalı (önerilen)');
  // The team editor select offers it too, right after "inherit".
  const team = permissionOptions('guarded', (k) => k);
  assert.deepEqual(team.map((o) => o.value), ['', 'guarded', 'bypass', 'workspace', 'readonly']);
});

test('F7 badge: bypass mode gives the bypass badge; guarded with an unconfined seat gives the partial badge with the seat names; guarded with only confined seats gives none', () => {
  assert.deepEqual(guardBadgeFor({ effective_permission_mode: 'bypass', seats: [] }), { kind: 'bypass', names: [] });
  const seats = [
    { id: 'a', name: 'Lead', confinement: 'confined' },
    { id: 'b', name: 'Coder', confinement: 'none' },
    { id: 'c', name: 'Probe', confinement: 'none', is_ephemeral: true },
    { id: 'd', name: 'Tester', confinement: 'none' },
  ];
  assert.deepEqual(guardBadgeFor({ effective_permission_mode: 'guarded', seats }), {
    kind: 'partial',
    names: ['Coder', 'Tester'],
  });
  assert.deepEqual(
    guardBadgeFor({ effective_permission_mode: 'guarded', seats: [seats[0], seats[2]] }),
    { kind: 'none', names: [] }
  );
  assert.equal(guardBadgeFor({ effective_permission_mode: 'readonly', seats }).kind, 'none');
  assert.equal(guardBadgeFor(null).kind, 'none');
  assert.equal(guardBadgeFor({ effective_permission_mode: 'guarded' }).kind, 'none');
  // Team card chip follows the same decision, escaped.
  const html = teamStatusBadgesHtml(
    { effective_permission_mode: 'guarded', seats: [{ id: 'x', name: '<b>', confinement: 'none' }] },
    (k, v) => (v ? `${k}:${v.names}` : k)
  );
  assert.ok(html.includes('mission_partly_guarded'));
  assert.ok(!html.includes('<b>'));
});

test('F7 seat tag: none and unsupported get their tags outside bypass; nothing in bypass or when confinement is missing', () => {
  assert.deepEqual(seatConfinementTag({ confinement: 'none' }, 'guarded'), { key: 'seat_not_confined', tone: 'muted' });
  assert.deepEqual(seatConfinementTag({ confinement: 'unsupported' }, 'readonly'), {
    key: 'seat_unsupported',
    tone: 'warn',
  });
  assert.equal(seatConfinementTag({ confinement: 'none' }, 'bypass'), null);
  assert.equal(seatConfinementTag({ confinement: 'unsupported' }, 'bypass'), null);
  assert.equal(seatConfinementTag({ confinement: 'confined' }, 'guarded'), null);
  assert.equal(seatConfinementTag({}, 'guarded'), null);
  assert.equal(seatConfinementTag(null, 'guarded'), null);
  assert.match(confinementTagHtml({ confinement: 'unsupported' }, 'guarded', (k) => k), /confine-tag--warn">seat_unsupported</);
  assert.equal(confinementTagHtml({ confinement: 'none' }, 'bypass'), '');
  for (const lang of ['en', 'tr']) {
    for (const k of ['seat_not_confined', 'seat_unsupported', 'mission_partly_guarded', 'mission_not_confined']) {
      assert.ok(DICTS[lang][k], `${lang}.${k}`);
    }
  }
});

test('F7 settings: extra_allowed_dirs is read from and written to the security config, trimmed, without empty lines', () => {
  assert.deepEqual(normalizeConfig({}).security.extra_allowed_dirs, []);
  assert.equal(normalizeConfig({}).security.permission_mode, 'guarded');
  const cfg = normalizeConfig({
    security: { permission_mode: 'guarded', extra_allowed_dirs: ['  C:\\shared\\pkgs ', '', '  ', 'D:\\x', 'D:\\x', 7] },
  });
  assert.deepEqual(cfg.security.extra_allowed_dirs, ['C:\\shared\\pkgs', 'D:\\x']);
  assert.equal(cfg.security.permission_mode, 'guarded');
  assert.deepEqual(normalizeSecurity({ extra_allowed_dirs: 'C:\\x' }).extra_allowed_dirs, []);
  // Text field -> draft array (what is written on save).
  assert.deepEqual(parseDirLines('  /a/b \r\n\r\n/c\n   \n/a/b'), ['/a/b', '/c']);
  assert.deepEqual(parseDirLines(''), []);
  // Idempotent: a saved draft normalizes to itself.
  const once = normalizeConfig({ security: { extra_allowed_dirs: parseDirLines(' /a \n\n/b ') } });
  assert.deepEqual(normalizeConfig(once), once);
});
