'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const a = require('../antibot');

test('jitter tidak berirama tetap dan tetap dalam rentang', () => {
  assert.equal(a.jitterMs(10000, 2000, () => 0), 8000);
  assert.equal(a.jitterMs(10000, 2000, () => 0.5), 10000);
  assert.ok(a.jitterMs(10000, 2000, () => 0.999) <= 12000);
  assert.ok(a.humanClickDelayMs(() => 0) >= 250);
  assert.ok(a.humanClickDelayMs(() => 1) <= 1200);
});
test('OS beda host diperingatkan, OS sama diam', () => {
  assert.equal(a.osMismatch('windows', 'windows'), null);
  assert.equal(a.osMismatch('', 'windows'), null);
  const m = a.osMismatch('mac', 'windows');
  assert.match(m.message, /mudah terdeteksi bot/);
  assert.equal(a.osMismatch('android', 'windows').mobile, true);
});
test('pemanasan profil baru <24 jam saja', () => {
  const now = Date.parse('2027-01-02T10:00:00Z');
  assert.ok(a.warmupStatus({ createdAt: '2027-01-02T09:30:00Z' }, now));
  assert.equal(a.warmupStatus({ createdAt: '2027-01-01T09:00:00Z' }, now), null);
  assert.equal(a.warmupStatus({}, now), null);
});
test('prelude worker menyamakan navigator', () => {
  const s = a.workerPrelude({ cores: 8, mem: 8, platform: 'Win32', locale: 'de-DE', languages: ['de-DE', 'de', 'en'], os: 'windows' });
  assert.match(s, /hardwareConcurrency',8/);
  assert.match(s, /platform',"Win32"/);
  assert.match(s, /language',"de-DE"/);
  assert.match(s, /webdriver',false/);
});
test('restore sesi ditahan sampai override siap', () => {
  const p = a.holdRestorePrefs({ session: { restore_on_startup: 1 }, profile: {} });
  assert.equal(p.session.restore_on_startup, 5);
  assert.equal(p.profile.exit_type, 'Normal');
});
test('WebGPU trade-off jujur', () => { assert.match(a.WEBGPU_NOTE, /navigator\.gpu/); });
