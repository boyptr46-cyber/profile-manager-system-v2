// Spotify Lock (v107, diperbarui v108): kunci shuffle + repeat/
// looping + play tetap ON. Sejak v108 ekstensi ini satu-satunya
// penjaga Play (Makro Play dashboard dihapus perintah Noah), jadi
// tombol Play Liked Songs ikut diklik bila belum ada lagu termuat.
// Di app Spotify tombol-tombol ini suka on/off sendiri (sinkron akun,
// ganti playlist, sesudah iklan). Ekstensi ini mengecek tiap 3 detik
// dan mengklik balik HANYA bila terbaca OFF, dengan jeda antar-klik
// agar tidak berputar klik. Sekalian watchdog iklan stuck: iklan yang
// pause diklik Play, iklan beku tanpa progress di-reload sekali.
(function () {
  'use strict';
  if (window.__spotifyLockProfileManager) return;
  window.__spotifyLockProfileManager = true;

  var CHECK_MS = 3000;
  var CLICK_COOLDOWN_MS = 8000;   // jeda klik shuffle/repeat yang sama
  var PLAY_COOLDOWN_MS = 15000;   // jeda klik Play
  var AD_PAUSED_CLICK_MS = 10000; // iklan + tombol Play >10 dtk = stuck
  var AD_FROZEN_RELOAD_MS = 75000;
  var RELOAD_COOLDOWN_MS = 5 * 60 * 1000;

  var lastClick = { shuffle: 0, repeat: 0, play: 0 };
  var adSince = 0, adLastProgress = null, adProgressAt = 0, lastReload = 0;
  try { lastReload = Number(sessionStorage.getItem('spotifyLockReloadAt') || 0) || 0; } catch (e) {}

  function visible(el) {
    if (!el || el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
    var r = el.getClientRects && el.getClientRects();
    return !!(r && r.length) && getComputedStyle(el).visibility !== 'hidden';
  }
  function btn(testid) {
    var el = document.querySelector('[data-testid="' + testid + '"]');
    return visible(el) ? el : null;
  }
  function label(el) { return String((el && (el.getAttribute('aria-label') || el.title)) || '').trim(); }

  // Shuffle ON terbaca dari aria-checked=true, atau label "Disable
  // shuffle"/"Matikan acak". OFF dari aria-checked=false / label Enable.
  function shuffleState(el) {
    if (!el) return null;
    var checked = el.getAttribute('aria-checked');
    if (checked === 'true') return true;
    if (checked === 'false') return false;
    var l = label(el).toLowerCase();
    if (/disable|turn off|matikan|nonaktifkan/.test(l)) return true;
    if (/enable|turn on|aktifkan|nyalakan/.test(l)) return false;
    if (el.classList && [...el.classList].some(function (c) { return /active/i.test(c); })) return true;
    return null; // tidak terbaca: jangan klik buta
  }
  // Repeat berputar off -> all -> one -> off. Yang dikunci: repeat-all.
  // Label: "Enable repeat"=off, "Enable repeat one"=all (sudah benar),
  // "Disable repeat"=one (klik 2x lewat off menuju all, dicek ulang
  // tiap putaran, bukan klik dobel buta).
  function repeatState(el) {
    if (!el) return null;
    var l = label(el).toLowerCase();
    if (/repeat one|ulangi satu|putar ulang satu/.test(l) && /enable|aktifkan/.test(l)) return 'all';
    if (/disable repeat|matikan ulangi|nonaktifkan ulangi/.test(l)) return 'one';
    if (/enable repeat|aktifkan ulangi|nyalakan ulangi/.test(l)) return 'off';
    var checked = el.getAttribute('aria-checked');
    if (checked === 'true') return 'all';
    if (checked === 'false') return 'off';
    return null;
  }
  function playState(el) {
    if (!el) return null;
    var l = label(el);
    if (/^(pause|jeda|pausa|pausar|pauze|anhalten|pausieren|keskeyt|pauza|duraklat)\b/i.test(l)) return 'playing';
    if (/^(play|putar|mainkan|wiedergabe|abspielen|lecture|reproducir|spela|afspelen|riproduci|toista|çal|tocar|reproduzir)\b/i.test(l)) return 'paused';
    return null;
  }
  function adPlaying() {
    var adEl = document.querySelector('[data-testid="ad-countdown"], [data-testid*="advertisement" i], [aria-label="Advertisement" i], [aria-label="Iklan" i]');
    if (visible(adEl)) return true;
    var meta = navigator.mediaSession && navigator.mediaSession.metadata;
    if (meta && /^(advertisement|iklan|sponsored|disponsori)$/i.test(String(meta.title || '').trim())) return true;
    return false;
  }
  function progressValue() {
    var prog = document.querySelector('[data-testid="playback-progressbar"] [role="slider"], [data-testid="playback-progressbar"] input');
    if (!prog) return null;
    var v = Number(prog.getAttribute('aria-valuenow') || prog.value);
    return Number.isFinite(v) ? v : null;
  }
  function hasTrack() {
    return !!document.querySelector('[data-testid="context-item-info-title"] a, [data-testid="now-playing-widget"] a[href*="/track/"]');
  }
  function click(kind, el, now, cooldown) {
    if (now - lastClick[kind] < cooldown) return false;
    lastClick[kind] = now;
    el.click();
    return true;
  }

  function tick() {
    try {
      var now = Date.now();
      // Makro Follow Artis lagi jalan di tab ini: jangan klik player
      // bar / reload, bisa menutup menu like atau memotong langkahnya.
      try { if (Number(sessionStorage.getItem('pmMacroBusyUntil') || 0) > now) return; } catch (e) {}
      var shuffle = btn('control-button-shuffle');
      var repeat = btn('control-button-repeat');
      var playpause = btn('control-button-playpause');
      if (!playpause) return; // player belum siap / belum login

      if (shuffle && shuffleState(shuffle) === false) click('shuffle', shuffle, now, CLICK_COOLDOWN_MS);
      if (repeat) {
        var rs = repeatState(repeat);
        if (rs === 'off' || rs === 'one') click('repeat', repeat, now, CLICK_COOLDOWN_MS);
      }

      var ps = playState(playpause);
      var ad = adPlaying();
      if (ad) {
        if (!adSince) { adSince = now; adLastProgress = progressValue(); adProgressAt = now; }
        var prog = progressValue();
        if (prog != null && adLastProgress != null && prog > adLastProgress) { adLastProgress = prog; adProgressAt = now; }
        // Iklan stuck pause: tombol Play nongol terus selama iklan.
        if (ps === 'paused' && now - adSince >= AD_PAUSED_CLICK_MS) {
          if (click('play', playpause, now, PLAY_COOLDOWN_MS)) adSince = now;
        } else if (now - adProgressAt >= AD_FROZEN_RELOAD_MS && now - lastReload >= RELOAD_COOLDOWN_MS) {
          // Iklan beku total (progress diam >75 dtk): reload sekali.
          try { sessionStorage.setItem('spotifyLockReloadAt', String(now)); } catch (e) {}
          location.reload();
        }
        return;
      }
      adSince = 0; adLastProgress = null; adProgressAt = 0;

      // Kunci Play: lagu ada tapi paused -> klik Play (jeda 15 dtk,
      // jadi pause manual sesaat tidak dilawan seketika, tapi profil
      // tidak pernah diam lama).
      if (ps === 'paused' && hasTrack()) { click('play', playpause, now, PLAY_COOLDOWN_MS); return; }
      // Belum ada lagu termuat (profil baru Start, halaman Liked
      // Songs terbuka): klik tombol Play hijau-nya supaya musik
      // mulai, pengganti klik awal Makro Play yang sudah dihapus.
      if (ps !== 'playing' && !hasTrack()) {
        var liked = document.querySelector('button[data-testid="play-button"][aria-label="Play Liked Songs"]');
        if (visible(liked)) click('play', liked, now, PLAY_COOLDOWN_MS);
      }
    } catch (e) { /* halaman berubah: putaran berikutnya coba lagi */ }
  }
  setInterval(tick, CHECK_MS);
  setTimeout(tick, 1500);
})();
