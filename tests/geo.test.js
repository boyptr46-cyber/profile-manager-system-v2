'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { decideGeo, geoMismatch } = require('../geo');

const r = (source, country, extra) => ({ source, ok: true, country, ip: '1.2.3.4', timezone: country === 'DE' ? 'Europe/Berlin' : 'Europe/Vilnius', city: 'X', lat: 1, lon: 2, ...(extra || {}) });
const profil = (extra) => ({ proxyServer: 'http://h:1', country: 'DE', proxyGeo: { country: 'DE' }, ...(extra || {}) });

test('kasus LT vs DE: beda bacaan, negara proxy dipakai, Start tidak diblokir', () => {
  const g = decideGeo([r('ipapi.co', 'LT'), r('ipwho.is', 'DE'), r('geojs', 'LT')], 'DE');
  assert.equal(g.country, 'DE');
  assert.equal(g.timezone, 'Europe/Berlin');
  assert.equal(g.geoDisagreement, true);
  assert.equal(g.geoAllAgreeOther, false);
  assert.match(g.geoWarning, /ipapi\.co: LT/);
  assert.match(g.geoWarning, /ipwho\.is: DE/);
  const mm = geoMismatch(profil(), { ok: true, ...g });
  assert.equal(mm.hard, false);
  assert.equal(mm.kind, 'beda-bacaan');
});

test('semua sepakat negara lain: hard sampai override Noah tersimpan', () => {
  const g = decideGeo([r('ipapi.co', 'LT'), r('ipwho.is', 'LT'), r('geojs', 'LT')], 'DE');
  assert.equal(g.country, 'LT');
  assert.equal(g.geoAllAgreeOther, true);
  assert.equal(geoMismatch(profil(), { ok: true, ...g }).hard, true);
  const mm = geoMismatch(profil({ geoOverrideCountry: 'LT' }), { ok: true, ...g });
  assert.equal(mm.hard, false);
  assert.equal(mm.overridden, true);
  // Override negara lain tidak berlaku untuk negara baru.
  assert.equal(geoMismatch(profil({ geoOverrideCountry: 'FR' }), { ok: true, ...g }).hard, true);
});

test('sumber mati sebagian: yang hidup menentukan, gagal tampil di bacaan', () => {
  const g = decideGeo([
    { source: 'ipapi.co', ok: false, error: 'timeout' },
    r('ipwho.is', 'DE'),
    { source: 'geojs', ok: false, error: 'HTTP 500' },
  ], 'DE');
  assert.equal(g.country, 'DE');
  assert.equal(g.geoDisagreement, false);
  assert.deepEqual(g.geoReadings.map((x) => x.ok), [false, true, false]);
});

test('semua sumber mati: null (server fail-closed)', () => {
  assert.equal(decideGeo([{ source: 'a', ok: false }, { source: 'b', ok: false }], 'DE'), null);
});

test('tanpa negara proxy: mayoritas menang', () => {
  const g = decideGeo([r('a', 'LT'), r('b', 'DE'), r('c', 'DE')], '');
  assert.equal(g.country, 'DE');
  assert.equal(g.geoAllAgreeOther, false);
});
