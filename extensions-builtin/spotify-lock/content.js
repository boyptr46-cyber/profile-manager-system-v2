// Spotify Lock (v107, diperbarui v108-v113): kunci shuffle + repeat/
// looping + play tetap ON. Sejak v108 ekstensi ini satu-satunya
// penjaga Play (Makro Play dashboard dihapus perintah Noah), jadi
// tombol Play Liked Songs ikut diklik bila belum ada lagu termuat.
// Di app Spotify tombol-tombol ini suka on/off sendiri (sinkron akun,
// ganti playlist, sesudah iklan). Ekstensi ini mengecek tiap 3 detik
// dan mengklik balik HANYA bila terbaca OFF, dengan jeda antar-klik
// agar tidak berputar klik. Sekalian watchdog iklan stuck: iklan yang
// pause diklik Play, iklan beku tanpa progress di-reload sekali.
// Penjaga jalur Liked Songs (v109, perintah Noah 31 Des 2026): lagu
// yang main harus dari Liked Songs; bila melenceng keluar jalur
// (autoplay/radio sesudah antrean habis, context pindah playlist/
// album/artis), ditarik kembali dengan klik Play hijau Liked Songs,
// lalu shuffle/loop dikunci ulang di putaran cek berikutnya.
(function () {
  'use strict';
  if (window.__spotifyLockProfileManager) return;
  window.__spotifyLockProfileManager = true;
  // Penanda diagnostik: membuktikan content script benar-benar termuat
  // di halaman (cek dataset.pmSpotifyLock di DevTools bila ragu).
  try { document.documentElement.dataset.pmSpotifyLock = 'v113'; } catch (e) {}

  var CHECK_MS = 3000;
  var CLICK_COOLDOWN_MS = 8000;   // jeda klik shuffle/repeat yang sama
  var PLAY_COOLDOWN_MS = 15000;   // jeda klik Play
  var AD_PAUSED_CLICK_MS = 10000; // iklan + tombol Play >10 dtk = stuck
  var AD_FROZEN_RELOAD_MS = 75000;
  var RELOAD_COOLDOWN_MS = 5 * 60 * 1000;
  var YANK_COOLDOWN_MS = 60000;   // jeda tarik-kembali ke Liked Songs
  var YANK_CONFIRM_TICKS = 2;     // melenceng harus terbaca 2x berturut

  // ---- On/off sinkron dengan dashboard (v113, permintaan Noah) ----
  // Ekstensi selalu terpasang; yang di-on/off adalah aksinya.
  // Keadaan dibaca dari server dashboard lokal tiap 5 detik dan
  // tombol kecil di halaman Spotify bisa mengubahnya balik, jadi
  // dashboard dan semua profil selalu sinkron tanpa restart.
  var SYNC_URL = 'http://127.0.0.1:3000/ext-sync/spotify-lock';
  var lockEnabled = null; // null = belum sinkron pertama
  var syncStartedAt = Date.now();
  function renderToggle() {
    try {
      var b = document.getElementById('pm-spotify-lock-toggle');
      if (!b) {
        b = document.createElement('button');
        b.id = 'pm-spotify-lock-toggle';
        b.type = 'button';
        b.title = 'Kunci Shuffle+Loop+Play (sinkron dengan dashboard Profile Manager)';
        b.style.cssText = 'position:fixed;right:12px;bottom:96px;z-index:2147483647;'
          + 'padding:4px 10px;border-radius:999px;border:1px solid rgba(255,255,255,.35);'
          + 'background:rgba(0,0,0,.72);color:#fff;font-size:12px;line-height:1.4;'
          + 'cursor:pointer;opacity:.88';
        b.addEventListener('click', function () {
          var next = lockEnabled !== true;
          lockEnabled = next; renderToggle();
          fetch(SYNC_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: next }),
          }).then(function (r) { return r.json(); })
            .then(function (j) { if (j && typeof j.enabled === 'boolean') { lockEnabled = j.enabled; renderToggle(); } })
            .catch(function () { /* server dashboard mati: keadaan lokal tetap dipakai */ });
        });
        (document.body || document.documentElement).appendChild(b);
      }
      b.textContent = '🔒 Lock: ' + (lockEnabled === null ? '…' : lockEnabled ? 'ON' : 'OFF');
      b.style.color = lockEnabled ? '#1ed760' : '#fff';
    } catch (e) {}
  }
  function syncLock() {
    fetch(SYNC_URL, { method: 'GET' })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (j && typeof j.enabled === 'boolean') lockEnabled = j.enabled;
        renderToggle();
      })
      .catch(function () {
        // Dashboard tidak terjangkau: pakai keadaan terakhir; belum
        // pernah sinkron sama sekali -> anggap ON (bawaan dashboard).
        if (lockEnabled === null && Date.now() - syncStartedAt > 4000) lockEnabled = true;
        renderToggle();
      });
  }
  syncLock();
  setInterval(syncLock, 5000);

  var lastClick = { shuffle: 0, repeat: 0, play: 0, yank: 0 };
  var yankSeen = { trackId: null, count: 0 };
  var adSince = 0, adLastProgress = null, adProgressAt = 0, lastReload = 0;
  var stallProgress = null, stallSince = 0;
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
    if (document.querySelector('[data-testid="context-item-info-title"] a, [data-testid="now-playing-widget"] a[href*="/track/"], [data-testid="now-playing-widget-v2"] a[href*="/track/"]')) return true;
    // Cadangan: metadata mediaSession berisi judul lagu asli (bukan iklan).
    var meta = navigator.mediaSession && navigator.mediaSession.metadata;
    return !!(meta && String(meta.title || '').trim()
      && !/^(advertisement|iklan|sponsored|disponsori)$/i.test(String(meta.title).trim()));
  }
  // Tombol Play HIJAU header Liked Songs = patokan utama (Noah
  // 31 Des 2026): diam/stay atau melenceng -> targetkan ke tombol
  // ini, klik, baru lock shuffle/loop. Labelnya tidak selalu
  // "Play Liked Songs": di profil nyata bisa cuma "Play"/"Pause"
  // generik, jadi kenali dari gabungan: data-testid play-button,
  // BUKAN tombol baris lagu (tracklist-row), ukuran besar, dan
  // latar hijau Spotify. Skor tertinggi yang menang.
  function isGreen(el) {
    try {
      var m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(getComputedStyle(el).backgroundColor || '');
      if (!m) return false;
      var r = +m[1], g = +m[2], b = +m[3];
      return g > 120 && g > r + 40 && g > b + 20;
    } catch (e) { return false; }
  }
  function likedPlayButton() {
    var all = document.querySelectorAll('button[data-testid="play-button"], main button[aria-label]');
    var best = null, bestScore = 0;
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (!visible(el)) continue;
      if (el.closest && el.closest('[data-testid="tracklist-row"]')) continue;
      var l = label(el);
      var st = playState(el);
      if (!st && !/(liked|disukai|favorit)/i.test(l)) continue;
      var score = 0;
      if (el.getAttribute('data-testid') === 'play-button') score += 4;
      if (/(liked|disukai|favorit)/i.test(l)) score += 4;
      if (isGreen(el)) score += 4;
      var r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (r && r.width >= 40 && r.height >= 40) score += 2;
      if (st) score += 1;
      if (score > bestScore) { bestScore = score; best = el; }
    }
    return bestScore >= 5 ? best : null;
  }
  // 'playing' = Liked Songs sedang jalan (label tombol hijau
  // Pause), 'paused' = diam/stay (label Play), null tak terbaca.
  function likedPlayState(el) { return el ? playState(el) : null; }
  function positionText() {
    var el = document.querySelector('[data-testid="playback-position"]');
    return el ? String(el.textContent || '').trim() : '';
  }
  // ---- Penjaga jalur Liked Songs ----
  // Patokan (disepakati Noah): lagu yang sedang main ada di daftar
  // Liked Songs DAN context pemutarannya masih Liked Songs. Tarik
  // kembali hanya bila melenceng TERBUKTI, bukan tebakan, karena
  // klik Play hijau me-restart pemutaran Liked Songs:
  //  (a) halaman Liked Songs terbuka, seluruh daftar termuat
  //      (jumlah baris = total lagu di header), dan lagu yang main
  //      tidak ada di daftar itu; atau
  //  (b) context-link now-playing menunjuk bukan Liked Songs
  //      (playlist/album/artis/track lain) DAN lagu yang main tidak
  //      ada di baris Liked Songs yang sedang termuat.
  // Daftar Liked Songs itu virtual (hanya baris terlihat yang ada di
  // DOM), jadi lagu tidak ketemu di baris termuat BELUM tentu
  // melenceng bila daftarnya panjang dan belum termuat semua:
  // keadaan itu 'unknown', tidak ditarik. Context bukan Liked Songs
  // tapi lagunya sendiri masih lagu Liked juga ditunggu: begitu
  // lagu berikutnya keluar daftar, barulah ditarik.
  function trackIdFromHref(href) {
    var m = /\/track\/([A-Za-z0-9]+)/.exec(String(href || ''));
    return m ? m[1] : null;
  }
  function currentTrackId() {
    var a = document.querySelector('[data-testid="context-item-info-title"] a[href*="/track/"], [data-testid="now-playing-widget"] a[href*="/track/"], [data-testid="now-playing-widget-v2"] a[href*="/track/"]');
    return a ? trackIdFromHref(a.getAttribute('href')) : null;
  }
  function onLikedPage() { return /\/collection\/tracks\b/.test(location.pathname || ''); }
  function likedRowIds() {
    var ids = {}, n = 0;
    var rows = document.querySelectorAll('[data-testid="tracklist-row"] a[href*="/track/"]');
    for (var i = 0; i < rows.length; i++) {
      var id = trackIdFromHref(rows[i].getAttribute('href'));
      if (id && !ids[id]) { ids[id] = true; n++; }
    }
    return { ids: ids, count: n };
  }
  function likedTotalCount() {
    var main = document.querySelector('main');
    var text = main ? String(main.textContent || '').slice(0, 4000) : '';
    var m = /(\d[\d.,]*)\s*(?:songs?|lagu)\b/i.exec(text);
    if (!m) return null;
    var v = Number(m[1].replace(/[.,]/g, ''));
    return Number.isFinite(v) && v > 0 ? v : null;
  }
  // 'liked' | 'other' | null (tidak terbaca). context-item-link di
  // now-playing menunjuk sumber pemutaran (playlist/album/artis),
  // untuk Liked Songs href-nya /collection/tracks.
  function contextKind() {
    var a = document.querySelector('[data-testid="context-item-link"]');
    var href = a ? String(a.getAttribute('href') || '') : '';
    if (!href) return null;
    if (/\/collection\/tracks\b/.test(href)) return 'liked';
    if (/\/(playlist|album|artist|show|episode|track)\//.test(href)) return 'other';
    return null;
  }
  // 'in' masih di jalur, 'out' terbukti melenceng, 'unknown' belum
  // bisa dipastikan (jangan tarik).
  function likedLaneState() {
    var id = currentTrackId();
    if (!id || !onLikedPage()) return { state: 'unknown', trackId: id };
    var rows = likedRowIds();
    if (!rows.count) return { state: 'unknown', trackId: id };
    if (rows.ids[id]) return { state: 'in', trackId: id };
    var total = likedTotalCount();
    if (total != null && rows.count >= total) return { state: 'out', trackId: id };
    if (contextKind() === 'other') return { state: 'out', trackId: id };
    return { state: 'unknown', trackId: id };
  }
  function click(kind, el, now, cooldown) {
    if (now - lastClick[kind] < cooldown) return false;
    lastClick[kind] = now;
    el.click();
    return true;
  }

  function tick() {
    try {
      renderToggle(); // tombol bisa hilang saat Spotify render ulang
      // OFF dari dashboard/tombol ekstensi: diam total (tidak klik
      // apa pun). Belum sinkron pertama: tunggu sebentar agar
      // keadaan OFF tidak dilanggar klik awal.
      if (lockEnabled === false) return;
      if (lockEnabled === null && Date.now() - syncStartedAt <= 4000) return;
      var now = Date.now();
      // Makro Follow Artis lagi jalan di tab ini: jangan klik player
      // bar / reload, bisa menutup menu like atau memotong langkahnya.
      try { if (Number(sessionStorage.getItem('pmMacroBusyUntil') || 0) > now) return; } catch (e) {}
      var shuffle = btn('control-button-shuffle');
      var repeat = btn('control-button-repeat');
      var playpause = btn('control-button-playpause');
      // JANGAN return bila playpause tidak ada/disabled: itu persis
      // keadaan belum ada lagu termuat (player bar abu-abu, progress
      // --:--), dan tombol Play hijau Liked Songs justru harus
      // diklik dari keadaan itu. Bug v107/v108: early-return di sini
      // membuat ekstensi tidak pernah mengklik apa pun sampai ada
      // lagu yang jalan sendiri (laporan Noah 31 Des 2026).
      if (shuffle && shuffleState(shuffle) === false) click('shuffle', shuffle, now, CLICK_COOLDOWN_MS);
      if (repeat) {
        var rs = repeatState(repeat);
        if (rs === 'off' || rs === 'one') click('repeat', repeat, now, CLICK_COOLDOWN_MS);
      }

      var ps = playpause ? playState(playpause) : null;
      var ad = adPlaying();
      if (ad) {
        if (!adSince) { adSince = now; adLastProgress = progressValue(); adProgressAt = now; }
        var prog = progressValue();
        if (prog != null && adLastProgress != null && prog > adLastProgress) { adLastProgress = prog; adProgressAt = now; }
        // Iklan stuck pause: tombol Play nongol terus selama iklan.
        if (playpause && ps === 'paused' && now - adSince >= AD_PAUSED_CLICK_MS) {
          if (click('play', playpause, now, PLAY_COOLDOWN_MS)) adSince = now;
        } else if (now - adProgressAt >= AD_FROZEN_RELOAD_MS && now - lastReload >= RELOAD_COOLDOWN_MS) {
          // Iklan beku total (progress diam >75 dtk): reload sekali.
          try { sessionStorage.setItem('spotifyLockReloadAt', String(now)); } catch (e) {}
          location.reload();
        }
        return;
      }
      adSince = 0; adLastProgress = null; adProgressAt = 0;

      // PATOKAN TOMBOL HIJAU (v110, laporan Noah tetap tidak bisa
      // play): halaman Liked Songs terbuka dan tombol hijau
      // berlabel Play = pemutaran DIAM/stay, apa pun kata player
      // bar. Bug v109: lagu lama masih terbaca hasTrack dan label
      // player bar "Pause" basi (progress --:--) membuat ekstensi
      // mengira sedang main, jadi tombol hijau tidak pernah
      // diklik. Sekarang tombol hijau yang jadi hakim: label Play
      // -> klik dia, lalu shuffle/loop dikunci putaran berikutnya.
      var green = onLikedPage() ? likedPlayButton() : null;
      var greenState = likedPlayState(green);
      if (green && greenState === 'paused') {
        if (click('play', green, now, PLAY_COOLDOWN_MS)) {
          lastClick.shuffle = 0; lastClick.repeat = 0;
          stallProgress = null; stallSince = 0;
        }
        return;
      }
      // Stay beku: mengaku playing tapi progress tidak bergerak
      // >15 dtk (atau posisi --:--): targetkan tombol hijau juga.
      // Jeda yank 60 dtk agar tidak klik berputar saat buffering.
      if (green && ps === 'playing' && hasTrack()) {
        var pv = progressValue();
        if (positionText() === '--:--' || pv == null) {
          if (!stallSince) stallSince = now;
        } else if (stallProgress == null || pv !== stallProgress) {
          stallProgress = pv; stallSince = now;
        }
        if (stallSince && now - stallSince >= 15000) {
          if (click('yank', green, now, YANK_COOLDOWN_MS)) {
            lastClick.shuffle = 0; lastClick.repeat = 0; lastClick.play = now;
            stallProgress = null; stallSince = 0;
          }
          return;
        }
      } else { stallProgress = null; stallSince = 0; }

      // Penjaga jalur Liked Songs: melenceng terbukti 2 putaran
      // berturut untuk lagu yang sama (bukan kedipan sesaat ganti
      // lagu) -> klik Play hijau Liked Songs menarik pemutaran
      // kembali, jeda tarik 60 dtk. Selama dugaan melenceng belum
      // terkonfirmasi, Play lagu yang salah tidak di-resume.
      var lane = hasTrack() ? likedLaneState() : { state: 'unknown', trackId: null };
      if (lane.state === 'out') {
        if (yankSeen.trackId === lane.trackId) yankSeen.count++;
        else yankSeen = { trackId: lane.trackId, count: 1 };
        if (yankSeen.count >= YANK_CONFIRM_TICKS) {
          var likedBtn = likedPlayButton();
          if (likedBtn && click('yank', likedBtn, now, YANK_COOLDOWN_MS)) {
            // Sesudah ditarik kembali, shuffle/loop dikunci ulang
            // tanpa menunggu cooldown klik sebelumnya.
            lastClick.shuffle = 0; lastClick.repeat = 0; lastClick.play = now;
            yankSeen = { trackId: null, count: 0 };
          }
        }
        return;
      }
      yankSeen = { trackId: null, count: 0 };

      // Kunci Play: lagu ada tapi paused -> klik Play (jeda 15 dtk,
      // jadi pause manual sesaat tidak dilawan seketika, tapi profil
      // tidak pernah diam lama).
      if (playpause && ps === 'paused' && hasTrack()) { click('play', playpause, now, PLAY_COOLDOWN_MS); return; }
      // Belum ada lagu termuat (profil baru Start, halaman Liked
      // Songs terbuka, player bar disabled/abu): klik tombol Play
      // hijau-nya supaya musik mulai, pengganti klik awal Makro
      // Play yang sudah dihapus. Label playpause tidak dipercaya di
      // keadaan ini (bisa "Pause" basi padahal tidak ada lagu);
      // yang dijaga hanya mediaSession yang benar-benar playing
      // dengan metadata lagu, agar tidak me-restart lagu yang jalan.
      if (!hasTrack()) {
        var msPlaying = navigator.mediaSession
          && navigator.mediaSession.playbackState === 'playing'
          && navigator.mediaSession.metadata;
        if (!msPlaying) {
          var liked = likedPlayButton();
          if (liked) click('play', liked, now, PLAY_COOLDOWN_MS);
        }
      }
    } catch (e) { /* halaman berubah: putaran berikutnya coba lagi */ }
  }
  setInterval(tick, CHECK_MS);
  setTimeout(tick, 1500);
})();
