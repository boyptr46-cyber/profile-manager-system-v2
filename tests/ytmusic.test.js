// Tes lokal modul YouTube Music (v124): node --test tests/
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const yt = require('../ytmusic');

test('platform per profil: lama = spotify, ytmusic hanya bila dipilih', () => {
  assert.equal(yt.normMusicPlatform(undefined), 'spotify');
  assert.equal(yt.normMusicPlatform('spotify'), 'spotify');
  assert.equal(yt.normMusicPlatform('ytmusic'), 'ytmusic');
  assert.equal(yt.normMusicPlatform('lain'), 'spotify');
  assert.equal(yt.normYtList('han'), 'han');
  assert.equal(yt.normYtList(undefined), 'manda');
});

test('daftar terpisah: Manda playlist artis, Han 4 single', () => {
  const s = yt.normYtMusic(null);
  assert.equal(s.manda.artist, 'Manda Mendoan');
  assert.equal(s.han.artist, 'Han Feng Tenzu');
  assert.equal(s.han.songs.length, 4);
  const manda = yt.ytListFor(s, 'manda');
  const han = yt.ytListFor(s, 'han');
  assert.equal(manda.kind, 'artist-playlist');
  assert.deepEqual(manda.songs, []);
  assert.equal(han.kind, 'singles');
  assert.equal(han.songs.length, 4);
  assert.ok(!han.songs.some((x) => /manda/i.test(x)));
});

test('normYtMusic: daftar kosong jatuh ke bawaan, URL asing ditolak', () => {
  const s = yt.normYtMusic({ manda: { artist: '  ', playlistUrl: 'https://jahat.example/x' }, han: { songs: [] } });
  assert.equal(s.manda.artist, 'Manda Mendoan');
  assert.equal(s.manda.playlistUrl, '');
  assert.equal(s.han.songs.length, 4);
  const ok = yt.normYtMusic({ manda: { playlistUrl: 'https://music.youtube.com/playlist?list=PLx' } });
  assert.match(ok.manda.playlistUrl, /music\.youtube\.com/);
  const custom = yt.normYtMusic({ han: { songs: ['A', 'A', ' B '] } });
  assert.deepEqual(custom.han.songs, ['A', 'B']);
});

test('shuffle idempotent: sudah ON jangan diklik', () => {
  assert.equal(yt.shuffleAction({ found: true, on: true }), 'none');
  assert.equal(yt.shuffleAction({ found: true, on: false }), 'click');
  assert.equal(yt.shuffleAction({ found: false }), 'wait');
});

test('repeat all idempotent: all jangan diklik, off 1x, one 2x', () => {
  assert.equal(yt.repeatAction({ found: true, mode: 'all' }), 'none');
  assert.equal(yt.repeatAction({ found: true, mode: 'off' }), 'click');
  assert.equal(yt.repeatAction({ found: true, mode: 'one' }), 'click-twice');
  assert.equal(yt.repeatAction({ found: true, mode: null }), 'wait');
  assert.equal(yt.repeatModeFromLabel('Repeat all'), 'all');
  assert.equal(yt.repeatModeFromLabel('Ulangi semua'), 'all');
  assert.equal(yt.repeatModeFromLabel('Repeat one'), 'one');
  assert.equal(yt.repeatModeFromLabel('Repeat'), 'off');
});

test('paused diputar lagi, playing tidak disentuh, antrean kosong rebuild', () => {
  assert.equal(yt.pausedAction({ hasQueue: true, paused: true, playing: false }), 'play');
  assert.equal(yt.pausedAction({ hasQueue: true, paused: false, playing: true }), 'none');
  assert.equal(yt.pausedAction({ hasQueue: false, paused: true }), 'rebuild');
});

test('melenceng dari daftar Han: konfirmasi 2 cek lalu rebuild', () => {
  const base = {
    enabled: true, hasQueue: true, listKind: 'singles',
    songs: yt.DEFAULT_YT_MUSIC.han.songs, confirmTicks: 2,
  };
  const first = yt.guardDecision({ ...base, currentTitle: 'Lagu Orang Lain', offTicks: 0 });
  assert.equal(first.action, 'confirm-off-list');
  const second = yt.guardDecision({ ...base, currentTitle: 'Lagu Orang Lain', offTicks: first.offTicks });
  assert.equal(second.action, 'rebuild');
  const inList = yt.guardDecision({ ...base, currentTitle: 'White Dragon is Dead', offTicks: 1 });
  assert.equal(inList.action, 'none');
  assert.equal(inList.offTicks, 0);
});

test('Manda: artis berjalan harus Manda, selain itu rebuild sesudah konfirmasi', () => {
  const base = { enabled: true, hasQueue: true, listKind: 'artist-playlist', artist: 'Manda Mendoan', confirmTicks: 2 };
  assert.equal(yt.guardDecision({ ...base, currentArtist: 'Manda Mendoan' }).action, 'none');
  assert.equal(yt.guardDecision({ ...base, currentArtist: 'Artis Lain', offTicks: 1 }).action, 'rebuild');
  // Artis belum terbaca bukan bukti melenceng.
  assert.equal(yt.guardDecision({ ...base, currentArtist: '' }).action, 'none');
});

test('guard: OFF diam, building diam, paused -> play', () => {
  assert.equal(yt.guardDecision({ enabled: false, hasQueue: false }).action, 'off');
  assert.equal(yt.guardDecision({ enabled: true, building: true, hasQueue: false }).action, 'building');
  assert.equal(yt.guardDecision({
    enabled: true, hasQueue: true, listKind: 'singles',
    songs: ['A'], currentTitle: 'A', paused: true, playing: false,
  }).action, 'play');
});

test('URL pencarian lagu Han', () => {
  assert.equal(
    yt.ytSearchUrl(yt.ytSongQuery('White Dragon is Dead', 'Han Feng Tenzu')),
    'https://music.youtube.com/search?q=White%20Dragon%20is%20Dead%20Han%20Feng%20Tenzu',
  );
});
