// Spotify Lock (v107, diperbarui v108-v123): kunci shuffle + repeat/
// looping + play tetap ON. Sejak v108 ekstensi ini satu-satunya
// penjaga Play (Makro Play dashboard dihapus perintah Noah), jadi
// tombol Play Liked Songs ikut diklik bila belum ada lagu termuat.
// Di app Spotify tombol-tombol ini suka on/off sendiri (sinkron akun,
// ganti playlist, sesudah iklan). Ekstensi ini mengecek tiap 10 detik
// (v119, permintaan Noah: auto cek 10 detik agar tidak membebani RAM
// bila banyak profil jalan bareng; cek pertama tetap 1,5 detik
// sesudah halaman termuat supaya profil baru Start langsung jalan)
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
  try { document.documentElement.dataset.pmSpotifyLock = 'v132'; } catch (e) {}
  // Label IP proxy profil ini (v118, permintaan Noah): diisi server
  // lewat config.js salinan ekstensi per profil, ditampilkan di
  // tombol gembok supaya terlihat proxy yang mana. Tanpa kredensial.
  var pmCfg = window.__PM_SPOTIFY_LOCK_CONFIG__ || {};
  // v124: profil platform YouTube Music -> Spotify Lock diam total
  // (modul YT Music yang menjaga; dua penjaga jangan bentrok).
  var isYtProfile = pmCfg.musicPlatform === 'ytmusic';
  var proxyLabel = String(pmCfg.proxyLabel || '').trim();

  var CHECK_MS = 10000;           // auto cek 10 dtk (v119, hemat RAM)
  var CLICK_COOLDOWN_MS = 8000;   // jeda klik shuffle/repeat yang sama
  var PLAY_COOLDOWN_MS = 15000;   // jeda klik Play
  var AD_PAUSED_CLICK_MS = 10000; // iklan + tombol Play >10 dtk = stuck
  var AD_NEXT_MS = 20000;         // iklan beku/di ujung >20 dtk: coba Next
  var AD_FROZEN_RELOAD_MS = 40000; // masih beku >40 dtk: reload (dulu 75)
  var RELOAD_COOLDOWN_MS = 2 * 60 * 1000; // dulu 5 menit
  var YANK_COOLDOWN_MS = 25000;   // jeda tarik-kembali ke Liked Songs
  var YANK_CONFIRM_TICKS = 2;     // melenceng harus terbaca 2x berturut
  // Radar diam/blank (v122, permintaan Noah 31 Des 2026): ekstensi
  // tidak boleh diam saja bila tidak ada suara play, halaman blank,
  // atau macet. "Ada suara" tidak bisa didengar ekstensi, patokannya
  // progress lagu benar-benar bergerak. Diam/blank melewati ambang
  // sesudah usaha klik/navigasi biasa gagal -> auto refresh, dengan
  // cooldown + batas beruntun agar tidak reload berputar membebani.
  var RADAR_BLANK_RELOAD_MS = 25000;
  var RADAR_SILENT_RELOAD_MS = 40000;
  var RADAR_RELOAD_COOLDOWN_MS = 60000;
  var RADAR_MAX_RELOADS = 5;
  var radarBootAt = Date.now(), radarSilentSince = 0;
  var radarLastProgress = null, radarProgressAt = 0, radarWarn = false;
  var radarReloadAt = 0, radarReloadCount = 0;
  try {
    radarReloadAt = Number(sessionStorage.getItem('pmRadarReloadAt') || 0) || 0;
    radarReloadCount = Number(sessionStorage.getItem('pmRadarReloadCount') || 0) || 0;
  } catch (e) {}

  // ---- On/off sinkron dengan dashboard (v113, permintaan Noah) ----
  // Ekstensi selalu terpasang; yang di-on/off adalah aksinya.
  // Keadaan dibaca dari server dashboard lokal tiap 10 detik
  // (v119, disamakan dengan auto cek agar hemat RAM) dan tombol
  // kecil di halaman Spotify bisa mengubahnya balik, jadi
  // dashboard dan semua profil selalu sinkron tanpa restart.
  var SYNC_URL = 'http://127.0.0.1:3000/ext-sync/spotify-lock';
  var SYNC_MS = 10000;
  function jitter(base, spread) { return Math.round(base + (Math.random() * 2 - 1) * spread); }
  function loop(fn, base, spread) { setTimeout(function () { try { fn(); } catch (e) {} loop(fn, base, spread); }, jitter(base, spread)); }
  var lockEnabled = null; // null = belum sinkron pertama
  var syncStartedAt = Date.now();
  var lastToggleEl = null, lastToggleText = ''; // hemat RAM (v119)
  function renderToggle() {
    try {
      var b = document.getElementById('pm-spotify-lock-toggle');
      if (!b) {
        b = document.createElement('button');
        b.id = 'pm-spotify-lock-toggle';
        b.type = 'button';
        b.title = 'Kunci Shuffle+Loop+Play (sinkron dengan dashboard Profile Manager)'
          + (pmCfg.proxyTitle ? ' — ' + pmCfg.proxyTitle : '')
          + (pmCfg.profileName ? ' — profil ' + pmCfg.profileName : '');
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
      // Hanya sentuh DOM bila teksnya berubah atau tombolnya baru
      // (Spotify render ulang): menulis textContent/style tiap cek
      // memicu layout ulang di semua profil (v119, hemat RAM).
      var txt = '🔒 Lock: ' + (lockEnabled === null ? '…' : lockEnabled ? 'ON' : 'OFF')
        + (proxyLabel ? ' • ' + proxyLabel : '')
        + (radarWarn ? ' • ⚠ radar' : '');
      if (b !== lastToggleEl || txt !== lastToggleText) {
        b.textContent = txt;
        b.style.color = lockEnabled ? '#1ed760' : '#fff';
        lastToggleEl = b; lastToggleText = txt;
      }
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
  loop(syncLock, SYNC_MS, 2500);

  var lastClick = { shuffle: 0, repeat: 0, play: 0, yank: 0 };
  var yankSeen = { trackId: null, count: 0 };
  var adSince = 0, adLastProgress = null, adProgressAt = 0, lastReload = 0, adNextAt = 0, adPlayClicks = 0;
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
    // Smart Shuffle AKTIF (label "Disable Smart Shuffle"): Spotify
    // menyisipkan lagu rekomendasi yang BUKAN Liked Songs -- ini
    // penyebab melenceng laporan Noah 31 Des 2026. Harus dimatikan:
    // siklusnya smart -> off -> shuffle biasa, jadi klik, lalu
    // putaran berikutnya klik lagi dari off ke on. Sebaliknya label
    // "Enable Smart Shuffle" berarti shuffle biasa sedang ON (benar).
    if (/smart/.test(l) && /disable|turn off|matikan|nonaktifkan/.test(l)) return 'smart';
    if (/smart/.test(l) && /enable|turn on|aktifkan|nyalakan/.test(l)) return true;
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
  // Kata iklan semua bahasa profil (v120, laporan Noah 31 Des
  // 2026: iklan Jerman "Werbung" stuck tidak next). Dulu deteksi
  // cuma Advertisement/Iklan, jadi profil DE/ES/FR/dll iklannya
  // tidak pernah dikenali watchdog dan bengong selamanya.
  var AD_WORD_RE = /^(advertisement|iklan|werbung|publicidad|publicit[eé]|annuncio|an[uú]ncio|reclame|reklam|reklama|og[lł]oszenie|mainos|annons|annonce|sponsored|disponsori|gesponsert|patrocinado|patrocinat|gesponsord|sponsorlu)$/i;
  function isAdText(t) { return AD_WORD_RE.test(String(t || '').trim()); }
  function adPlaying() {
    var adEl = document.querySelector('[data-testid="ad-countdown"], [data-testid^="ad-" i], [data-testid*="advertisement" i]');
    if (visible(adEl)) return true;
    var meta = navigator.mediaSession && navigator.mediaSession.metadata;
    if (meta && (isAdText(meta.title) || isAdText(meta.artist))) return true;
    // Now-playing: judul "Spotify", artis kata iklan bahasa profil
    // (mis. "Spotify / Werbung \u00b7 1 von 1"), atau sebaliknya.
    var np = document.querySelector('[data-testid="now-playing-widget"], [data-testid="now-playing-widget-v2"]');
    if (np) {
      var parts = String(np.textContent || '').split(/[\u00b7\u2022|]/);
      for (var i = 0; i < parts.length; i++) if (isAdText(parts[i])) return true;
      if (/\b(werbung|advertisement|iklan|publicidad)\b/i.test(String(np.textContent || ''))
        && !np.querySelector('a[href*="/track/"]')) return true;
    }
    // Judul tab: "Spotify \u2013 Werbung" / "Spotify - Advertisement".
    if (/spotify\s*[\-\u2013\u2014]\s*(werbung|advertisement|iklan|publicidad|publicit[eé]|annuncio|reclame|reklam)\b/i.test(document.title || '')) return true;
    return false;
  }
  function progressValue() {
    var prog = document.querySelector('[data-testid="playback-progressbar"] [role="slider"], [data-testid="playback-progressbar"] input');
    if (!prog) return null;
    var v = Number(prog.getAttribute('aria-valuenow') || prog.value);
    return Number.isFinite(v) ? v : null;
  }
  function durationValue() {
    var prog = document.querySelector('[data-testid="playback-progressbar"] [role="slider"], [data-testid="playback-progressbar"] input');
    if (!prog) return null;
    var v = Number(prog.getAttribute('aria-valuemax') || prog.max);
    return Number.isFinite(v) && v > 0 ? v : null;
  }
  function hasTrack() {
    if (document.querySelector('[data-testid="context-item-info-title"] a, [data-testid="now-playing-widget"] a[href*="/track/"], [data-testid="now-playing-widget-v2"] a[href*="/track/"]')) return true;
    // Cadangan: metadata mediaSession berisi judul lagu asli (bukan iklan).
    var meta = navigator.mediaSession && navigator.mediaSession.metadata;
    return !!(meta && String(meta.title || '').trim()
      && !isAdText(meta.title));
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
      // v121: label tombol hijau bahasa profil bisa "Lieblingssongs
      // abspielen" (kata play di belakang) sehingga playState null
      // dan tombol dilewati -- awal buka ekstensi diam, Noah harus
      // klik hijau manual. data-testid play-button + hijau + besar
      // cukup jadi bukti, label tidak wajib terbaca.
      if (!st && !/(liked|disukai|favorit|liebling)/i.test(l)
        && el.getAttribute('data-testid') !== 'play-button') continue;
      var score = 0;
      if (el.getAttribute('data-testid') === 'play-button') score += 4;
      if (/(liked|disukai|favorit|liebling)/i.test(l)) score += 4;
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
  function likedPlayState(el) {
    if (!el) return null;
    var st = playState(el);
    if (st) return st;
    var l = label(el).toLowerCase();
    if (/(pause|jeda|anhalten|pausieren)/.test(l)) return 'playing';
    if (/(play|abspielen|wiedergabe|putar|lecture|reproducir|afspelen|riproduci|spela|tocar)/.test(l)) return 'paused';
    // Label tak terbaca: belum ada lagu = diam, tombol hijau harus diklik.
    return hasTrack() ? null : 'paused';
  }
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
  // Beranda dulu, baru Liked Songs (v123, permintaan Noah 31 Des
  // 2026): langsung membuka /collection/tracks kadang blank atau
  // "something wrong". Jadi buka/refresh selalu mendarat di beranda
  // https://open.spotify.com/ dulu, sesudah beranda termuat baru
  // ekstensi meneruskan ke Liked Songs. Penanda sessionStorage
  // membuat penerusan ini sekali per kedatangan di beranda: Noah
  // yang sengaja kembali ke beranda di tengah sesi tidak dibounce.
  function onHomePage() {
    return /^\/(intl-[a-z]{2}(-[a-z]{2})?\/?)?$/i.test(location.pathname || '/');
  }
  function goHomeFirst() {
    try { sessionStorage.removeItem('pmHomeFirstDone'); } catch (e) {}
    location.assign('/');
  }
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
  // Judul lagu yang main: mediaSession paling andal (selalu ada
  // saat lagu jalan), cadangan teks now-playing. Dipakai bila link
  // /track/ di now-playing tidak terbaca (DOM Spotify berubah-ubah;
  // itu salah satu sebab penjaga v113 diam saja).
  function normText(t) { return String(t || '').toLowerCase().replace(/\s+/g, ' ').trim(); }
  function currentTrackTitle() {
    var meta = navigator.mediaSession && navigator.mediaSession.metadata;
    if (meta && String(meta.title || '').trim()
      && !isAdText(meta.title)) {
      return normText(meta.title);
    }
    var el = document.querySelector('[data-testid="context-item-info-title"], [data-testid="now-playing-widget"] [data-testid="context-item-info-title"]');
    return el ? normText(el.textContent) : '';
  }
  function likedRowTitles() {
    var titles = {}, n = 0;
    var rows = document.querySelectorAll('[data-testid="tracklist-row"]');
    for (var i = 0; i < rows.length; i++) {
      // Judul baris: link track pertama, atau aria-label tombol
      // play baris "Play <judul> by <artis>".
      var a = rows[i].querySelector('a[href*="/track/"]');
      var t = a ? normText(a.textContent) : '';
      if (!t) {
        var b = rows[i].querySelector('button[aria-label]');
        var m = /^(?:play|putar)\s+(.+?)\s+(?:by|oleh)\s+/i.exec(label(b));
        if (m) t = normText(m[1]);
      }
      if (t && !titles[t]) { titles[t] = true; n++; }
    }
    return { titles: titles, count: n };
  }
  // Cache daftar Liked Songs (v118): tiap halaman Liked Songs
  // terbuka, id+judul baris yang termuat disimpan. Bila seluruh
  // daftar termuat (baris = total), cache ditandai lengkap dan
  // diganti utuh (lagu yang di-unlike ikut hilang). Cache lengkap
  // ini yang membuat penjaga bisa menilai melenceng di SEMUA
  // halaman Spotify, bukan cuma halaman Liked Songs (laporan Noah
  // 31 Des 2026: di beranda lagu melenceng tidak ditarik).
  var LIKED_CACHE_KEY = 'pmLikedCacheV1';
  // Hemat RAM (v119): cache hasil parse ditahan di memori dan hanya
  // dibaca ulang dari localStorage paling sering 60 detik sekali
  // (tab lain di profil yang sama bisa memperbaruinya), dan tulisan
  // ke localStorage hanya bila isinya benar-benar berubah. Dulu
  // tiap cek ada JSON.parse + JSON.stringify + tulis localStorage
  // di semua profil, padahal daftarnya hampir tidak pernah berubah.
  var likedCacheMem = null, likedCacheMemAt = 0, likedCacheSig = '';
  function hashKeys(obj) {
    var h = 0, n = 0;
    for (var k in obj) {
      n++;
      for (var i = 0; i < k.length; i++) h = ((h << 5) - h + k.charCodeAt(i)) | 0;
    }
    return n + ':' + h;
  }
  function readLikedCache() {
    if (likedCacheMem && Date.now() - likedCacheMemAt < 60000) return likedCacheMem;
    try {
      var c = JSON.parse(localStorage.getItem(LIKED_CACHE_KEY) || 'null');
      if (c && c.ids && c.titles) {
        likedCacheMem = c; likedCacheMemAt = Date.now();
        return c;
      }
    } catch (e) {}
    return likedCacheMem;
  }
  function updateLikedCache(rows, rowTitles, total) {
    try {
      var loaded = Math.max(rows.count, rowTitles.count);
      var complete = total != null && loaded >= total;
      var prev = complete ? null : readLikedCache();
      var ids = prev && prev.ids ? prev.ids : {};
      var titles = prev && prev.titles ? prev.titles : {};
      Object.keys(rows.ids).forEach(function (k) { ids[k] = true; });
      Object.keys(rowTitles.titles).forEach(function (k) { titles[k] = true; });
      var isComplete = complete || !!(prev && prev.complete && total != null && prev.total === total);
      likedCacheMem = { ids: ids, titles: titles, complete: isComplete, total: total, at: Date.now() };
      likedCacheMemAt = Date.now();
      var sig = isComplete + '|' + total + '|' + hashKeys(ids) + '|' + hashKeys(titles);
      if (sig === likedCacheSig) return; // tidak berubah: jangan tulis ulang
      likedCacheSig = sig;
      localStorage.setItem(LIKED_CACHE_KEY, JSON.stringify(likedCacheMem));
    } catch (e) {}
  }
  // 'in' masih di jalur, 'out' terbukti melenceng, 'unknown' belum
  // bisa dipastikan (jangan tarik), 'suspect' dugaan kuat: di
  // halaman Liked Songs daftar kecil belum termuat semua, atau di
  // halaman lain context bukan Liked Songs tapi cache belum
  // lengkap (perlu verifikasi di halaman Liked Songs). Suspect
  // dikonfirmasi beberapa putaran berturut di tick() sebelum
  // ditarik, jadi kedipan render tidak memicu tarikan.
  function likedLaneState() {
    var id = currentTrackId();
    var title = currentTrackTitle();
    var key = id || title || null;
    if (!key) return { state: 'unknown', trackId: key };
    if (!onLikedPage()) {
      // Semua halaman (v118): context Liked Songs = di jalur.
      if (contextKind() === 'liked') return { state: 'in', trackId: key };
      var cache = readLikedCache();
      if (cache && ((id && cache.ids[id]) || (title && cache.titles[title]))) {
        return { state: 'in', trackId: key };
      }
      if (cache && cache.complete) return { state: 'out', trackId: key };
      // Cache belum lengkap: lagu Liked yang diputar dari album/
      // pencarian context-nya memang bukan Liked Songs, jadi belum
      // terbukti melenceng. 'suspect' -> yankBack memindahkan ke
      // halaman Liked Songs untuk verifikasi, di sana lane dinilai
      // ulang: masih di daftar = tidak ditarik, di luar = ditarik.
      if (contextKind() === 'other') return { state: 'suspect', trackId: key };
      return { state: 'unknown', trackId: key };
    }
    var rows = likedRowIds();
    var rowTitles = likedRowTitles();
    if (!rows.count && !rowTitles.count) return { state: 'unknown', trackId: key };
    var total = likedTotalCount();
    updateLikedCache(rows, rowTitles, total);
    if ((id && rows.ids[id]) || (title && rowTitles.titles[title])) return { state: 'in', trackId: key };
    var loaded = Math.max(rows.count, rowTitles.count);
    if (total != null && loaded >= total) return { state: 'out', trackId: key };
    if (contextKind() === 'other') return { state: 'out', trackId: key };
    if (total != null && total <= 30 && loaded >= Math.min(total, 5)) {
      return { state: 'suspect', trackId: key };
    }
    return { state: 'unknown', trackId: key };
  }
  // Tarik pemutaran kembali ke Liked Songs. BUG v113 (screenshot
  // Noah): tombol hijau lagi berlabel Pause (lagu salah sedang
  // main), jadi klik tombol hijau cuma mem-PAUSE lagu salah itu,
  // bukan memulai Liked Songs; putaran berikutnya tombol hijau
  // Play diklik dan lagu salah jalan lagi. Jadi:
  //  - tombol hijau Play  -> klik dia (memulai Liked Songs);
  //  - tombol hijau Pause -> klik tombol play salah satu baris
  //    Liked Songs (acak, meniru shuffle) supaya context pindah
  //    ke Liked Songs; tombol baris biasanya sembunyi sampai
  //    hover, tapi klik programatik tetap jalan;
  //  - tidak ada baris terbaca -> klik hijau dua kali berjeda
  //    (pause, lalu play memulai Liked Songs).
  function yankBack(now) {
    // Di halaman lain (beranda/album/pencarian): tidak ada tombol
    // hijau/baris Liked Songs di sini, jadi pindah dulu ke halaman
    // Liked Songs (pemutaran tidak berhenti). Di sana tick menilai
    // ulang dan menarik balik langsung, tanpa nunggu lagu beres.
    if (!onLikedPage()) {
      if (now - lastClick.yank < YANK_COOLDOWN_MS) return false;
      lastClick.yank = now;
      try { sessionStorage.setItem('pmYankPendingAt', String(now)); } catch (e) {}
      location.assign('/collection/tracks');
      return true;
    }
    var green = likedPlayButton();
    var gs = likedPlayState(green);
    if (green && gs === 'paused') return click('yank', green, now, YANK_COOLDOWN_MS);
    var rows = document.querySelectorAll('[data-testid="tracklist-row"]');
    var candidates = [];
    for (var i = 0; i < rows.length; i++) {
      var b = rows[i].querySelector('button[aria-label]');
      if (b && !b.disabled && playState(b) === 'paused') candidates.push(b);
    }
    if (candidates.length) {
      if (now - lastClick.yank < YANK_COOLDOWN_MS) return false;
      lastClick.yank = now;
      candidates[Math.floor(Math.random() * candidates.length)].click();
      return true;
    }
    if (green) {
      if (!click('yank', green, now, YANK_COOLDOWN_MS)) return false;
      setTimeout(function () {
        try {
          var g2 = likedPlayButton();
          if (g2 && likedPlayState(g2) === 'paused') g2.click();
        } catch (e) {}
      }, 900);
      return true;
    }
    return false;
  }
  function click(kind, el, now, cooldown) {
    if (now - lastClick[kind] < cooldown) return false;
    lastClick[kind] = now;
    setTimeout(function () { try { el.click(); } catch (e) {} }, 250 + Math.random() * 950);
    return true;
  }

  function radarReload(now) {
    if (now - radarReloadAt < RADAR_RELOAD_COOLDOWN_MS) return false;
    if (radarReloadCount >= RADAR_MAX_RELOADS
      && now - radarReloadAt < 5 * 60 * 1000) return false;
    if (radarReloadCount >= RADAR_MAX_RELOADS) radarReloadCount = 0;
    radarReloadAt = now; radarReloadCount++;
    try {
      sessionStorage.setItem('pmRadarReloadAt', String(now));
      sessionStorage.setItem('pmRadarReloadCount', String(radarReloadCount));
    } catch (e) {}
    // Refresh radar mendarat di beranda dulu (v123), bukan reload
    // halaman Liked Songs yang blank/something wrong itu sendiri;
    // dari beranda ekstensi meneruskan lagi ke Liked Songs.
    goHomeFirst();
    return true;
  }
  function radarCheck() {
    if (isYtProfile) return;
    try {
      var now = Date.now();
      if (lockEnabled !== true) { radarSilentSince = 0; radarWarn = false; return; }
      try { if (Number(sessionStorage.getItem('pmMacroBusyUntil') || 0) > now) { radarSilentSince = 0; return; } } catch (e) {}
      if (adPlaying()) { radarSilentSince = 0; radarWarn = false; return; } // watchdog iklan yang pegang
      var prog = progressValue();
      if (prog != null && prog !== radarLastProgress) {
        radarLastProgress = prog; radarProgressAt = now;
      }
      var ps = playState(btn('control-button-playpause'));
      var msPlaying = !!(navigator.mediaSession
        && navigator.mediaSession.playbackState === 'playing'
        && navigator.mediaSession.metadata);
      var playingReal = (ps === 'playing' || msPlaying)
        && radarProgressAt && now - radarProgressAt < 25000;
      if (playingReal) {
        radarSilentSince = 0; radarWarn = false;
        if (radarReloadCount) {
          radarReloadCount = 0;
          try { sessionStorage.setItem('pmRadarReloadCount', '0'); } catch (e) {}
        }
        renderToggle();
        return;
      }
      if (now - radarBootAt < 15000) return; // halaman baru termuat, beri napas
      if (!radarSilentSince) radarSilentSince = now;
      var silentMs = now - radarSilentSince;
      radarWarn = silentMs >= 20000;
      renderToggle();
      var blank = !document.querySelector('main')
        && !btn('control-button-playpause')
        && String((document.body && document.body.textContent) || '').trim().length < 20;
      // Tidak ada lagu dan bukan di Liked Songs: pindah ke sana dulu
      // (usaha ringan sebelum refresh).
      if (!blank && !hasTrack() && !onLikedPage() && silentMs >= 20000
        && now - lastClick.yank >= YANK_COOLDOWN_MS) {
        lastClick.yank = now;
        location.assign('/collection/tracks');
        return;
      }
      // Ambang diam sudah memberi waktu klik Play/tarik berulang
      // membuktikan diri; klik gagal berulang tidak boleh menunda
      // refresh selamanya.
      var threshold = blank ? RADAR_BLANK_RELOAD_MS : RADAR_SILENT_RELOAD_MS;
      if (silentMs >= threshold) radarReload(now);
    } catch (e) {}
  }
  function tickInner() {
    try {
      if (isYtProfile) return;
      renderToggle(); // tombol bisa hilang saat Spotify render ulang
      // OFF dari dashboard/tombol ekstensi: diam total (tidak klik
      // apa pun). Belum sinkron pertama: tunggu sebentar agar
      // keadaan OFF tidak dilanggar klik awal.
      if (lockEnabled === false) return;
      if (lockEnabled === null && Date.now() - syncStartedAt <= 4000) return;
      if (lockEnabled === null) lockEnabled = true; // v121: fetch sinkron menggantung jangan membuat ekstensi diam selamanya
      var now = Date.now();
      // Makro Follow Artis lagi jalan di tab ini: jangan klik player
      // bar / reload, bisa menutup menu like atau memotong langkahnya.
      try { if (Number(sessionStorage.getItem('pmMacroBusyUntil') || 0) > now) return; } catch (e) {}
      // Beranda dulu -> Liked Songs (v123): baru tiba di beranda
      // (profil baru Start / sesudah refresh radar) dan beranda
      // sudah termuat (main/player bar ada, beri napas 2 dtk),
      // teruskan ke Liked Songs sekali. Beranda blank ditangani
      // radar. Lagu yang sedang main tidak berhenti karena pindah
      // halaman; di Liked Songs tombol hijau dinilai seperti biasa.
      if (onHomePage()) {
        var homeDone = false;
        try { homeDone = sessionStorage.getItem('pmHomeFirstDone') === '1'; } catch (e) {}
        if (!homeDone && now - radarBootAt >= 2000
          && (document.querySelector('main') || btn('control-button-playpause'))) {
          try { sessionStorage.setItem('pmHomeFirstDone', '1'); } catch (e) {}
          location.assign('/collection/tracks');
          return;
        }
      }
      var shuffle = btn('control-button-shuffle');
      var repeat = btn('control-button-repeat');
      var playpause = btn('control-button-playpause');
      // JANGAN return bila playpause tidak ada/disabled: itu persis
      // keadaan belum ada lagu termuat (player bar abu-abu, progress
      // --:--), dan tombol Play hijau Liked Songs justru harus
      // diklik dari keadaan itu. Bug v107/v108: early-return di sini
      // membuat ekstensi tidak pernah mengklik apa pun sampai ada
      // lagu yang jalan sendiri (laporan Noah 31 Des 2026).
      if (shuffle) {
        var shState = shuffleState(shuffle);
        if (shState === false || shState === 'smart') {
          if (click('shuffle', shuffle, now, CLICK_COOLDOWN_MS) && shState === 'smart') {
            // Baru turun smart -> off; jangan tunggu cooldown penuh
            // untuk klik off -> shuffle biasa di putaran berikutnya.
            lastClick.shuffle = 0;
          }
        }
      }
      if (repeat) {
        var rs = repeatState(repeat);
        if (rs === 'off' || rs === 'one') click('repeat', repeat, now, CLICK_COOLDOWN_MS);
      }

      var ps = playpause ? playState(playpause) : null;
      var ad = adPlaying();
      if (ad) {
        if (!adSince) { adSince = now; adLastProgress = progressValue(); adProgressAt = now; adNextAt = 0; adPlayClicks = 0; }
        var prog = progressValue();
        var dur = durationValue();
        // Progress jalan (naik, atau iklan baru mulai dari awal):
        // watchdog tenang. Iklan normal tidak diganggu.
        if (prog != null && adLastProgress != null && prog !== adLastProgress
          && !(dur != null && prog >= dur - 1)) {
          adLastProgress = prog; adProgressAt = now; adNextAt = 0;
        }
        var frozenMs = now - adProgressAt;
        var atEnd = prog != null && dur != null && prog >= dur - 1;
        // Iklan stuck pause: tombol Play nongol terus selama iklan.
        // adSince TIDAK direset sesudah klik (dulu direset, jadi
        // klik Play gagal berputar selamanya tanpa eskalasi).
        if (playpause && ps === 'paused' && now - adSince >= AD_PAUSED_CLICK_MS
          && adPlayClicks < 2) {
          if (click('play', playpause, now, PLAY_COOLDOWN_MS)) adPlayClicks++;
        } else if ((frozenMs >= AD_NEXT_MS || (atEnd && frozenMs >= AD_NEXT_MS))
          && !adNextAt) {
          // Beku / sudah di ujung (0:30/0:30 screenshot Noah) tapi
          // tidak next: coba tombol Next sekali bila aktif.
          var nxt = btn('control-button-skip-forward');
          adNextAt = now;
          if (nxt) nxt.click();
        } else if ((frozenMs >= AD_FROZEN_RELOAD_MS || adPlayClicks >= 2 && frozenMs >= AD_NEXT_MS)
          && now - lastReload >= RELOAD_COOLDOWN_MS) {
          // Masih beku sesudah Next/Play: refresh lewat beranda
          // dulu (v123), lalu ekstensi meneruskan ke Liked Songs
          // dan play lagi.
          try { sessionStorage.setItem('spotifyLockReloadAt', String(now)); } catch (e) {}
          lastReload = now;
          goHomeFirst();
        }
        return;
      }
      adSince = 0; adLastProgress = null; adProgressAt = 0; adNextAt = 0; adPlayClicks = 0;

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
          if (yankBack(now)) {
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
      if (lane.state === 'out' || lane.state === 'suspect') {
        if (yankSeen.trackId === lane.trackId) yankSeen.count++;
        else yankSeen = { trackId: lane.trackId, count: 1 };
        // 'out' terbukti maupun 'suspect': 2 putaran berturut
        // (~10-20 dtk sejak v119) agar kedipan ganti lagu tidak
        // memicu tarikan,
        // tapi tetap langsung ditarik, tidak nunggu lagu beres.
        var need = YANK_CONFIRM_TICKS;
        if (yankSeen.count >= need) {
          if (yankBack(now)) {
            // Sesudah ditarik kembali, shuffle/loop dikunci ulang
            // tanpa menunggu cooldown klik sebelumnya.
            lastClick.shuffle = 0; lastClick.repeat = 0; lastClick.play = now;
            yankSeen = { trackId: null, count: 0 };
          }
        }
        return;
      }
      // 'unknown' sesaat (DOM lagi render ulang) TIDAK mereset
      // hitungan dugaan; hanya 'in' yang membersihkannya. Di v113
      // reset tiap unknown membuat konfirmasi 2x berturut sering
      // tidak pernah tercapai.
      if (lane.state === 'in') yankSeen = { trackId: null, count: 0 };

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
        if (!msPlaying && onLikedPage()) {
          var liked = likedPlayButton();
          if (liked) click('play', liked, now, PLAY_COOLDOWN_MS);
        }
      }
    } catch (e) { /* halaman berubah: putaran berikutnya coba lagi */ }
  }
  // Radar jalan sesudah tiap tick, termasuk tick yang return awal
  // (diam/blank justru sering lewat jalur return itu).
  function tick() { tickInner(); radarCheck(); }
  loop(tick, CHECK_MS, 2500);
  // v121: awal buka profil shuffle/loop masih disabled sampai lagu
  // termuat; cek beruntun singkat di awal saja (lalu kembali 10 dtk
  // hemat RAM) supaya klik hijau + lock langsung, tanpa klik manual.
  [1500, 3500, 6000, 10000, 16000].forEach(function (ms) { setTimeout(tick, ms); });
})();
