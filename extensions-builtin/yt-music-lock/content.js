// YouTube Music Lock (v124, perintah Noah 1 Jan 2027): pindah dari
// Spotify ke YouTube Music TANPA akun/login. Modul terpisah dari
// Spotify Lock, daftar terpisah per profil:
//  - Manda Mendoan: 1 profil, playlist artis (cari artis -> play),
//    shuffle + repeat all dikunci.
//  - Han Feng Tenzu: 1 profil, 4 single dicari lewat pencarian
//    YT Music lalu dimasukkan antrean, play + shuffle ON +
//    repeat all ON.
// Aturan keras: baca state dulu, shuffle/repeat yang sudah ON/all
// JANGAN diklik (klik lagi justru mematikan/menggeser mode).
// Paused diputar lagi. Melenceng dari daftar -> antrean dibangun
// ulang. Status/fase/gagal tampil di tombol kecil (tidak diam).
// Alur fase: idle -> cari -> bangun antrean -> main + penjaga.
(function () {
  'use strict';
  if (window.__ytMusicLockProfileManager) return;
  window.__ytMusicLockProfileManager = true;
  try { document.documentElement.dataset.pmYtMusicLock = 'v132'; } catch (e) {}

  var cfg = window.__PM_YT_MUSIC_CONFIG__ || {};
  var proxyLabel = String(cfg.proxyLabel || '').trim();
  // Profil platform Spotify: ekstensi ini diam total di YT Music.
  var isYtProfile = cfg.musicPlatform === 'ytmusic';
  var listId = cfg.ytList === 'han' ? 'han' : 'manda';
  var settings = cfg.ytMusic && typeof cfg.ytMusic === 'object' ? cfg.ytMusic : {};
  var enabled = settings.enabled !== false;

  var SYNC_URL = 'http://127.0.0.1:3000/ext-sync/yt-music';
  var TICK_MS = 5000;
  function jitter(base, spread) { return Math.round(base + (Math.random() * 2 - 1) * spread); }
  function loop(fn, base, spread) { setTimeout(function () { try { fn(); } catch (e) {} loop(fn, base, spread); }, jitter(base, spread)); }
  function humanClick(el) { if (el) setTimeout(function () { try { el.click(); } catch (e) {} }, 250 + Math.random() * 950); }
  var REBUILD_COOLDOWN_MS = 60000;
  var MAX_REBUILDS = 5;
  var PLAY_COOLDOWN_MS = 15000;

  var state = { phase: 'idle', idx: 0, offTicks: 0, rebuilds: [], lastPlayAt: 0, lastLockAt: 0, status: 'menyiapkan', failed: '' };
  try {
    var saved = JSON.parse(sessionStorage.getItem('pmYtMusicState') || 'null');
    if (saved && saved.listId === listId) {
      state.phase = saved.phase || 'idle';
      state.idx = Number(saved.idx) || 0;
      state.rebuilds = Array.isArray(saved.rebuilds) ? saved.rebuilds : [];
    }
  } catch (e) {}
  function saveState() {
    try {
      sessionStorage.setItem('pmYtMusicState', JSON.stringify({
        listId: listId, phase: state.phase, idx: state.idx, rebuilds: state.rebuilds,
      }));
    } catch (e) {}
  }

  function listCfg() {
    var s = settings || {};
    if (listId === 'han') {
      var han = s.han || {};
      return {
        kind: 'singles', artist: String(han.artist || 'Han Feng Tenzu'),
        songs: Array.isArray(han.songs) && han.songs.length ? han.songs : [
          'White Dragon is Dead', 'Red Dragon Is Comeback',
          'Black Dragon Revolution', 'Life For 4000 Weekly',
        ],
      };
    }
    var manda = s.manda || {};
    return {
      kind: 'artist-playlist', artist: String(manda.artist || 'Manda Mendoan'),
      playlistUrl: String(manda.playlistUrl || ''), songs: [],
    };
  }

  // ---------- tombol status ----------
  var lastPillText = '';
  function renderPill() {
    try {
      var b = document.getElementById('pm-yt-music-toggle');
      if (!b) {
        b = document.createElement('button');
        b.id = 'pm-yt-music-toggle';
        b.type = 'button';
        b.style.cssText = 'position:fixed;right:12px;bottom:96px;z-index:2147483647;'
          + 'padding:4px 10px;border-radius:999px;border:1px solid rgba(255,255,255,.35);'
          + 'background:rgba(0,0,0,.72);color:#fff;font-size:12px;line-height:1.4;'
          + 'cursor:pointer;opacity:.9;max-width:92vw';
        b.addEventListener('click', function () {
          enabled = !enabled; renderPill();
          fetch(SYNC_URL, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: enabled }),
          }).then(function (r) { return r.json(); })
            .then(function (j) { if (j && typeof j.enabled === 'boolean') { enabled = j.enabled; renderPill(); } })
            .catch(function () { /* dashboard mati: keadaan lokal dipakai */ });
        });
        (document.body || document.documentElement).appendChild(b);
      }
      var label = listId === 'han' ? 'Han Feng Tenzu' : 'Manda Mendoan';
      var txt = '▶ YT Music: ' + (enabled ? 'ON' : 'OFF') + ' • ' + label
        + ' • ' + (state.failed ? '⚠ ' + state.failed : state.status)
        + (proxyLabel ? ' • ' + proxyLabel : '');
      b.title = 'YouTube Music Lock (sinkron dashboard Profile Manager)'
        + (cfg.proxyTitle ? ' — ' + cfg.proxyTitle : '')
        + (cfg.profileName ? ' — profil ' + cfg.profileName : '')
        + ' — klik untuk on/off';
      if (txt !== lastPillText) {
        b.textContent = txt;
        b.style.color = state.failed ? '#ff8a80' : enabled ? '#ff5252' : '#fff';
        lastPillText = txt;
      }
    } catch (e) {}
  }

  function syncSettings() {
    fetch(SYNC_URL, { method: 'GET' })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (j && typeof j === 'object') {
          settings = j;
          if (typeof j.enabled === 'boolean') enabled = j.enabled;
        }
        renderPill();
      })
      .catch(function () { renderPill(); });
  }

  // ---------- baca player ----------
  var norm = function (t) {
    return String(t || '').toLowerCase().replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim();
  };
  function playerBar() { return document.querySelector('ytmusic-player-bar'); }
  function currentTitle() {
    var el = document.querySelector('ytmusic-player-bar .title');
    return el ? String(el.textContent || '').trim() : '';
  }
  function currentArtist() {
    var el = document.querySelector('ytmusic-player-bar .byline');
    return el ? String(el.textContent || '').split('•')[0].trim() : '';
  }
  function videoEl() { return document.querySelector('video'); }
  function isPlaying() {
    var v = videoEl();
    return !!(v && !v.paused && !v.ended && v.readyState > 2);
  }
  function isPaused() {
    var v = videoEl();
    return !!(v && v.paused && currentTitle());
  }
  function hasQueue() {
    if (currentTitle()) return true;
    return document.querySelectorAll('ytmusic-player-queue-item').length > 0;
  }
  function findButton(selectors) {
    for (var i = 0; i < selectors.length; i++) {
      var el = document.querySelector(selectors[i]);
      if (el) return el;
    }
    return null;
  }
  function shuffleButton() {
    return findButton([
      'ytmusic-player-bar tp-yt-paper-icon-button.shuffle',
      'ytmusic-player-bar button[aria-label*="huffle"]',
      'ytmusic-player-bar button[aria-label*="cak"]',
    ]);
  }
  function repeatButton() {
    return findButton([
      'ytmusic-player-bar tp-yt-paper-icon-button.repeat',
      'ytmusic-player-bar button[aria-label*="epeat"]',
      'ytmusic-player-bar button[aria-label*="lang"]',
    ]);
  }
  function repeatMode(btn) {
    if (!btn) return null;
    var label = String(btn.getAttribute('aria-label') || btn.getAttribute('title') || '').toLowerCase();
    var pressed = btn.getAttribute('aria-pressed') === 'true';
    if (/(one|1|satu)/.test(label) && /(repeat|ulang)/.test(label)) return 'one';
    if (/(all|semua)/.test(label) && /(repeat|ulang)/.test(label)) return 'all';
    // Label polos "Repeat/Ulangi": aria-pressed membedakan off vs all
    // di sebagian bahasa; tanpa pressed = off.
    if (/(repeat|ulang)/.test(label)) return pressed ? 'all' : 'off';
    return null;
  }

  // Kunci shuffle ON + repeat all, idempotent: yang sudah sesuai
  // tidak diklik sama sekali.
  function lockShuffleRepeat() {
    var now = Date.now();
    if (now - state.lastLockAt < 4000) return;
    var sh = shuffleButton();
    if (sh && sh.getAttribute('aria-pressed') !== 'true') {
      humanClick(sh); state.lastLockAt = now; return;
    }
    var rp = repeatButton();
    var mode = repeatMode(rp);
    if (rp && mode === 'off') { humanClick(rp); state.lastLockAt = now; }
    else if (rp && mode === 'one') {
      // one -> off -> all: klik pertama sekarang, klik kedua di cek
      // berikutnya sesudah mode terbaca off (tidak klik membabi buta).
      humanClick(rp); state.lastLockAt = now;
    }
    // mode 'all' atau tidak terbaca: jangan klik.
  }

  function clickPlay() {
    var now = Date.now();
    if (now - state.lastPlayAt < PLAY_COOLDOWN_MS) return false;
    var btn = findButton([
      'ytmusic-player-bar #play-pause-button',
      'ytmusic-player-bar tp-yt-paper-icon-button.play-pause-button',
    ]);
    if (btn) { humanClick(btn); state.lastPlayAt = now; return true; }
    var v = videoEl();
    if (v && v.paused) { v.play().catch(function () {}); state.lastPlayAt = now; return true; }
    return false;
  }

  // ---------- bangun antrean ----------
  function goSearch(query) {
    location.href = 'https://music.youtube.com/search?q=' + encodeURIComponent(query);
  }
  function resultRows() {
    return Array.prototype.slice.call(document.querySelectorAll('ytmusic-responsive-list-item-renderer'));
  }
  function rowTitle(row) {
    var a = row.querySelector('a.yt-simple-endpoint, .title a, yt-formatted-string.title');
    return a ? String(a.textContent || '').trim() : '';
  }
  function rowSubtitle(row) {
    var el = row.querySelector('.secondary-flex-columns, .subtitle, yt-formatted-string.subtitle');
    return el ? String(el.textContent || '').trim() : '';
  }
  function findRow(wantTitle, wantKind) {
    var rows = resultRows();
    var want = norm(wantTitle);
    var fallback = null;
    for (var i = 0; i < rows.length; i++) {
      var title = norm(rowTitle(rows[i]));
      var sub = rowSubtitle(rows[i]).toLowerCase();
      var kindOk = !wantKind
        || (wantKind === 'artist' && /(artist|artis|channel|saluran)/.test(sub))
        || (wantKind === 'song' && /(song|lagu|single|video)/.test(sub));
      if (title === want && kindOk) return rows[i];
      if (!fallback && title && (title.indexOf(want) >= 0 || want.indexOf(title) >= 0) && kindOk) fallback = rows[i];
    }
    return fallback;
  }
  function clickRowPlay(row) {
    var play = row.querySelector('ytmusic-play-button-renderer, tp-yt-paper-icon-button[aria-label*="lay"], tp-yt-paper-icon-button[aria-label*="utar"]');
    if (play) { play.click(); return true; }
    var link = row.querySelector('a.yt-simple-endpoint, .title a');
    if (link) { link.click(); return true; }
    return false;
  }
  function addRowToQueue(row, done) {
    var menuBtn = row.querySelector('ytmusic-menu-renderer tp-yt-paper-icon-button, tp-yt-paper-icon-button[aria-label*="enu"], tp-yt-paper-icon-button[aria-label*="ainnya"]');
    if (!menuBtn) { done(false); return; }
    menuBtn.click();
    setTimeout(function () {
      var items = document.querySelectorAll('ytmusic-menu-service-item-renderer, tp-yt-paper-item');
      for (var i = 0; i < items.length; i++) {
        var t = String(items[i].textContent || '').toLowerCase();
        if (/add to queue|tambahkan ke antrean|tambah ke antrean/.test(t)) {
          items[i].click(); done(true); return;
        }
      }
      try { document.body.click(); } catch (e) {}
      done(false);
    }, 900);
  }

  function startBuild(reason) {
    var now = Date.now();
    state.rebuilds = state.rebuilds.filter(function (t) { return now - t < 10 * 60 * 1000; });
    if (state.rebuilds.length >= MAX_REBUILDS) {
      state.failed = 'gagal bangun antrean berulang (' + reason + '), jeda dulu';
      state.phase = 'playing'; saveState(); renderPill();
      return;
    }
    state.rebuilds.push(now);
    state.failed = '';
    state.offTicks = 0;
    state.idx = 0;
    state.phase = 'build';
    state.status = 'bangun antrean (' + reason + ')';
    saveState(); renderPill();
    buildStep();
  }

  function buildStep() {
    var list = listCfg();
    if (list.kind === 'artist-playlist') {
      if (list.playlistUrl && location.href.indexOf(list.playlistUrl) !== 0) {
        state.status = 'buka playlist ' + list.artist;
        saveState(); renderPill();
        location.href = list.playlistUrl;
        return;
      }
      if (/\/search/.test(location.pathname)) {
        var row = findRow(list.artist, 'artist');
        if (row) {
          state.status = 'buka artis ' + list.artist;
          state.phase = 'artist-page'; saveState(); renderPill();
          var link = row.querySelector('a.yt-simple-endpoint, .title a');
          if (link) link.click(); else clickRowPlay(row);
          return;
        }
        state.status = 'menunggu hasil cari ' + list.artist;
        renderPill(); return;
      }
      if (list.playlistUrl || /\/(browse|channel|playlist)/.test(location.pathname)) {
        state.phase = 'artist-page'; saveState();
        artistPageStep(); return;
      }
      state.status = 'cari artis ' + list.artist;
      saveState(); renderPill();
      goSearch(list.artist);
      return;
    }
    // Han: 4 single satu-satu lewat pencarian.
    if (state.idx >= list.songs.length) {
      state.phase = 'playing';
      state.status = 'antrean ' + list.songs.length + ' lagu siap';
      saveState(); renderPill();
      lockShuffleRepeat();
      if (isPaused()) clickPlay();
      return;
    }
    var title = list.songs[state.idx];
    var query = title + ' ' + list.artist;
    if (!/\/search/.test(location.pathname)
      || decodeURIComponent(location.search).toLowerCase().indexOf(title.toLowerCase()) < 0) {
      state.status = 'cari ' + (state.idx + 1) + '/' + list.songs.length + ': ' + title;
      saveState(); renderPill();
      goSearch(query);
      return;
    }
    var songRow = findRow(title, 'song') || findRow(title, null);
    if (!songRow) {
      state.status = 'menunggu hasil cari: ' + title;
      renderPill(); return;
    }
    if (state.idx === 0) {
      // Lagu pertama langsung diputar (antrean mulai dari sini).
      state.status = 'putar: ' + title;
      state.idx = 1; saveState(); renderPill();
      if (!clickRowPlay(songRow)) {
        state.failed = 'tombol putar tidak ketemu: ' + title;
        renderPill();
      }
      return;
    }
    state.status = 'antrekan ' + (state.idx + 1) + '/' + list.songs.length + ': ' + title;
    renderPill();
    addRowToQueue(songRow, function (ok) {
      if (ok) {
        state.idx += 1; state.failed = '';
      } else {
        // Gagal antrekan satu lagu: catat tampil, lanjut lagu
        // berikutnya supaya tidak macet diam di satu lagu.
        state.failed = 'gagal antrekan: ' + title;
        state.idx += 1;
      }
      saveState(); renderPill();
      setTimeout(buildStep, 1200);
    });
  }

  function artistPageStep() {
    var list = listCfg();
    var play = findButton([
      'ytmusic-detail-header-renderer ytmusic-play-button-renderer',
      'ytmusic-immersive-header-renderer ytmusic-play-button-renderer',
      'ytmusic-play-button-renderer',
      'button[aria-label="Play"]', 'button[aria-label="Putar"]',
      'button[aria-label="Shuffle"]', 'button[aria-label="Acak"]',
    ]);
    if (play) {
      state.phase = 'playing';
      state.status = 'playlist ' + list.artist + ' jalan';
      saveState(); renderPill();
      if (!isPlaying()) play.click();
      setTimeout(lockShuffleRepeat, 2500);
      return;
    }
    state.status = 'menunggu tombol putar ' + list.artist;
    renderPill();
  }

  // ---------- penjaga saat main ----------
  function inListNow() {
    var list = listCfg();
    if (list.kind === 'singles') {
      var cur = norm(currentTitle());
      if (!cur) return null;
      return list.songs.some(function (s) {
        var w = norm(s);
        return cur === w || cur.indexOf(w) >= 0 || w.indexOf(cur) >= 0;
      });
    }
    var artist = norm(currentArtist());
    if (!artist) return null;
    var want = norm(list.artist);
    return artist.indexOf(want) >= 0 || want.indexOf(artist) >= 0;
  }

  function guardTick() {
    if (!hasQueue()) {
      state.status = 'antrean kosong';
      renderPill();
      startBuild('antrean kosong');
      return;
    }
    lockShuffleRepeat();
    var inside = inListNow();
    if (inside === false) {
      state.offTicks += 1;
      state.status = 'melenceng dari daftar (' + state.offTicks + '/2)';
      renderPill();
      if (state.offTicks >= 2) startBuild('melenceng dari daftar');
      return;
    }
    state.offTicks = 0;
    if (isPaused()) {
      state.status = 'paused, diputar lagi';
      renderPill();
      clickPlay();
      return;
    }
    state.status = isPlaying() ? 'main: ' + currentTitle() : 'menyiapkan putar';
    if (state.failed && isPlaying()) state.failed = '';
    renderPill();
  }

  function tick() {
    renderPill();
    if (!isYtProfile || !enabled) {
      state.status = !isYtProfile ? 'profil Spotify, diam' : 'OFF';
      renderPill();
      return;
    }
    if (state.phase === 'build') { buildStep(); return; }
    if (state.phase === 'artist-page') { artistPageStep(); return; }
    if (state.phase === 'playing') { guardTick(); return; }
    // idle: antrean sudah jalan sesuai daftar = langsung jaga,
    // selain itu bangun dari awal.
    if (hasQueue() && inListNow() === true) {
      state.phase = 'playing'; saveState(); guardTick(); return;
    }
    startBuild('mulai');
  }

  renderPill();
  syncSettings();
  loop(syncSettings, 10000, 2500);
  setTimeout(tick, 2500);
  loop(tick, TICK_MS, 1500);
})();
