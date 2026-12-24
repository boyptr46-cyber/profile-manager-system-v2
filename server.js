const express = require('express');
const { chromium, request } = require('playwright');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, spawnSync, execFile } = require('child_process');
const ProxyChain = require('proxy-chain');
const { assignProxies } = require('./proxy-assign');
const { decideUpdate } = require('./update-check');

const PORT = process.env.PORT || 3000;
const HEADLESS = process.env.HEADLESS === '1';
const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'profiles.json');
const PROFILES_DIR = path.join(DATA_DIR, 'profiles');
fs.mkdirSync(PROFILES_DIR, { recursive: true });

// ---------- Keamanan data lokal (v2) ----------
// Password proxy & nilai cookies dienkripsi at-rest (AES-256-GCM). Kunci digenerate
// sekali di mesin ini dan disimpan DI LUAR folder aplikasi/repo, jadi tidak ikut
// ter-commit atau ter-ZIP. Data lama plaintext tetap terbaca dan otomatis
// terenkripsi pada penyimpanan berikutnya. Format nilai terenkripsi: "enc:v1:<base64>".
const KEY_FILE = process.env.PM_SECRET_KEY_FILE || path.join(os.homedir(), '.profile-manager', 'secret.key');
function loadSecretKey() {
  try {
    const hex = fs.readFileSync(KEY_FILE, 'utf8').trim();
    if (/^[0-9a-f]{64}$/i.test(hex)) return Buffer.from(hex, 'hex');
  } catch (e) {}
  const key = crypto.randomBytes(32);
  fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true });
  fs.writeFileSync(KEY_FILE, key.toString('hex') + '\n', { mode: 0o600 });
  return key;
}
const SECRET_KEY = loadSecretKey();
const ENC_PREFIX = 'enc:v1:';
function encryptValue(v) {
  if (typeof v !== 'string' || !v || v.startsWith(ENC_PREFIX)) return v;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', SECRET_KEY, iv);
  const ct = Buffer.concat([cipher.update(v, 'utf8'), cipher.final()]);
  return ENC_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
}
function decryptValue(v) {
  if (typeof v !== 'string' || !v.startsWith(ENC_PREFIX)) return v; // plaintext lama: biarkan apa adanya
  try {
    const raw = Buffer.from(v.slice(ENC_PREFIX.length), 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', SECRET_KEY, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
  } catch (e) {
    console.error('Gagal mendekripsi nilai tersimpan (kunci berubah?):', e.message);
    return '';
  }
}
// Field profil yang mengandung rahasia (proxyServer bisa memuat password di URL).
const SECRET_FIELDS = ['proxyPassword', 'proxyServer', 'proxyUsername'];
const mapSecrets = (list, fn) => (Array.isArray(list) ? list : []).map((p) => {
  if (!p || typeof p !== 'object') return p;
  const out = { ...p };
  for (const f of SECRET_FIELDS) if (typeof out[f] === 'string') out[f] = fn(out[f]);
  return out;
});

// Tulis file secara atomik: tulis ke file sementara, fsync, lalu rename menimpa tujuan.
// Crash di tengah penulisan tidak merusak file lama.
function writeFileAtomic(file, content) {
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, content); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}

// File JSON ada tapi rusak: karantina (rename) supaya save berikutnya
// tidak menimpa data asli dengan nilai kosong/default.
function quarantineCorrupt(file, err) {
  try {
    if (!fs.existsSync(file)) return;
    const q = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    fs.renameSync(file, q);
    console.error(`${path.basename(file)} rusak (${err && err.message}), dikarantina ke ${path.basename(q)}`);
  } catch (e) { console.error('Karantina file rusak gagal:', e.message); }
}

// Backup rotasi profiles.json: salinan bertimestamp di data/backups/, simpan 10 terakhir.
// Hanya dibuat bila isi berubah dari backup terbaru, agar tidak menumpuk salinan identik.
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const BACKUP_KEEP = 10;
function rotateDbBackup() {
  try {
    if (!fs.existsSync(DB_FILE)) return;
    const current = fs.readFileSync(DB_FILE);
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const existing = fs.readdirSync(BACKUP_DIR).filter((f) => /^profiles-.*\.json$/.test(f)).sort();
    if (existing.length) {
      const newest = fs.readFileSync(path.join(BACKUP_DIR, existing[existing.length - 1]));
      if (newest.equals(current)) return;
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.writeFileSync(path.join(BACKUP_DIR, `profiles-${stamp}.json`), current);
    const all = fs.readdirSync(BACKUP_DIR).filter((f) => /^profiles-.*\.json$/.test(f)).sort();
    for (const f of all.slice(0, Math.max(0, all.length - BACKUP_KEEP))) {
      fs.rmSync(path.join(BACKUP_DIR, f), { force: true });
    }
  } catch (e) { console.error('Backup rotasi gagal:', e.message); }
}

const load = () => {
  if (!fs.existsSync(DB_FILE)) return [];
  try {
    return normalizeCountries(mapSecrets(JSON.parse(fs.readFileSync(DB_FILE, 'utf8')), decryptValue));
  } catch (e) {
    // profiles.json rusak: pulihkan dari backup rotasi terbaru yang masih valid.
    console.error('profiles.json rusak, mencoba backup terakhir:', e.message);
    try {
      const files = fs.readdirSync(BACKUP_DIR).filter((f) => /^profiles-.*\.json$/.test(f)).sort().reverse();
      for (const f of files) {
        try { return normalizeCountries(mapSecrets(JSON.parse(fs.readFileSync(path.join(BACKUP_DIR, f), 'utf8')), decryptValue)); } catch (e2) {}
      }
    } catch (e2) {}
    // Tidak ada backup valid: karantina file rusak agar save() berikutnya
    // tidak menimpa data asli dengan daftar kosong.
    try {
      const q = `${DB_FILE}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      fs.renameSync(DB_FILE, q);
      console.error('profiles.json rusak dikarantina ke', path.basename(q));
    } catch (e2) { console.error('Karantina profiles.json gagal:', e2.message); }
    return [];
  }
};
const save = (list) => {
  normalizeCountries(list); // data lama (mis. "sweeden") tersimpan sebagai kode ISO (SE)
  // Migrasi makro 3 ceklis: Auto play habis clean RAM lama -> Auto
  // Play (macroNonPause), field lama dibersihkan dari data tersimpan.
  for (const p of list || []) {
    if (!p || typeof p !== 'object') continue;
    if (p.macroAutoPlayRam) p.macroNonPause = true;
    delete p.macroAutoPlayRam;
    delete p.macroSongsPerArtist;
    // Random buka+tutup lama -> satu Random (union range), field lama dibersihkan.
    if (p.randomMin === undefined && p.randomMax === undefined) {
      const los=[p.randomOpenMin,p.randomCloseMin].map(Number).filter((n)=>Number.isFinite(n)&&n>0);
      const his=[p.randomOpenMax,p.randomCloseMax].map(Number).filter((n)=>Number.isFinite(n)&&n>0);
      p.randomMin = los.length ? Math.min(...los) : 0;
      p.randomMax = his.length ? Math.max(...his) : 0;
    }
    delete p.randomOpenMin; delete p.randomOpenMax; delete p.randomCloseMin; delete p.randomCloseMax;
  }
  rotateDbBackup();
  writeFileAtomic(DB_FILE, JSON.stringify(mapSecrets(list, encryptValue), null, 2));
};

const running = new Map(); // id -> BrowserContext
const manualRunning = new Map(); // id -> { proc, cleanup }
const timers = new Map(); // id -> { phase: 'on'|'off', until, busy, randomDelayMin }
const pendingActions = new Map(); // id -> { action: 'start'|'stop', until, delayMin, token } (Start/Stop massal ber-jeda acak)
// Riwayat looping timer yang SUDAH selesai (nyala -> jeda -> nyala lagi),
// per profil. Disimpan terpisah di data/timer-runtime.json (bukan field
// pengaturan profil), jadi persisten melewati restart/update aplikasi dan
// tidak ikut ke-rollback Save/Play Aktivitas maupun restore pengaturan.
// Hanya naik di transisi jeda -> nyala oleh timerTick; restart karena
// proxy mati / clean RAM / update / Play Aktivitas / Start manual tidak
// menaikkannya. Reset: timer dimatikan, pengaturan timer disimpan ulang,
// Stop manual, atau looping mencapai batasnya lalu OFF otomatis.
const TIMER_RUNTIME_FILE = path.join(DATA_DIR, 'timer-runtime.json');
let timerLoopDoneCache = null; // id -> jumlah siklus looping selesai
function loadTimerLoopDone() {
  if (timerLoopDoneCache) return timerLoopDoneCache;
  timerLoopDoneCache = {};
  try {
    const j = JSON.parse(fs.readFileSync(TIMER_RUNTIME_FILE, 'utf8'));
    const src = j && typeof j.loopDone === 'object' && j.loopDone ? j.loopDone : {};
    for (const [id, n] of Object.entries(src)) {
      if (/^[\w-]{1,64}$/.test(id) && Number.isFinite(Number(n)) && Number(n) > 0) {
        timerLoopDoneCache[id] = Math.floor(Number(n));
      }
    }
  } catch (e) {
    if (fs.existsSync(TIMER_RUNTIME_FILE)) quarantineCorrupt(TIMER_RUNTIME_FILE, e);
  }
  return timerLoopDoneCache;
}
function saveTimerLoopDone() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    writeFileAtomic(TIMER_RUNTIME_FILE, JSON.stringify({ loopDone: loadTimerLoopDone() }, null, 2));
  } catch (e) { console.error('Simpan riwayat looping timer gagal:', e.message); }
}
const timerLoopDoneOf = (id) => loadTimerLoopDone()[id] || 0;
function resetTimerLoopDone(id) {
  const all = loadTimerLoopDone();
  if (all[id]) { delete all[id]; saveTimerLoopDone(); }
}
function incrementTimerLoopDone(id) {
  const all = loadTimerLoopDone();
  all[id] = (all[id] || 0) + 1;
  saveTimerLoopDone();
  return all[id];
}
const proxyBlockState = new Map(); // id -> { at, reason } Start terakhir diblokir pengaman wajib proxy

// ---------- Pengaman wajib proxy (anti bocor IP) ----------
// requireProxy bawaan ON: field tidak ada (profil lama / backup lama /
// hasil restore cookie) dianggap ON. Profil wajib proxy yang proxy-nya
// kosong TIDAK boleh dibuka sama sekali (Start manual/massal, timer,
// rotasi, restart clean RAM, Login Manual) agar IP asli PC/RDP tidak
// terlihat situs. Profil yang memang mau Direct: matikan ceklis
// "Wajib proxy" di Edit Profil -> Proxy & Jaringan.
const requireProxyOf = (p) => !p || p.requireProxy !== false;
// Mode koneksi EKSPLISIT per profil: 'proxy' (aman, bawaan) atau
// 'direct' (IP asli terbaca; hanya sah bila user sendiri memilihnya
// dengan konfirmasi). '' = belum dipilih: profil lama/restore/clone/
// impor tanpa proxy TIDAK PERNAH dianggap Direct — Start & Cek IP
// menunggu pilihan user di Edit Profil. Profil berproxy selalu 'proxy'.
const connectionModeOf = (p) => {
  if (!p) return '';
  if (String(p.proxyServer || '').trim()) return 'proxy';
  return p.connectionMode === 'direct' ? 'direct' : (p.connectionMode === 'proxy' ? 'proxy' : '');
};
const hadProxyOf = (p) => !!(p && (p.hadProxy || p.proxyServer || p.proxyGeo
  || (p.lastCheck && p.lastCheck.ok && !p.lastCheck.direct)));
const profileCountryCode = (p) => normCountry((p && p.country) || (p && p.proxyGeo && p.proxyGeo.country) || '');
const directRiskProfile = (p) => {
  const c = profileCountryCode(p);
  return !!((c && c !== 'ID') || hadProxyOf(p));
};
// Start/Cek IP diblokir bila mode belum dipilih, atau mode proxy tapi
// proxy kosong. Direct eksplisit (sudah dikonfirmasi user) boleh jalan.
const proxyGuardBlocked = (p) => connectionModeOf(p) !== 'direct'
  && !String((p && p.proxyServer) || '').trim();
function proxyGuardError(p) {
  const mode = connectionModeOf(p);
  const e = new Error(mode === 'proxy'
    ? `Start diblokir: profil "${(p && p.name) || ''}" mode Proxy tapi proxy-nya masih kosong, IP asli bisa bocor. Isi proxy dulu (Edit Profil -> Proxy & Jaringan).`
    : `Start diblokir: profil "${(p && p.name) || ''}" belum memilih mode koneksi. Pilih Proxy (aman) atau Direct (IP asli terbaca) di Edit Profil -> Proxy & Jaringan. Profil tidak dijalankan Direct diam-diam.`);
  e.status = 409; e.code = 'PROXY_REQUIRED';
  return e;
}
function assertProxyAllowed(p) {
  if (proxyGuardBlocked(p)) {
    proxyBlockState.set(p.id, { at: Date.now(), reason: proxyGuardError(p).message });
    throw proxyGuardError(p);
  }
  proxyBlockState.delete(p.id);
}
// Negara yang diharapkan dari proxy terpasang (label/geo hasil Terapkan).
// Hasil scan negara lain = ketidakcocokan tegas: jangan timpa label/GPS.
const expectedProxyCountry = (p) => normCountry((p && p.proxyGeo && p.proxyGeo.country) || (p && p.country) || '');
const ipCountryMismatch = (p, result) => {
  if (!p || !p.proxyServer || !result || !result.ok || result.direct) return null;
  const seen = normCountry(result.country);
  const expected = expectedProxyCountry(p);
  if (!seen || !expected || seen === expected) return null;
  return { seen, expected };
};
// Migrasi tampilan: hasil scan direct lama pada profil yang bukan
// Direct eksplisit (wajib proxy / negara luar / pernah berproxy)
// dibersihkan agar IP asli tidak terus tampil & tidak mengubah
// negara/GPS. Dipanggil saat load/save lewat normalizeCountries.
function scrubDirectChecks(list) {
  if (!Array.isArray(list)) return list;
  for (const p of list) {
    if (!p || typeof p !== 'object') continue;
    if (p.proxyServer) p.hadProxy = true;
    const explicitDirect = !p.proxyServer && p.connectionMode === 'direct';
    if (!explicitDirect && p.lastCheck && p.lastCheck.direct) delete p.lastCheck;
    if (!explicitDirect && p.lastGeo && p.lastGeo.direct) delete p.lastGeo;
  }
  return list;
}

// Normalisasi mode koneksi saat buat/edit/restore. Mengembalikan pesan
// error bila Direct diminta tanpa konfirmasi eksplisit, selain itu null.
function normalizeConnectionMode(target, body, existing) {
  if (String(target.proxyServer || '').trim()) {
    target.connectionMode = 'proxy'; target.hadProxy = true; target.requireProxy = true;
    return null;
  }
  const mode = target.connectionMode === 'direct' ? 'direct'
    : target.connectionMode === 'proxy' ? 'proxy' : '';
  if (mode === 'direct') {
    const already = existing && !existing.proxyServer && existing.connectionMode === 'direct';
    if (!already && !(body && body.confirmDirect === true)) {
      return 'Mode Direct (IP asli terbaca) harus dipilih dan dikonfirmasi eksplisit dulu.';
    }
    target.connectionMode = 'direct'; target.requireProxy = false;
    return null;
  }
  target.connectionMode = mode; // 'proxy' atau '' (belum dipilih)
  target.requireProxy = true;
  return null;
}

const FIELDS = [
  'name', 'notes', 'country', 'userAgent', 'platform', 'width', 'height', 'locale', 'timezone',
  'hardwareConcurrency', 'deviceMemory', 'webglVendor', 'webglRenderer', 'canvasNoise',
  'proxyServer', 'proxyUsername', 'proxyPassword', 'proxyProtocol', 'connectionMode', 'hadProxy', 'startUrl', 'seed', 'autoGeo', 'webrtcMode', 'saveCookies',
  'browser', 'browserLock', 'os', 'fonts', 'titlePrefix', 'videoInputs', 'audioInputs', 'audioOutputs', 'killSwitch', 'requireProxy', 'followScreen', 'winWidth', 'winHeight', 'zoom', 'timerOn', 'onMinutes', 'offMinutes', 'loopCount', 'randomMin', 'randomMax', 'randomOpenMin', 'randomOpenMax', 'randomCloseMin', 'randomCloseMax', 'deviceScaleFactor', 'deviceModel', 'ramGuard', 'ramLimitMB', 'ramMode', 'proxyGeo', 'macroFollowGlobal', 'macroAutoOn', 'macroNonPause', 'macroSearchTitle', 'macroShuffleLoop', 'macroPenjaga', 'macroSongTitle', 'macroLikeSongs',
];

const pick = (body) => Object.fromEntries(FIELDS.filter((k) => k in body).map((k) => [k, body[k]]));

// ---------- Pilihan browser (v2): Chrome, Edge, Brave, Opera, Opera GX, Vivaldi ----------
// Field profil `browser` kosong = ikut default global (data/settings.json), yang
// bawaannya Chrome. Browser yang tidak terinstall tidak bisa dipilih di UI; saat
// Start, bila browser pilihan profil tidak ditemukan, fallback ke default global,
// lalu Chrome terdeteksi, lalu Chromium bawaan Playwright (perilaku lama).
const BROWSER_DEFS = [
  { id: 'chrome', label: 'Google Chrome', reg: 'chrome.exe',
    win: [['Google', 'Chrome', 'Application', 'chrome.exe']],
    mac: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
    linux: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'] },
  { id: 'edge', label: 'Microsoft Edge', reg: 'msedge.exe',
    win: [['Microsoft', 'Edge', 'Application', 'msedge.exe']],
    mac: ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
    linux: ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable'] },
  { id: 'brave', label: 'Brave', reg: 'brave.exe',
    win: [['BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe']],
    mac: ['/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'],
    linux: ['/usr/bin/brave-browser', '/usr/bin/brave'] },
  { id: 'opera', label: 'Opera', reg: 'opera.exe',
    win: [['Programs', 'Opera', 'opera.exe'], ['Opera', 'opera.exe']],
    mac: ['/Applications/Opera.app/Contents/MacOS/Opera'],
    linux: ['/usr/bin/opera'] },
  { id: 'opera-gx', label: 'Opera GX', reg: null,
    win: [['Programs', 'Opera GX', 'opera.exe'], ['Opera GX', 'opera.exe']],
    mac: ['/Applications/Opera GX.app/Contents/MacOS/Opera GX'],
    linux: [] },
  { id: 'vivaldi', label: 'Vivaldi', reg: 'vivaldi.exe',
    win: [['Vivaldi', 'Application', 'vivaldi.exe']],
    mac: ['/Applications/Vivaldi.app/Contents/MacOS/Vivaldi'],
    linux: ['/usr/bin/vivaldi', '/usr/bin/vivaldi-stable'] },
];
const BROWSER_IDS = BROWSER_DEFS.map((b) => b.id);
const browserLabel = (id) => (BROWSER_DEFS.find((b) => b.id === id) || {}).label || id;
const normBrowser = (v) => (BROWSER_IDS.includes(v) ? v : '');

const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
// Auto refresh dashboard: toggle + interval (detik), tersimpan server-side di
// settings.json yang sama dengan defaultBrowser. Bawaan ON 10 detik.
const AUTO_REFRESH_INTERVALS = [5, 10, 30, 60];
const normAutoRefresh = (v) => ({
  enabled: !v || v.enabled !== false,
  intervalSec: AUTO_REFRESH_INTERVALS.includes(Number(v && v.intervalSec)) ? Number(v.intervalSec) : 10,
});
// Monitor RAM + auto-restart bersih (v2): global di settings.json, bisa
// dioverride per profil (field ramGuard ''|'on'|'off', ramLimitMB 0=ikut
// global). Bawaan: monitor tampil, auto-restart NONAKTIF (restart memutus
// streaming/tab sesaat) sampai user menyalakannya; batas bawaan 2 GB
// (Spotify + beberapa tab normal umumnya di bawah itu; restart hanya
// untuk RAM yang benar-benar membengkak, bukan pemakaian wajar).
const RAM_LIMIT_MIN_MB = 256, RAM_LIMIT_MAX_MB = 16384, RAM_LIMIT_DEFAULT_MB = 2048;
const RAM_MODES = ['light', 'full', 'staged'];
const normRamMode = (v, fallback) => (RAM_MODES.includes(v) ? v : (fallback || ''));
const normRamLimitMB = (v, fallback) => {
  const n = Math.round(Number(v) || 0);
  if (!n) return fallback || 0;
  return Math.min(RAM_LIMIT_MAX_MB, Math.max(RAM_LIMIT_MIN_MB, n));
};
const normRamGuardSettings = (v) => ({
  enabled: !!(v && v.enabled === true),
  limitMB: normRamLimitMB(v && v.limitMB, RAM_LIMIT_DEFAULT_MB),
  // Setting lama tanpa mode = Bertahap (paling tidak mengganggu).
  mode: normRamMode(v && v.mode, 'staged'),
});
const normRamGuardField = (v) => (v === 'on' || v === 'off' ? v : '');
function effectiveRamGuard(profile) {
  const g = loadSettings().ramGuard;
  const enabled = profile && profile.ramGuard === 'on' ? true
    : profile && profile.ramGuard === 'off' ? false : g.enabled;
  const limitMB = normRamLimitMB(profile && profile.ramLimitMB, g.limitMB);
  const mode = normRamMode(profile && profile.ramMode, g.mode);
  return { enabled, limitMB, mode };
}
// State monitor RAM per profil (runtime saja, tidak disimpan ke profiles.json;
// PID tidak pernah dikirim ke UI).
const ramState = new Map(); // id -> { bytes, at, overCount, restarting, cancelRestart, lastRestartAt, restartTimes[], lastError, rootPids[] }
// ---------- Makro Spotify Web: 4 ceklis ----------
// 1) Auto Play (field lama macroNonPause): tanda pause = lagu jalan,
//    dibiarkan; tanda play = berhenti, ditekan play (anti toggle v51).
// 2) Follow + Like list lagu (field lama macroSearchTitle): follow
//    artis di macroSongTitle + like lagu di macroLikeSongs saja,
//    tanpa like lagu teratas/top-N per artis.
// 3) Shuffle + Looping (macroShuffleLoop): dicek 1x saat mulai play,
//    patokan tanda pause/playing; plain shuffle + repeat all.
// 4) Penjaga (macroPenjaga): konteks putar keluar Liked Songs /
//    lagu di luar daftar like ditarik kembali cara manual user.
// Ceklis lama Auto play habis clean RAM dan field Jumlah lagu per
// artis DIHAPUS: sesudah clean RAM, Auto Play biasa yang memastikan
// play bila ceklisnya ON. Setting lama macroAutoPlayRam=true
// dimigrasi menjadi Auto Play ON agar maksud user tidak hilang;
// macroSongsPerArtist lama diabaikan. Nama field lama dipertahankan
// agar data/backup lama tetap terbaca.
// Artis bisa satu atau banyak, dipisah koma / baris baru / titik koma.
const normMacroTitle = (v) => String(v == null ? '' : v).replace(/\r\n?/g, '\n')
  .split('\n').map((line) => line.replace(/[ \t]+/g, ' ').trim()).filter(Boolean)
  .join('\n').slice(0, 1000);
const parseMacroArtists = (v) => {
  const seen = new Set(), out = [];
  for (const part of normMacroTitle(v).split(/[,;\n]+/)) {
    const name = part.replace(/\s+/g, ' ').trim().slice(0, 100);
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key); out.push(name);
    if (out.length >= 20) break;
  }
  return out;
};
// Daftar lagu spesifik untuk di-like (opsional): satu lagu per baris,
// format "Judul Lagu" atau "Judul Lagu - Nama Artis"; satu baris berisi
// koma juga diterima sebagai pemisah antar lagu. Kosong = tidak ada
// lagu yang di-like (ceklis Follow + Like hanya follow artis).
const normMacroLikeSongsText = (v) => String(v == null ? '' : v).replace(/\r\n?/g, '\n')
  .split('\n').map((line) => line.replace(/[ \t]+/g, ' ').trim()).filter(Boolean)
  .join('\n').slice(0, 3000);
const parseMacroLikeSongs = (v) => {
  const text = normMacroLikeSongsText(v);
  if (!text) return [];
  const parts = text.includes('\n') ? text.split('\n') : text.split(',');
  const seen = new Set(), out = [];
  for (const part of parts) {
    const entry = part.replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!entry) continue;
    const sep = Math.max(entry.lastIndexOf(' - '), entry.lastIndexOf(' – '), entry.lastIndexOf(' — '));
    const title = (sep > 0 ? entry.slice(0, sep) : entry).trim().slice(0, 150);
    const artist = (sep > 0 ? entry.slice(sep + 3) : '').trim().slice(0, 100);
    if (!title) continue;
    const key = (title + '|' + artist).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key); out.push({ title, artist, label: artist ? `${title} - ${artist}` : title });
    if (out.length >= 50) break;
  }
  return out;
};

// Pencocokan daftar lagu perintah vs isi Liked Songs sebenarnya.
// Normalisasi sama seperti pencarian lagu (huruf kecil, aksen &
// tanda baca diabaikan). Judul harus sama persis / awalan salah satu
// (mis. "Judul (Remastered)"); bila perintah menyebut artis, artis
// baris harus cocok (baris tanpa artis hanya dihitung bila judul
// sama persis). Lagu ekstra di Liked Songs tidak berpengaruh.
const normMatchKey = (v) => String(v || '').toLowerCase().normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
function likedRowMatchesSong(song, row) {
  const wt = normMatchKey(song && song.title);
  const rt = normMatchKey(row && row.title);
  if (!wt || !rt) return false;
  const exactTitle = rt === wt;
  if (!exactTitle && !rt.startsWith(wt) && !wt.startsWith(rt)) return false;
  const wa = normMatchKey(song && song.artist);
  if (!wa) return true;
  const artists = (Array.isArray(row && row.artists) ? row.artists : [])
    .map(normMatchKey).filter(Boolean);
  if (!artists.length) return exactTitle;
  return artists.some((a) => a === wa || a.includes(wa) || wa.includes(a));
}
function splitLikedSongs(wanted, rows) {
  const list = Array.isArray(rows) ? rows : [];
  const present = [], missing = [];
  for (const song of wanted || []) {
    (list.some((row) => likedRowMatchesSong(song, row)) ? present : missing).push(song);
  }
  return { present, missing };
}
// Penjaga: patokan keluar jalur adalah KONTEKS putar now-playing
// bukan Liked Songs (link konteks /collection/tracks), ATAU lagu
// yang play tidak ada di daftar like. Lagu masih di daftar tapi
// konteks sudah pindah ke artis/album/playlist/radio/rekomendasi
// tetap vonis keluar (celah penjaga lama yang hanya cek judul).
// Vonis butuh 2 bacaan luar yang sama berjarak >=8 detik (watcher
// profil play cek tiap ~10 dtk) agar transisi lagu tidak salah
// vonis. Iklan bukan vonis; konteks tidak terbaca jelas = jangan
// vonis, tunggu bacaan berikut. Shuffle Smart/off, repeat off/one,
// dan Next mati hanya tanda pendukung, bukan vonis tunggal.
const CONTEXT_PULL_COOLDOWN_MS = 60 * 1000;
const CONTEXT_PULL_FAIL_COOLDOWN_MS = 90 * 1000;
function classifyPlaybackContext(href, title) {
  const h = String(href || '');
  let pathname = h;
  try { pathname = new URL(h, 'https://open.spotify.com').pathname; } catch (e) {}
  if (/\/collection\/tracks\b/i.test(pathname)) return 'liked';
  if (/\/(artist|album|playlist|show|episode|genre|station|search|user)\//i.test(pathname)) return 'other';
  const t = String(title || '').replace(/\s+/g, ' ').trim();
  if (/^(liked songs|lagu yang disukai|titres lik[e\u00e9]s|lieblingssongs|canciones que te gustan|brani preferiti|gillade l[a\u00e5]tar|curtidas|polubione utwory)$/i.test(t)) return 'liked';
  return 'unknown';
}
function trackInLikeList(likeSongs, title, artists) {
  if (!title || !Array.isArray(likeSongs) || !likeSongs.length) return false;
  const row = { title, artists: Array.isArray(artists) ? artists : [] };
  return likeSongs.some((song) => likedRowMatchesSong(song, row));
}
function observeContextGuard(st, cfg, state, now = Date.now()) {
  const reset = () => { st.contextOutsideKey = ''; st.contextOutsideHits = 0; st.contextOutsideSince = 0; };
  const penjagaOn = !!cfg && (cfg.penjaga !== undefined ? !!cfg.penjaga : !!cfg.shuffleLoop);
  if (!penjagaOn || !state || !state.evidencePlaying || state.adPlaying || !state.currentTitle) {
    reset(); return { action: 'none', outside: false };
  }
  const likeSongs = Array.isArray(cfg.likeSongs) ? cfg.likeSongs : [];
  const inList = likeSongs.length
    ? trackInLikeList(likeSongs, state.currentTitle, state.currentArtists) : null;
  const contextKind = state.contextKind
    || classifyPlaybackContext(state.contextHref, state.contextTitle);
  if (contextKind === 'liked' && inList !== false) {
    reset(); return { action: 'none', outside: false, contextKind };
  }
  if (contextKind === 'unknown' && inList !== false) {
    // Konteks tidak terbaca dan lagu tidak terbukti di luar daftar:
    // jangan vonis, tunggu bacaan berikut (hitungan lama dipertahankan).
    return { action: 'unknown', outside: false, contextKind };
  }
  const key = contextKind + '|' + String(state.contextHref || '') + '|'
    + normMatchKey(state.currentTitle) + '|'
    + (state.currentArtists || []).map(normMatchKey).join(',');
  if (st.contextOutsideKey !== key) {
    st.contextOutsideKey = key; st.contextOutsideHits = 1; st.contextOutsideSince = now;
  } else st.contextOutsideHits++;
  if (st.contextOutsideHits < 2 || now - st.contextOutsideSince < 8000) {
    return { action: 'wait', outside: true, key, contextKind };
  }
  if (now < (st.contextPullCooldownUntil || 0)) return { action: 'cooldown', outside: true, key, contextKind };
  return { action: 'pull', outside: true, key, contextKind };
}
// Bentuk tersimpan pengaturan makro (field macro* yang sama di profil
// maupun makro global), ternormalisasi.
const macroFieldsOf = (src) => ({
  macroAutoOn: !!(src && src.macroAutoOn),
  // Migrasi: Auto play habis clean RAM lama -> Auto Play.
  macroNonPause: !!(src && (src.macroNonPause || src.macroAutoPlayRam)),
  macroSearchTitle: !!(src && src.macroSearchTitle),
  macroShuffleLoop: !src || src.macroShuffleLoop !== false,
  // Penjaga bawaan ON untuk profil makro lama (field belum ada).
  macroPenjaga: !src || src.macroPenjaga !== false,
  macroSongTitle: normMacroTitle(src && src.macroSongTitle),
  macroLikeSongs: normMacroLikeSongsText(src && src.macroLikeSongs),
});
const normMacroGlobal = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? macroFieldsOf(v) : null);
// Makro efektif: profil dengan macroFollowGlobal === true mengikuti
// makro global; profil lama (field belum ada) dan yang memilih
// pengaturan sendiri tetap memakai field makro profilnya. Pengaturan
// per profil lama tidak pernah ditimpa diam-diam oleh fitur global.
const effectiveMacroFields = (profile, global) => (
  profile && profile.macroFollowGlobal === true && global
    ? macroFieldsOf(global)
    : macroFieldsOf(profile)
);
const macroSettingsRaw = (profile) => ({
  autoOn: !!(profile && profile.macroAutoOn),
  autoPlay: !!(profile && (profile.macroNonPause || profile.macroAutoPlayRam)),
  followLike: !!(profile && profile.macroSearchTitle),
  // Shuffle+Looping bawaan ON untuk profil makro lama (field belum ada);
  // hanya mati bila user menghilangkan ceklisnya secara eksplisit.
  shuffleLoop: !profile || profile.macroShuffleLoop !== false,
  penjaga: !profile || profile.macroPenjaga !== false,
  songTitle: normMacroTitle(profile && profile.macroSongTitle),
  artists: parseMacroArtists(profile && profile.macroSongTitle),
  likeSongsText: normMacroLikeSongsText(profile && profile.macroLikeSongs),
  likeSongs: parseMacroLikeSongs(profile && profile.macroLikeSongs),
});
// loadMacroGlobal/ensureMacroGlobal didefinisikan di bagian settings
// (function declaration, ter-hoist). Profil pengikut global yang
// globalnya belum pernah disimpan memicu seeding sekali.
const macroSettings = (profile) => macroSettingsRaw(
  profile && profile.macroFollowGlobal === true
    ? effectiveMacroFields(profile, ensureMacroGlobal())
    : profile,
);
// State selesai scan follow+like (persisten di data profil, ikut
// Backup/Restore; clone TIDAK mewarisi — akun bisa beda). Signature
// dari setting relevan: daftar artis + daftar lagu. Signature sama = scan
// sudah tuntas untuk setting itu, langsung Lagu yang Disukai + play.
// Lagu spesifik yang tidak ketemu dicatat di notFound agar tidak scan
// ulang terus untuk lagu yang memang tidak ada.
const macroScanSignature = (cfg) => crypto.createHash('sha256').update(JSON.stringify({
  mode: cfg.likeSongs.length ? 'list' : 'follow-only',
  artists: cfg.artists.map((a) => a.toLowerCase()),
  songs: cfg.likeSongs.map((x) => x.label.toLowerCase()),
})).digest('hex');
const normMacroDone = (v) => {
  if (!v || typeof v !== 'object' || typeof v.sig !== 'string' || !/^[0-9a-f]{64}$/.test(v.sig)) return null;
  return {
    sig: v.sig,
    at: Number(v.at) > 0 ? Number(v.at) : 0,
    notFound: (Array.isArray(v.notFound) ? v.notFound : [])
      .map((x) => String(x || '').trim().slice(0, 200)).filter(Boolean).slice(0, 50),
  };
};
function markMacroDone(id, sig, notFound) {
  const list = load();
  const prof = list.find((x) => x.id === id);
  if (!prof) return false;
  // Setting berubah di tengah scan: jangan tandai, scan berikutnya
  // memakai setting baru.
  if (macroScanSignature(macroSettings(prof)) !== sig) return false;
  prof.macroDone = { sig, at: Date.now(), notFound: (notFound || []).slice(0, 50) };
  save(list);
  return true;
}
// Status akun Spotify per profil untuk badge dashboard: ada (sudah
// login) / belum / belum diketahui. Persisten di data profil (ikut
// Backup/Restore; clone TIDAK mewarisi — akun bisa beda) supaya profil
// berhenti tetap kelihatan status terakhirnya sesudah restart.
// Hanya ada/tidak ada + waktu cek; email/nama akun tidak disimpan.
const normLoginStatus = (v) => {
  if (!v || typeof v !== 'object' || typeof v.loggedIn !== 'boolean') return null;
  return { loggedIn: v.loggedIn, at: Number(v.at) > 0 ? Number(v.at) : 0 };
};
const normSpotifyLogin = normLoginStatus;
const spotifyLoginRuntime = new Map(); // id -> { loggedIn, at } cek live terakhir
const ytLoginRuntime = new Map();
const ytmLoginRuntime = new Map();
const LOGIN_RUNTIME = { spotifyLogin: spotifyLoginRuntime, ytLogin: ytLoginRuntime, ytmLogin: ytmLoginRuntime };
// Status play per layanan (runtime saja): hanya dari tab yang memang
// terbuka, tidak pernah membuka tab baru untuk cek. null = tab tidak ada.
const playRuntime = new Map(); // id -> { spotify, youtube, ytmusic } tiap {state,at}|null
function notePlayState(id, service, state) {
  if (!id || !['spotify','youtube','ytmusic'].includes(service)) return;
  const cur = playRuntime.get(id) || { spotify: null, youtube: null, ytmusic: null };
  cur[service] = state ? { state, at: Date.now() } : null;
  playRuntime.set(id, cur);
}
function noteLoginStatus(id, field, loggedIn) {
  if (typeof loggedIn !== 'boolean' || !id || !LOGIN_RUNTIME[field]) return;
  const now = Date.now();
  const runtime = LOGIN_RUNTIME[field];
  const rt = runtime.get(id);
  runtime.set(id, { loggedIn, at: now });
  // Tulis ke profiles.json hanya bila status berubah atau cek
  // terakhir sudah >10 menit, agar watcher tidak menulis file terus.
  if (rt && rt.loggedIn === loggedIn && now - rt.at < 600000) return;
  try {
    const list = load();
    const prof = list.find((x) => x.id === id);
    if (!prof) return;
    const cur = normLoginStatus(prof[field]);
    if (cur && cur.loggedIn === loggedIn && now - cur.at < 600000) return;
    prof[field] = { loggedIn, at: now };
    save(list);
  } catch (e) { /* badge saja: gagal simpan tidak mengganggu makro */ }
}
const noteSpotifyLogin = (id, loggedIn) => noteLoginStatus(id, 'spotifyLogin', loggedIn);
const noteSpotifyLoginFromState = (id, state) => {
  if (!state || typeof state.loggedIn !== 'boolean') return;
  const st = macroStateOf(id);
  if (state.loggedIn) { st.loginOutHits = 0; st.loginOutSince = 0; noteSpotifyLogin(id, true); return; }
  // Belum login TIDAK langsung divonis dari satu bacaan: halaman yang
  // baru loading / consent banner / sesi cookie yang sedang dipulihkan
  // bisa sesaat menampilkan tombol login. Badge "-" hanya sesudah
  // tanda belum login terbaca berulang dalam rentang waktu, atau
  // halaman accounts.spotify.com yang tegas.
  const now = Date.now();
  if (!st.loginOutSince) st.loginOutSince = now;
  st.loginOutHits = (st.loginOutHits || 0) + 1;
  const span = now - st.loginOutSince;
  if ((st.loginOutHits >= 3 && span >= 15000) || (state.onAccountsPage && st.loginOutHits >= 2 && span >= 5000)) {
    noteSpotifyLogin(id, false);
  }
};
// Vonis belum login terkonfirmasi (sudah dicek berulang): badge "-".
const noteSpotifyLoggedOutConfirmed = (id) => {
  const st = macroStateOf(id);
  st.loginOutHits = 0; st.loginOutSince = 0;
  noteSpotifyLogin(id, false);
};
function applyMacroFields(target, body) {
  if ('macroFollowGlobal' in body) target.macroFollowGlobal = !!body.macroFollowGlobal;
  if ('macroAutoOn' in body) target.macroAutoOn = !!body.macroAutoOn;
  if ('macroNonPause' in body) target.macroNonPause = !!body.macroNonPause;
  if ('macroSearchTitle' in body) target.macroSearchTitle = !!body.macroSearchTitle;
  // Field lama dari data/backup/client lama: Auto play habis clean
  // RAM dimigrasi ke Auto Play, Jumlah lagu per artis dibuang.
  if ('macroAutoPlayRam' in body && body.macroAutoPlayRam) target.macroNonPause = true;
  delete target.macroAutoPlayRam;
  delete target.macroSongsPerArtist;
  if ('macroShuffleLoop' in body) target.macroShuffleLoop = !!body.macroShuffleLoop;
  if ('macroPenjaga' in body) target.macroPenjaga = !!body.macroPenjaga;
  if ('macroSongTitle' in body) target.macroSongTitle = normMacroTitle(body.macroSongTitle);
  if ('macroLikeSongs' in body) target.macroLikeSongs = normMacroLikeSongsText(body.macroLikeSongs);
  if ('macroDone' in target) {
    const done = normMacroDone(target.macroDone);
    if (done) target.macroDone = done; else delete target.macroDone;
  }
  for (const field of ['spotifyLogin', 'ytLogin', 'ytmLogin']) {
    if (field in target) {
      const sl = normLoginStatus(target[field]);
      if (sl) target[field] = sl; else delete target[field];
    }
  }
  return target;
}
// ---------- Timer acak buka/tutup (menit, manual per profil) ----------
// Range jeda acak dalam MENIT (boleh desimal, mis. 0.5). Bawaan 0-0 =
// mati, perilaku lama tidak berubah sampai user mengisi. Jeda acak
// DITAMBAHKAN ke durasi dasar: fase nyala = onMinutes + acak tutup,
// fase jeda = offMinutes + acak buka, jadi tiap profil buka/tutup
// menyebar dan tidak serentak. Start/Stop massal memakai range yang
// sama sebagai jeda sebelum aksi; Start/Stop manual satu profil
// TIDAK dijeda (langsung, sekaligus membatalkan aksi massal pending).
const RANDOM_MINUTES_MAX = 1440;
const normRandomMinutes = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(RANDOM_MINUTES_MAX, Math.round(n * 100) / 100);
};
const normRandomRange = (minV, maxV) => {
  let lo = normRandomMinutes(minV), hi = normRandomMinutes(maxV);
  if (hi < lo) [lo, hi] = [hi, lo]; // dari > sampai: tukar, bukan error
  return [lo, hi];
};
function applyTimerRandomFields(target, body) {
  const merged = { ...target, ...body };
  let loV = merged.randomMin, hiV = merged.randomMax;
  if (loV === undefined && hiV === undefined) { // data lama
    const los=[merged.randomOpenMin,merged.randomCloseMin].map(Number).filter((n)=>Number.isFinite(n)&&n>0);
    const his=[merged.randomOpenMax,merged.randomCloseMax].map(Number).filter((n)=>Number.isFinite(n)&&n>0);
    loV = los.length ? Math.min(...los) : 0; hiV = his.length ? Math.max(...his) : 0;
  }
  const [lo, hi] = normRandomRange(loV, hiV);
  target.randomMin = lo; target.randomMax = hi;
  delete target.randomOpenMin; delete target.randomOpenMax; delete target.randomCloseMin; delete target.randomCloseMax;
  return target;
}
const randomDelayMinutes = (profile) => {
  let loV = profile && profile.randomMin, hiV = profile && profile.randomMax;
  if (loV === undefined && hiV === undefined && profile) {
    const los=[profile.randomOpenMin,profile.randomCloseMin].map(Number).filter((n)=>Number.isFinite(n)&&n>0);
    const his=[profile.randomOpenMax,profile.randomCloseMax].map(Number).filter((n)=>Number.isFinite(n)&&n>0);
    loV = los.length ? Math.min(...los) : 0; hiV = his.length ? Math.max(...his) : 0;
  }
  const [lo, hi] = normRandomRange(loV, hiV);
  if (hi <= 0) return 0;
  return Math.round((lo + Math.random() * (hi - lo)) * 100) / 100;
};
// State makro runtime saja (tidak disimpan): busy, timer terjadwal,
// kapan terakhir klik play (throttle Auto Play), aksi/error terakhir
// untuk ditampilkan di kolom Status dashboard.
const macroState = new Map(); // id -> { busy, pendingReason, timer, lastPlayClickAt, lastAction, lastError, lastAt, playing, playStatus, initialEnsureFor }
const macroStateOf = (id) => {
  let st = macroState.get(id);
  if (!st) { st = { busy: false, pendingReason: '', pendingOpts: null, shuffleEnsuredFor: 0, timer: null, timerReason: '', lastPlayClickAt: 0, lastAction: '', lastError: '', lastAt: 0, playing: null, playStatus: '', initialEnsureFor: 0, loginSeen: null, loginStableSince: 0, loginAttempts: 0, loginRetryAfter: 0, lastLoginCheckAt: 0, loginOutHits: 0, loginOutSince: 0, playObs: null, pausedHits: 0, pausedSince: 0, noTrackHits: 0, noTrackSince: 0, playClickCooldownUntil: 0, playToggleCooldownUntil: 0, playTransitions: [], lastPlayVerdict: '', playClickInFlight: false, ensurePlayActive: false, playClickTimes: [], playBudgetResetAt: 0, queue: [], lastWatcherSpotifyAt: 0, contextOutsideKey: '', contextOutsideHits: 0, contextOutsideSince: 0, contextPullCooldownUntil: 0, lastModeGuardAt: 0 }; macroState.set(id, st); }
  return st;
};
const ramStateOf = (id) => {
  let st = ramState.get(id);
  if (!st) { st = { bytes: null, at: 0, overCount: 0, restarting: false, acting: false, cancelRestart: false, lastRestartAt: 0, restartTimes: [], actionTimes: [], peakBytes: null, peakAt: 0, overSince: 0, metric: '', stagedLightAt: 0, lastActionAt: 0, lastActionKind: '', lastActionMode: '', lastActionBytes: null, lastError: '', rootPids: [] }; ramState.set(id, st); }
  return st;
};
// Riwayat Timer Global terakhir (cakupan All/negara + ceklis + angka):
// tersimpan di settings.json, jadi dialog Timer Global dibuka lagi
// menampilkan persis setting terakhir, bukan kosong/OFF. timerOn null
// = cakupan campur ON/OFF dan user tidak menyentuh ceklis saat simpan
// (keadaan tiap profil dipertahankan). Scope: 'all', '__none__'
// (tanpa negara), atau kode negara 2 huruf.
const normTimerGlobal = (v) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const rawScope = String(v.scope || 'all').trim();
  const scope = rawScope === 'all' || rawScope === '__none__' ? rawScope
    : (/^[A-Za-z]{2}$/.test(rawScope) ? rawScope.toUpperCase() : null);
  if (!scope) return null;
  const [randomMin, randomMax] = normRandomRange(v.randomMin, v.randomMax);
  return {
    scope,
    timerOn: v.timerOn === true ? true : v.timerOn === false ? false : null,
    onMinutes: Number(v.onMinutes) > 0 ? Number(v.onMinutes) : 720,
    offMinutes: Number(v.offMinutes) > 0 ? Number(v.offMinutes) : 180,
    loopCount: Math.max(0, Math.floor(Number(v.loopCount) || 0)),
    randomMin, randomMax,
    savedAt: typeof v.savedAt === 'string' && v.savedAt ? v.savedAt : null,
  };
};
const normActivity = (a) => {
  if (!a || !Array.isArray(a.ids)) return null;
  const ids = [...new Set(a.ids.filter((x) => typeof x === 'string' && /^[\w-]{1,64}$/.test(x)))].slice(0, 500);
  return ids.length ? { ids, savedAt: a.savedAt || null } : null;
};
function loadSettings() {
  try {
    const j = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    return { defaultBrowser: normBrowser(j.defaultBrowser) || 'chrome', autoRefresh: normAutoRefresh(j.autoRefresh), ramGuard: normRamGuardSettings(j.ramGuard), macroGlobal: normMacroGlobal(j.macroGlobal), macroGlobalUnified: j.macroGlobalUnified === true, activity: normActivity(j.activity), timerGlobal: normTimerGlobal(j.timerGlobal) };
  } catch (e) {
    if (fs.existsSync(SETTINGS_FILE)) quarantineCorrupt(SETTINGS_FILE, e);
    return { defaultBrowser: 'chrome', autoRefresh: normAutoRefresh(null), ramGuard: normRamGuardSettings(null), macroGlobal: null, macroGlobalUnified: false, activity: null, timerGlobal: null };
  }
}
// Simpan sebagian saja (merge): mengubah defaultBrowser tidak menghapus
// autoRefresh/makro global dan sebaliknya.
function saveSettings(st) {
  const cur = loadSettings();
  const next = {
    defaultBrowser: normBrowser(st && st.defaultBrowser) || cur.defaultBrowser,
    autoRefresh: st && st.autoRefresh ? normAutoRefresh(st.autoRefresh) : cur.autoRefresh,
    ramGuard: st && st.ramGuard ? normRamGuardSettings(st.ramGuard) : cur.ramGuard,
    macroGlobal: st && st.macroGlobal ? normMacroGlobal(st.macroGlobal) : cur.macroGlobal,
    macroGlobalUnified: st && 'macroGlobalUnified' in st ? !!st.macroGlobalUnified : cur.macroGlobalUnified,
    activity: st && 'activity' in st ? normActivity(st.activity) : cur.activity,
    timerGlobal: st && 'timerGlobal' in st ? normTimerGlobal(st.timerGlobal) : cur.timerGlobal,
  };
  if (!next.macroGlobal) { delete next.macroGlobal; delete next.macroGlobalUnified; }
  if (!next.timerGlobal) delete next.timerGlobal;
  writeFileAtomic(SETTINGS_FILE, JSON.stringify(next, null, 2));
  macroGlobalCache = next.macroGlobal || null;
  return next;
}
// ---------- Makro global (satu pengaturan untuk profil pengikut) ----------
// Tersimpan di data/settings.json (ikut Backup/Restore lewat settings).
// Cache di memori: macroSettings() dipanggil watcher berkala.
let macroGlobalCache; // undefined = belum dibaca, null = belum ada
function loadMacroGlobal() {
  if (macroGlobalCache !== undefined) return macroGlobalCache;
  macroGlobalCache = loadSettings().macroGlobal;
  return macroGlobalCache;
}
// Pertama kali fitur global dipakai: isi dari pengaturan makro yang
// paling umum di profil yang makronya aktif (seri -> yang pertama
// ditemukan); tidak ada yang aktif -> paling umum dari semua profil.
// Profil lama sendiri tidak diubah apa pun oleh seeding ini.
function ensureMacroGlobal() {
  const cur = loadMacroGlobal();
  if (cur) return cur;
  const list = load();
  const active = list.filter((p) => p && p.macroAutoOn);
  const candidates = active.length ? active : list;
  const counts = new Map();
  for (const p of candidates) {
    const fields = macroFieldsOf(p);
    const key = JSON.stringify(fields);
    const hit = counts.get(key);
    if (hit) hit.n++; else counts.set(key, { n: 1, fields });
  }
  let seed = macroFieldsOf(null);
  let best = 0;
  for (const hit of counts.values()) {
    if (hit.n > best) { best = hit.n; seed = hit.fields; }
  }
  macroGlobalCache = seed; // seeding hanya tampilan awal; tersimpan saat user menekan Simpan
  return seed;
}
const macroGlobalCounts = (list) => ({
  total: list.length,
  follow: list.filter((p) => p && p.macroFollowGlobal === true).length,
  own: list.filter((p) => !p || p.macroFollowGlobal !== true).length,
});
// Makro Global = SATU pengaturan setara semua setting: nilainya ditulis
// ke field makro SEMUA profil (bukan hanya pengikut), jadi sub menu
// Makro, tab Makro di Edit Profil, dan ceklis Auto ON baris profil
// selalu menampilkan nilai yang sama persis dengan Makro Global.
function applyMacroGlobalToAll(global) {
  const fields = macroFieldsOf(global);
  const list = load();
  for (const p of list) { Object.assign(p, fields); p.macroFollowGlobal = true; }
  save(list);
  return list;
}
// Migrasi sekali: makro global yang sudah tersimpan user sebelum v53
// (mis. artis + daftar lagu sudah diisi tapi profil lama masih
// "pengaturan sendiri" sehingga sub menu Makro kosong) langsung
// diterapkan ke semua profil saat server menyala, tanpa copy-paste.
function migrateSavedMacroGlobal() {
  const st = loadSettings();
  if (!st.macroGlobal || st.macroGlobalUnified) return false;
  applyMacroGlobalToAll(st.macroGlobal);
  saveSettings({ macroGlobal: st.macroGlobal, macroGlobalUnified: true });
  return true;
}

function registryAppPath(exeName) {
  if (process.platform !== 'win32' || !exeName) return null;
  for (const hive of ['HKCU', 'HKLM']) {
    try {
      const r = spawnSync('reg', ['query', `${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exeName}`, '/ve'],
        { encoding: 'utf8', timeout: 4000, windowsHide: true });
      const m = String(r.stdout || '').match(/REG_(?:EXPAND_)?SZ\s+(.+)/);
      if (m) {
        const p = m[1].trim().replace(/^"|"$/g, '').replace(/%([^%]+)%/g, (_, k) => process.env[k] || '');
        if (p && fs.existsSync(p)) return p;
      }
    } catch (e) {}
  }
  return null;
}

function findBrowserExecutable(id) {
  const def = BROWSER_DEFS.find((b) => b.id === id);
  if (!def) return null;
  let candidates = [];
  if (process.platform === 'win32') {
    const roots = [process.env.PROGRAMFILES || 'C:\\Program Files',
      process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)',
      process.env.LOCALAPPDATA || ''].filter(Boolean);
    for (const rel of def.win) for (const root of roots) candidates.push(path.join(root, ...rel));
  } else if (process.platform === 'darwin') candidates = def.mac;
  else candidates = def.linux;
  const found = candidates.find((p) => p && fs.existsSync(p));
  return found || registryAppPath(def.reg);
}

let browserCache = null, browserCacheAt = 0;
function detectBrowsers() {
  if (browserCache && Date.now() - browserCacheAt < 30000) return browserCache;
  browserCache = BROWSER_DEFS.map((b) => {
    const exe = findBrowserExecutable(b.id);
    return { id: b.id, label: b.label, installed: !!exe, path: exe || null };
  });
  browserCacheAt = Date.now();
  return browserCache;
}

// Browser efektif profil: kunci browser (browserLock) -> pilihan profil ->
// default global -> Chrome. Profil terkunci SELALU memakai browser kuncinya,
// mengabaikan selector per profil dan default global.
function effectiveBrowser(profile) {
  return normBrowser(profile && profile.browserLock)
    || normBrowser(profile && profile.browser)
    || loadSettings().defaultBrowser || 'chrome';
}
const lockedBrowser = (profile) => normBrowser(profile && profile.browserLock);
const lockedMissingError = (id) => new Error(
  `Profil ini terkunci ke ${browserLabel(id)}, tapi ${browserLabel(id)} tidak terinstall di PC ini. ` +
  'Install dulu, atau buka kunci (\u{1F513}) profil ini untuk memakai browser lain.');

// Script injected into every page/frame of the profile to apply the fingerprint.
// Prinsip: tiap profil BEDA (seed sendiri), tapi stabil tiap Start dan konsisten
// sebagai satu perangkat nyata. Seed lama (1-200) diperluas deterministik dari
// id+seed agar ruang seed besar tanpa mengubah identitas profil lain.
function expandSeed(profile) {
  const raw = Number(profile && profile.seed) || 1;
  if (raw > 1000000) return raw >>> 0;
  const str = String((profile && profile.id) || '') + ':' + raw;
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0) || 1;
}
const gpuClassOf = (renderer) => {
  const r = String(renderer || '');
  if (/RTX|RX 6|RX 7|Adreno \(TM\) 7|Mali-G7|Apple M[123]/i.test(r)) return 'high';
  if (/GTX|RX 5|Iris.*Xe|Adreno \(TM\) 6|Mali-G6/i.test(r)) return 'mid';
  return 'integrated';
};
// deviceMemory Chrome asli hanya 0.25/0.5/1/2/4/8 (dipotong di 8); iOS tidak punya.
function normDeviceMemory(v, osKey) {
  if (osKey === 'ios') return null;
  const n = Number(v);
  if (!n) return null;
  const allowed = [0.25, 0.5, 1, 2, 4, 8];
  let best = allowed[0];
  for (const a of allowed) if (Math.abs(a - n) < Math.abs(best - n)) best = a;
  return Math.min(8, best);
}
// Daftar bahasa profil dari satu locale: [locale, bahasa dasar, 'en'].
// Satu sumber untuk navigator.languages, header Accept-Language, --lang,
// dan Preferences Chromium, supaya tidak ada jalur yang tertinggal bahasa
// lama (penyebab "Language Anomaly" di situs cek fingerprint).
function languagesFor(locale) {
  const loc = String(locale || '').trim() || 'en-US';
  const base = loc.split('-')[0];
  const langs = base === loc ? [loc] : [loc, base];
  if (!langs.includes('en')) langs.push('en');
  return langs;
}
function acceptLanguageFor(locale) {
  return languagesFor(locale).map((l, i) => (i === 0 ? l : `${l};q=${(1 - i * 0.1).toFixed(1)}`)).join(',');
}
// Samakan bahasa tersimpan di folder profil Chromium (intl.accept_languages)
// dengan locale IP saat ini SEBELUM browser dibuka. Tanpa ini, profil lama
// yang pernah dibuka dengan bahasa lain (mis. id-ID) tetap mengirim
// Accept-Language lama walau navigator.language sudah dipatch, dan tab
// restore sesi bisa termuat sebelum override CDP sempat dipasang.
function syncProfileLanguagePrefs(profileDir, locale) {
  if (!profileDir || !locale) return;
  try {
    const prefFile = path.join(profileDir, 'Default', 'Preferences');
    let prefs = {};
    try { prefs = JSON.parse(fs.readFileSync(prefFile, 'utf8')); } catch (e) { prefs = {}; }
    if (!prefs || typeof prefs !== 'object') prefs = {};
    prefs.intl = { ...(prefs.intl || {}), accept_languages: languagesFor(locale).join(',') };
    fs.mkdirSync(path.dirname(prefFile), { recursive: true });
    fs.writeFileSync(prefFile, JSON.stringify(prefs));
  } catch (e) { /* gagal menulis Preferences tidak boleh menggagalkan Start */ }
}

// Fungsi ini diserialisasi (toString) dan dijalankan di halaman profil.
// Harus self-contained: tidak boleh merujuk variabel server.
function fpMain(cfg) {
  const patched = new WeakMap();
  const origToString = Function.prototype.toString;
  const mark = (fn, orig) => { try { patched.set(fn, orig); } catch (e) {} return fn; };
  try {
    const ts = function () {
      if (patched.has(this)) return origToString.call(patched.get(this));
      return origToString.call(this);
    };
    patched.set(ts, origToString);
    Function.prototype.toString = ts;
  } catch (e) {}
  const def = (o, k, v) => {
    try {
      const g = function () { return v; };
      const native = Object.getOwnPropertyDescriptor(o, k);
      if (native && native.get) patched.set(g, native.get);
      Object.defineProperty(o, k, { get: g, configurable: true, enumerable: true });
    } catch (e) {}
  };
  const seed = cfg.seed32 >>> 0;
  const hash = (a, b) => {
    let h = seed ^ Math.imul(a + 1, 2654435761) ^ Math.imul(b + 1, 40503);
    h = Math.imul(h ^ (h >>> 15), 2246822519);
    h ^= h >>> 13; h = Math.imul(h, 3266489917); h ^= h >>> 16;
    return h >>> 0;
  };
  const rand = (n) => (hash(n, 7919) % 10000) / 10000;
  const NAV = Navigator.prototype;
  if (cfg.platform) def(NAV, 'platform', cfg.platform);
  if (cfg.cores) def(NAV, 'hardwareConcurrency', cfg.cores);
  if (cfg.mem) def(NAV, 'deviceMemory', cfg.mem);
  def(NAV, 'maxTouchPoints', cfg.mobile ? 5 : 0);
  def(NAV, 'webdriver', false);
  def(NAV, 'vendor', cfg.os === 'ios' ? 'Apple Computer, Inc.' : 'Google Inc.');
  def(NAV, 'productSub', '20030107');
  def(NAV, 'pdfViewerEnabled', true);
  def(NAV, 'cookieEnabled', true);
  def(NAV, 'doNotTrack', null);
  if (cfg.locale) {
    def(NAV, 'language', cfg.locale);
    const langs = Array.isArray(cfg.languages) && cfg.languages.length ? cfg.languages : [cfg.locale];
    def(NAV, 'languages', Object.freeze(langs.slice()));
  }
  if (cfg.brave) {
    try {
      const braveObj = { isBrave: mark(function () { return Promise.resolve(true); }, navigator.brave && navigator.brave.isBrave) };
      def(NAV, 'brave', braveObj);
    } catch (e) {}
  }
  // Screen selaras resolusi profil
  try {
    const sw = cfg.width, sh = cfg.height;
    if (sw && sh && !cfg.followScreen) {
      def(Screen.prototype, 'width', sw);
      def(Screen.prototype, 'height', sh);
      def(Screen.prototype, 'availWidth', sw);
      def(Screen.prototype, 'availHeight', Math.max(200, sh - cfg.availTrim));
      def(Screen.prototype, 'availLeft', 0);
      def(Screen.prototype, 'availTop', 0);
      def(Screen.prototype, 'colorDepth', 24);
      def(Screen.prototype, 'pixelDepth', 24);
    }
    if (cfg.dpr) def(window, 'devicePixelRatio', cfg.dpr);
    if (cfg.winW && cfg.winH) {
      def(window, 'outerWidth', cfg.winW);
      def(window, 'outerHeight', cfg.winH);
    }
  } catch (e) {}
  // Battery / connection / storage: nilai umum realistis, stabil per profil
  try {
    if (navigator.getBattery) {
      const batt = {
        charging: true, chargingTime: 0, dischargingTime: Infinity,
        level: 0.82 + Math.floor(rand(11) * 18) / 100,
        addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
        onchargingchange: null, onchargingtimechange: null, ondischargingtimechange: null, onlevelchange: null,
      };
      const orig = navigator.getBattery;
      navigator.getBattery = mark(function () { return Promise.resolve(batt); }, orig);
    }
  } catch (e) {}
  try {
    const conn = navigator.connection;
    if (conn) {
      const proto = Object.getPrototypeOf(conn);
      def(proto, 'effectiveType', '4g');
      def(proto, 'downlink', 6 + Math.floor(rand(12) * 14));
      def(proto, 'rtt', [50, 100][hash(13, 1) % 2]);
      def(proto, 'saveData', false);
    }
  } catch (e) {}
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const orig = navigator.storage.estimate.bind(navigator.storage);
      const quota = (40 + Math.floor(rand(14) * 80)) * 1024 * 1024 * 1024;
      navigator.storage.estimate = mark(function () {
        return Promise.resolve({ usage: 20 * 1024 * 1024 + Math.floor(rand(15) * 400) * 1024 * 1024, quota, usageDetails: {} });
      }, orig);
    }
  } catch (e) {}
  try {
    if (navigator.permissions && navigator.permissions.query) {
      const orig = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = mark(function (desc) {
        const name = desc && desc.name;
        if (name === 'geolocation' || name === 'notifications' || name === 'camera' || name === 'microphone') {
          const state = name === 'geolocation' && cfg.geoGranted ? 'granted' : 'prompt';
          return Promise.resolve({ state, name, onchange: null, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; } });
        }
        return orig(desc);
      }, orig);
    }
  } catch (e) {}
  try {
    if (window.speechSynthesis && speechSynthesis.getVoices) {
      const orig = speechSynthesis.getVoices.bind(speechSynthesis);
      const base = cfg.os === 'mac' || cfg.os === 'ios'
        ? [['Samantha', 'en-US'], ['Alex', 'en-US'], ['Daniel', 'en-GB']]
        : cfg.os === 'android'
          ? [['Google US English', 'en-US'], ['Google UK English Female', 'en-GB']]
          : [['Microsoft David - English (United States)', 'en-US'], ['Microsoft Zira - English (United States)', 'en-US'], ['Microsoft Mark - English (United States)', 'en-US']];
      if (cfg.locale && !base.some((v) => v[1] === cfg.locale)) {
        const nm = cfg.os === 'windows' ? 'Microsoft ' + cfg.locale : 'Google ' + cfg.locale;
        base.push([nm, cfg.locale]);
      }
      const voices = base.map(([name, lang], i) => ({
        name, lang, voiceURI: name, localService: cfg.os !== 'android', default: i === 0,
      }));
      speechSynthesis.getVoices = mark(function () { return voices.slice(); }, orig);
    }
  } catch (e) {}
  // Media devices: jumlah/kind dari profil, label generik OS (bukan nama driver
  // asli). Label hanya muncul bila browser asli juga menampilkan label
  // (setelah izin), meniru perilaku Chrome. getUserMedia tidak disentuh.
  if (cfg.audioInputs != null || cfg.videoInputs != null || cfg.audioOutputs != null) {
    try {
      const md = navigator.mediaDevices;
      if (md && md.enumerateDevices) {
        const origEnum = md.enumerateDevices.bind(md);
        const labels = {
          windows: { audioinput: 'Microphone (Realtek(R) Audio)', audiooutput: 'Speakers (Realtek(R) Audio)', videoinput: 'Integrated Camera' },
          mac: { audioinput: 'MacBook Pro Microphone', audiooutput: 'MacBook Pro Speakers', videoinput: 'FaceTime HD Camera' },
          linux: { audioinput: 'Built-in Audio Analog Stereo', audiooutput: 'Built-in Audio Analog Stereo', videoinput: 'Integrated Camera' },
          android: { audioinput: 'Microphone', audiooutput: 'Speaker', videoinput: 'Camera' },
          ios: { audioinput: 'Microphone', audiooutput: 'Speaker', videoinput: 'Camera' },
        }[cfg.os] || {};
        const mkId = (kind, i) => Array.from({ length: 64 }, (_, k) => '0123456789abcdef'[hash(i * 131 + kind.length, k) % 16]).join('');
        const build = (showLabels) => {
          const out = [];
          const add = (kind, n) => {
            for (let i = 0; i < n; i++) {
              const deviceId = i === 0 && kind !== 'videoinput' ? 'default' : mkId(kind, i);
              const groupId = mkId('group' + kind, i).slice(0, 64);
              const label = showLabels ? (i === 0 ? labels[kind] || '' : (labels[kind] || kind) + ' ' + (i + 1)) : '';
              let obj;
              try { obj = Object.create(window.MediaDeviceInfo.prototype); } catch (e) { obj = {}; }
              const props = { deviceId, kind, label, groupId };
              for (const k of Object.keys(props)) {
                try { Object.defineProperty(obj, k, { get: () => props[k], enumerable: true, configurable: true }); } catch (e) { obj[k] = props[k]; }
              }
              obj.toJSON = function () { return { deviceId, kind, label, groupId }; };
              out.push(obj);
            }
          };
          add('audioinput', cfg.audioInputs || 0);
          add('videoinput', cfg.videoInputs || 0);
          add('audiooutput', cfg.audioOutputs || 0);
          return out;
        };
        md.enumerateDevices = mark(function () {
          return origEnum().then(
            (real) => build(real.some((d) => d.label)),
            () => build(false));
        }, origEnum);
      }
    } catch (e) {}
  }
  // Fonts: check + measureText untuk font yang tidak dimiliki profil
  if (cfg.fonts && cfg.fonts.length) {
    try {
      const have = new Set(cfg.fonts.map((x) => x.toLowerCase()));
      const known = new Set(cfg.knownFonts.map((x) => x.toLowerCase()));
      const famOf = (font) => String(font).replace(/^.*?\d+(?:px|pt|em|rem|%)\s*(?:\/\s*[^\s]+\s*)?/i, '')
        .split(',').map((x) => x.trim().replace(/^["']|["']$/g, '').toLowerCase());
      if (document.fonts && document.fonts.check) {
        const origCheck = document.fonts.check.bind(document.fonts);
        document.fonts.check = mark(function (font, text) {
          const fams = famOf(font);
          if (fams.some((f) => have.has(f))) return true;
          if (fams.some((f) => known.has(f))) return false;
          return origCheck(font, text);
        }, origCheck);
      }
      const origMeasure = CanvasRenderingContext2D.prototype.measureText;
      const GENERIC = ['sans-serif', 'serif', 'monospace', 'cursive', 'fantasy', 'system-ui'];
      CanvasRenderingContext2D.prototype.measureText = mark(function (text) {
        try {
          const fams = famOf(this.font);
          const missing = fams.some((f) => known.has(f) && !have.has(f));
          const present = fams.some((f) => have.has(f));
          if (missing && !present) {
            // Ukur HANYA dengan generic fallback yang memang ditulis di
            // daftar font (mis. "'Menlo', monospace" -> monospace saja),
            // persis seperti browser tanpa font itu. Mengganti semuanya
            // jadi sans-serif membuat lebarnya beda dari baseline
            // monospace/serif, sehingga detector membaca font macOS/Linux
            // sebagai "terpasang" di profil Windows (whoer: Fonts
            // Windows+macOS+Linux).
            const generic = fams.find((f) => GENERIC.includes(f)) || 'sans-serif';
            const saved = this.font;
            this.font = saved.replace(/^(.*?\d+(?:px|pt|em|rem|%)\s*(?:\/\s*[^\s]+\s*)?).*$/i, '$1' + generic);
            const r = origMeasure.call(this, text);
            this.font = saved;
            return r;
          }
        } catch (e) {}
        return origMeasure.call(this, text);
      }, origMeasure);
    } catch (e) {}
  }
  // ClientRect: noise sub-piksel sangat halus, stabil per profil (seed)
  // dan konsisten untuk rect yang sama, dengan relasi DOMRect tetap valid
  // (right-left=width, bottom-top=height, x=left, y=top). Tanpa ini rect
  // serba bulat/kaku terbaca "ClientRect Fingerprint Invalid"; noise kasar
  // atau berubah tiap panggilan juga invalid dan bisa menggeser layout.
  // Pergeseran maks ~0,01px: tidak terlihat dan tidak mengganggu klik.
  if (cfg.clientRectNoise) {
    try {
      const rectNoise = (r) => {
        if (!r || !isFinite(r.left) || !isFinite(r.top)) return r;
        const q = (v) => Math.round(v * 64);
        const dx = ((hash(q(r.left), q(r.top)) % 2001) - 1000) / 100000; // ±0,01px
        const dy = ((hash(q(r.top), q(r.left) + 17) % 2001) - 1000) / 100000;
        const dw = r.width > 0 ? ((hash(q(r.width), q(r.height) + 31) % 1001) - 500) / 100000 : 0; // ±0,005px
        const dh = r.height > 0 ? ((hash(q(r.height), q(r.width) + 47) % 1001) - 500) / 100000 : 0;
        const w = Math.max(0, r.width + dw);
        const h = Math.max(0, r.height + dh);
        if (typeof DOMRect === 'function') {
          try { return new DOMRect(r.left + dx, r.top + dy, w, h); } catch (e) {}
        }
        const x = r.left + dx, y = r.top + dy;
        return { x, y, left: x, top: y, width: w, height: h, right: x + w, bottom: y + h,
          toJSON() { return { x, y, left: x, top: y, width: w, height: h, right: x + w, bottom: y + h }; } };
      };
      const patchRectProto = (proto) => {
        if (!proto) return;
        if (proto.getBoundingClientRect) {
          const origGBCR = proto.getBoundingClientRect;
          proto.getBoundingClientRect = mark(function () { return rectNoise(origGBCR.call(this)); }, origGBCR);
        }
        if (proto.getClientRects) {
          const origGCR = proto.getClientRects;
          proto.getClientRects = mark(function () {
            const list = origGCR.call(this);
            const items = [];
            for (let i = 0; i < list.length; i++) items.push(rectNoise(list[i]));
            // Kembalikan DOMRectList asli (bukan array biasa) agar
            // instanceof/pemeriksaan tipe detector tetap valid.
            let out;
            try { out = Object.create(DOMRectList.prototype); } catch (e) { out = []; }
            items.forEach((r, i) => { try { Object.defineProperty(out, i, { value: r, enumerable: true }); } catch (e) { out[i] = r; } });
            try { Object.defineProperty(out, 'length', { value: items.length }); } catch (e) { out.length = items.length; }
            out.item = (i) => items[i] || null;
            return out;
          }, origGCR);
        }
      };
      patchRectProto(window.Element && Element.prototype);
      patchRectProto(window.Range && Range.prototype);
    } catch (e) {}
  }
  // WebGL: vendor/renderer + parameter mengikuti kelas GPU yang diakui
  if (cfg.webglVendor || cfg.webglRenderer) {
    const hi = cfg.gpuClass === 'high';
    const mid = cfg.gpuClass === 'mid';
    const params = {
      3379: hi || mid ? 16384 : 8192,        // MAX_TEXTURE_SIZE
      34076: hi || mid ? 16384 : 8192,       // MAX_CUBE_MAP_TEXTURE_SIZE
      34024: hi || mid ? 16384 : 8192,       // MAX_RENDERBUFFER_SIZE
      34930: hi ? 32 : 16,                   // MAX_TEXTURE_IMAGE_UNITS
      35661: hi ? 32 : 16,                   // MAX_COMBINED_TEXTURE_IMAGE_UNITS
      36347: hi ? 1024 : 512,                // MAX_FRAGMENT_UNIFORM_VECTORS
      36349: hi ? 1024 : 512,                // MAX_VERTEX_UNIFORM_VECTORS
      34921: 16,                             // MAX_VERTEX_ATTRIBS
      36183: hi ? 8 : 4,                     // MAX_SAMPLES (WebGL2)
      35373: hi || mid ? 16384 : 8192,       // MAX_3D_TEXTURE_SIZE
      35374: hi ? 2048 : 1024,               // MAX_ARRAY_TEXTURE_LAYERS
    };
    const patchGL = (proto) => {
      if (!proto) return;
      const origGP = proto.getParameter;
      proto.getParameter = mark(function (param) {
        if (param === 37445 && cfg.webglVendor) return cfg.webglVendor;
        if (param === 37446 && cfg.webglRenderer) return cfg.webglRenderer;
        if (param === 7936) return 'WebKit';
        if (param === 7937) return 'WebKit WebGL';
        if (param === 3386) return new Int32Array([params[3379], params[3379]]); // MAX_VIEWPORT_DIMS
        if (param === 33901 || param === 33902) return new Float32Array([1, 1]); // ALIASED_*_RANGE
        if (Object.prototype.hasOwnProperty.call(params, param)) return params[param];
        return origGP.call(this, param);
      }, origGP);
      const origExt = proto.getSupportedExtensions;
      if (origExt) {
        proto.getSupportedExtensions = mark(function () {
          const list = origExt.call(this) || [];
          return list.filter((x) => !/WEBGL_debug|EXT_debug|WEBGL_lose_context/i.test(x) || x === 'WEBGL_lose_context');
        }, origExt);
      }
      const origRP = proto.readPixels;
      if (origRP && cfg.canvasNoise) {
        proto.readPixels = mark(function (...a) {
          const r = origRP.apply(this, a);
          try {
            const px = a[6];
            if (px && px.length) {
              for (let i = 0; i < px.length; i += 4) {
                if (hash(i, 4242) % 97 === 0) px[i] = Math.max(0, Math.min(255, px[i] + (hash(i, 7) % 3) - 1));
              }
            }
          } catch (e) {}
          return r;
        }, origRP);
      }
    };
    patchGL(window.WebGLRenderingContext && WebGLRenderingContext.prototype);
    patchGL(window.WebGL2RenderingContext && WebGL2RenderingContext.prototype);
  }
  // Canvas + audio noise halus, stabil, tidak mengubah sumber asli.
  // Brave: dilewati, andalkan farbling bawaan Brave.
  if (cfg.canvasNoise) {
    const noiseInto = (img, ox, oy) => {
      const d = img.data, w = img.width;
      for (let y = 0; y < img.height; y++) {
        for (let x = 0; x < w; x++) {
          const h = hash(ox + x, oy + y);
          if (h % 13 !== 0) continue;
          const i = (y * w + x) * 4;
          const delta = (h % 3) - 1 || 1;
          d[i] = Math.max(0, Math.min(255, d[i] + delta));
          d[i + 1] = Math.max(0, Math.min(255, d[i + 1] - delta));
        }
      }
      return img;
    };
    const noisyCopy = (src) => {
      const c = document.createElement('canvas');
      c.width = src.width; c.height = src.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(src, 0, 0);
      if (c.width && c.height) {
        const img = ctx.getImageData(0, 0, c.width, c.height);
        ctx.putImageData(noiseInto(img, 0, 0), 0, 0);
      }
      return c;
    };
    const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.toDataURL = mark(function (...a) {
      try { if (this.width && this.height) return origToDataURL.apply(noisyCopy(this), a); } catch (e) {}
      return origToDataURL.apply(this, a);
    }, origToDataURL);
    const origToBlob = HTMLCanvasElement.prototype.toBlob;
    if (origToBlob) {
      HTMLCanvasElement.prototype.toBlob = mark(function (...a) {
        try { if (this.width && this.height) return origToBlob.apply(noisyCopy(this), a); } catch (e) {}
        return origToBlob.apply(this, a);
      }, origToBlob);
    }
    const origGID = CanvasRenderingContext2D.prototype.getImageData;
    CanvasRenderingContext2D.prototype.getImageData = mark(function (...a) {
      const img = origGID.apply(this, a);
      try { return noiseInto(img, a[0] | 0, a[1] | 0); } catch (e) { return img; }
    }, origGID);
    if (window.OffscreenCanvas && OffscreenCanvas.prototype.convertToBlob) {
      const origCTB = OffscreenCanvas.prototype.convertToBlob;
      OffscreenCanvas.prototype.convertToBlob = mark(function (...a) {
        try {
          const c = document.createElement('canvas');
          c.width = this.width; c.height = this.height;
          const ctx = c.getContext('2d');
          ctx.drawImage(this, 0, 0);
          return origToBlob.call(noisyCopy(c), a[0] && a[0].type, a[0] && a[0].quality)
            .then((blob) => blob);
        } catch (e) { return origCTB.apply(this, a); }
      }, origCTB);
    }
    // Audio
    try {
      const audioDelta = (i) => ((hash(i, 31337) % 2001) - 1000) * 1e-9;
      if (window.AnalyserNode) {
        const origFloat = AnalyserNode.prototype.getFloatFrequencyData;
        AnalyserNode.prototype.getFloatFrequencyData = mark(function (arr) {
          origFloat.call(this, arr);
          for (let i = 0; i < arr.length; i++) arr[i] += audioDelta(i) * 1000;
        }, origFloat);
        const origByte = AnalyserNode.prototype.getByteFrequencyData;
        AnalyserNode.prototype.getByteFrequencyData = mark(function (arr) {
          origByte.call(this, arr);
          for (let i = 0; i < arr.length; i++) if (hash(i, 999) % 29 === 0) arr[i] = Math.max(0, Math.min(255, arr[i] + ((hash(i, 5) % 3) - 1)));
        }, origByte);
      }
      if (window.AudioBuffer) {
        const origGCD = AudioBuffer.prototype.getChannelData;
        AudioBuffer.prototype.getChannelData = mark(function (ch) {
          const data = origGCD.call(this, ch);
          const copy = new Float32Array(data);
          for (let i = 0; i < copy.length; i++) copy[i] += audioDelta(i + ch * 1000003);
          return copy;
        }, origGCD);
      }
      if (window.OfflineAudioContext) {
        const origStart = OfflineAudioContext.prototype.startRendering;
        OfflineAudioContext.prototype.startRendering = mark(function () {
          return origStart.call(this).then((buf) => {
            try {
              for (let ch = 0; ch < buf.numberOfChannels; ch++) {
                const d = buf.getChannelData(ch);
                for (let i = 0; i < d.length; i++) d[i] += audioDelta(i + ch * 1000003);
              }
            } catch (e) {}
            return buf;
          });
        }, origStart);
      }
    } catch (e) {}
  }
}

function fingerprintScript(p) {
  const osKey = p.os || osFromPlatform(p.platform) || HOST_OS;
  const isMob = osKey === 'android' || osKey === 'ios';
  // Font profil disaring ke set OS profil itu sendiri: profil Windows hanya
  // mengaku font Windows wajar (base selalu ada, extra hanya yang memang
  // tercatat di profil), font macOS/Linux dari data lama/restore/OS lain
  // tidak ikut terbawa. Seed/identitas lain tidak diubah.
  const fontSet = FONT_SETS[osKey] || FONT_SETS.windows;
  const allowedFonts = new Set([...fontSet.base, ...fontSet.extra].map((f) => f.toLowerCase()));
  const profileFonts = (Array.isArray(p.fonts) ? p.fonts : []).filter((f) => allowedFonts.has(String(f).toLowerCase()));
  const fonts = [...new Set([...fontSet.base, ...profileFonts])];
  const cfg = {
    seed32: expandSeed(p),
    os: osKey,
    platform: p.platform || '',
    cores: Number(p.hardwareConcurrency) || 0,
    mem: normDeviceMemory(p.deviceMemory, osKey),
    mobile: isMob,
    locale: p.locale || '',
    languages: p.locale ? languagesFor(p.locale) : [],
    clientRectNoise: p._actualBrowser !== 'brave',
    fonts,
    knownFonts: ALL_KNOWN_FONTS,
    webglVendor: p.webglVendor || '',
    webglRenderer: p.webglRenderer || '',
    gpuClass: gpuClassOf(p.webglRenderer),
    // Brave punya farbling sendiri; noise buatan dimatikan agar tidak dobel.
    canvasNoise: !!p.canvasNoise && p._actualBrowser !== 'brave',
    brave: p._actualBrowser === 'brave',
    width: Number(p.width) || 0,
    height: Number(p.height) || 0,
    followScreen: !!p.followScreen,
    availTrim: osKey === 'windows' ? 40 : osKey === 'mac' ? 25 : osKey === 'linux' ? 32 : 0,
    dpr: isMob ? (Number(p.deviceScaleFactor) || 0) : 1,
    winW: Number(p.winWidth) || 0,
    winH: Number(p.winHeight) || 0,
    videoInputs: p.videoInputs != null ? Number(p.videoInputs) || 0 : null,
    audioInputs: p.audioInputs != null ? Number(p.audioInputs) || 0 : null,
    audioOutputs: p.audioOutputs != null ? Number(p.audioOutputs) || 0 : null,
    geoGranted: !!p._geoGranted,
  };
  return '(' + fpMain.toString() + ')(' + JSON.stringify(cfg) + ');';
}

// ---------- Geo detection by (proxy) IP ----------
// Pola nama ISP/organisasi milik penyedia hosting / data center (untuk membedakan DC vs ISP rumahan).
const DC_RE = /hosting|datacenter|data center|\bcloud|server|\bvps\b|amazon|\baws\b|google|microsoft|azure|digitalocean|\bovh|hetzner|linode|akamai|vultr|contabo|choopa|leaseweb|m247|packet|oracle|alibaba|tencent|colo|dedicated|\bcdn\b|cloudflare|zenlayer|datacamp|quadranet|psychz|frantech|ionos|scaleway|rackspace|upcloud|kamatera|netcup|hostinger|namecheap|godaddy|ucloud|aliyun|ipxo|proxy|vpn/i;
const COUNTRY_LOCALE = {
  US: 'en-US', GB: 'en-GB', CA: 'en-CA', AU: 'en-AU', NZ: 'en-NZ', IE: 'en-IE', IN: 'en-IN', SG: 'en-SG', ZA: 'en-ZA', PH: 'en-PH',
  ID: 'id-ID', MY: 'ms-MY', TH: 'th-TH', VN: 'vi-VN', JP: 'ja-JP', KR: 'ko-KR', CN: 'zh-CN', TW: 'zh-TW', HK: 'zh-HK',
  DE: 'de-DE', AT: 'de-AT', CH: 'de-CH', FR: 'fr-FR', BE: 'nl-BE', NL: 'nl-NL', ES: 'es-ES', MX: 'es-MX', AR: 'es-AR', CO: 'es-CO', CL: 'es-CL', PE: 'es-PE',
  IT: 'it-IT', PT: 'pt-PT', BR: 'pt-BR', RU: 'ru-RU', UA: 'uk-UA', PL: 'pl-PL', CZ: 'cs-CZ', RO: 'ro-RO', HU: 'hu-HU', GR: 'el-GR',
  SE: 'sv-SE', NO: 'nb-NO', DK: 'da-DK', FI: 'fi-FI', TR: 'tr-TR', SA: 'ar-SA', AE: 'ar-AE', EG: 'ar-EG', IL: 'he-IL', PK: 'ur-PK', BD: 'bn-BD',
};

// Perkiraan lokasi ibu kota per negara: dipakai HANYA bila hasil cek proxy
// tahu negaranya tapi tidak memberi koordinat kota. Ditandai approx agar
// UI bisa menyebutnya perkiraan, bukan lokasi persis IP proxy.
const COUNTRY_CAPITAL_GEO = {
  US: ['Washington, D.C.', 38.9072, -77.0369, 'America/New_York'], GB: ['London', 51.5074, -0.1278, 'Europe/London'],
  CA: ['Ottawa', 45.4215, -75.6972, 'America/Toronto'], AU: ['Canberra', -35.2809, 149.13, 'Australia/Sydney'],
  NZ: ['Wellington', -41.2865, 174.7762, 'Pacific/Auckland'], IE: ['Dublin', 53.3498, -6.2603, 'Europe/Dublin'],
  IN: ['New Delhi', 28.6139, 77.209, 'Asia/Kolkata'], SG: ['Singapore', 1.3521, 103.8198, 'Asia/Singapore'],
  ZA: ['Pretoria', -25.7479, 28.2293, 'Africa/Johannesburg'], PH: ['Manila', 14.5995, 120.9842, 'Asia/Manila'],
  ID: ['Jakarta', -6.2088, 106.8456, 'Asia/Jakarta'], MY: ['Kuala Lumpur', 3.139, 101.6869, 'Asia/Kuala_Lumpur'],
  TH: ['Bangkok', 13.7563, 100.5018, 'Asia/Bangkok'], VN: ['Hanoi', 21.0278, 105.8342, 'Asia/Ho_Chi_Minh'],
  JP: ['Tokyo', 35.6762, 139.6503, 'Asia/Tokyo'], KR: ['Seoul', 37.5665, 126.978, 'Asia/Seoul'],
  CN: ['Beijing', 39.9042, 116.4074, 'Asia/Shanghai'], TW: ['Taipei', 25.033, 121.5654, 'Asia/Taipei'],
  HK: ['Hong Kong', 22.3193, 114.1694, 'Asia/Hong_Kong'], DE: ['Berlin', 52.52, 13.405, 'Europe/Berlin'],
  AT: ['Vienna', 48.2082, 16.3738, 'Europe/Vienna'], CH: ['Bern', 46.948, 7.4474, 'Europe/Zurich'],
  FR: ['Paris', 48.8566, 2.3522, 'Europe/Paris'], BE: ['Brussels', 50.8503, 4.3517, 'Europe/Brussels'],
  NL: ['Amsterdam', 52.3676, 4.9041, 'Europe/Amsterdam'], ES: ['Madrid', 40.4168, -3.7038, 'Europe/Madrid'],
  MX: ['Mexico City', 19.4326, -99.1332, 'America/Mexico_City'], AR: ['Buenos Aires', -34.6037, -58.3816, 'America/Argentina/Buenos_Aires'],
  CO: ['Bogota', 4.711, -74.0721, 'America/Bogota'], CL: ['Santiago', -33.4489, -70.6693, 'America/Santiago'],
  PE: ['Lima', -12.0464, -77.0428, 'America/Lima'], IT: ['Rome', 41.9028, 12.4964, 'Europe/Rome'],
  PT: ['Lisbon', 38.7223, -9.1393, 'Europe/Lisbon'], BR: ['Brasilia', -15.8267, -47.9218, 'America/Sao_Paulo'],
  RU: ['Moscow', 55.7558, 37.6173, 'Europe/Moscow'], UA: ['Kyiv', 50.4501, 30.5234, 'Europe/Kyiv'],
  PL: ['Warsaw', 52.2297, 21.0122, 'Europe/Warsaw'], CZ: ['Prague', 50.0755, 14.4378, 'Europe/Prague'],
  RO: ['Bucharest', 44.4268, 26.1025, 'Europe/Bucharest'], HU: ['Budapest', 47.4979, 19.0402, 'Europe/Budapest'],
  GR: ['Athens', 37.9838, 23.7275, 'Europe/Athens'], SE: ['Stockholm', 59.3293, 18.0686, 'Europe/Stockholm'],
  NO: ['Oslo', 59.9139, 10.7522, 'Europe/Oslo'], DK: ['Copenhagen', 55.6761, 12.5683, 'Europe/Copenhagen'],
  FI: ['Helsinki', 60.1699, 24.9384, 'Europe/Helsinki'], TR: ['Ankara', 39.9334, 32.8597, 'Europe/Istanbul'],
  SA: ['Riyadh', 24.7136, 46.6753, 'Asia/Riyadh'], AE: ['Abu Dhabi', 24.4539, 54.3773, 'Asia/Dubai'],
  EG: ['Cairo', 30.0444, 31.2357, 'Africa/Cairo'], IL: ['Jerusalem', 31.7683, 35.2137, 'Asia/Jerusalem'],
  PK: ['Islamabad', 33.7294, 73.0931, 'Asia/Karachi'], BD: ['Dhaka', 23.8103, 90.4125, 'Asia/Dhaka'],
};
const validLatLon = (lat, lon) => lat !== null && lat !== '' && lat !== undefined
  && lon !== null && lon !== '' && lon !== undefined
  && Number.isFinite(Number(lat)) && Number.isFinite(Number(lon))
  && Math.abs(Number(lat)) <= 90 && Math.abs(Number(lon)) <= 180 && !(Number(lat) === 0 && Number(lon) === 0);
const validTimezone = (tz) => {
  const s = String(tz || '').trim();
  if (!s || s.length > 64) return '';
  try { Intl.DateTimeFormat('en-US', { timeZone: s }); return s; } catch (e) { return ''; }
};
// Lokasi GPS dari data geo proxy (hasil cek / pool / Edit Profil):
// koordinat kota bila ada; hanya negara -> ibu kota (approx).
// Negara tidak diketahui -> null (GPS lama tidak diubah).
function proxyGeoOf(src) {
  if (!src || typeof src !== 'object') return null;
  const country = normCountry(src.country);
  if (!/^[A-Z]{2}$/.test(country) || country === 'EN') return null;
  const cap = COUNTRY_CAPITAL_GEO[country];
  const hasCoords = validLatLon(src.lat, src.lon);
  return {
    country,
    city: String(src.city || (cap && cap[0]) || '').trim().slice(0, 80),
    lat: hasCoords ? Number(src.lat) : (cap ? cap[1] : null),
    lon: hasCoords ? Number(src.lon) : (cap ? cap[2] : null),
    timezone: validTimezone(src.timezone) || (cap ? cap[3] : ''),
    approx: !hasCoords,
    source: 'proxy',
    at: new Date().toISOString(),
  };
}
// Terapkan lokasi proxy ke profil: label negara + GPS + timezone
// mengikuti IP proxy. Bahasa & nama profil tidak diubah.
function applyProxyGeo(profile, src) {
  const geo = proxyGeoOf(src);
  if (!geo) return null;
  profile.country = geo.country;
  profile.proxyGeo = geo;
  if (geo.timezone) profile.timezone = geo.timezone;
  // Locale/bahasa browser ikut negara proxy (GB->en-GB, DE->de-DE)
  // supaya IP, GPS, timezone, dan bahasa selaras. Tidak ada penanda
  // bahasa manual di UI (autoGeo selalu ON), jadi aman disesuaikan;
  // saat Start pun locale memang selalu diturunkan dari IP.
  if (COUNTRY_LOCALE[geo.country]) profile.locale = COUNTRY_LOCALE[geo.country];
  geo.locale = profile.locale || '';
  return geo;
}

// ---------- Proxy (HTTP / SOCKS5) ----------
// Parser pintar bersama: user boleh copas proxy dalam berbagai urutan format,
// aplikasi mengenali mana host:port dan mana username/password.
// Format yang diterima (contoh dummy):
//   1.2.3.4:8080:user:pass        host:port:user:pass
//   1.2.3.4:8080:pass:user        urutan user/pass ambigu -> dicoba tertukar saat cek
//   user:pass:1.2.3.4:8080        user:pass:host:port
//   socks5://user:pass@host:port  scheme://user:pass@host:port
//   user:pass@host:port           host:port (tanpa login)
// Pemisah boleh titik dua, koma, titik koma, tab, spasi, atau pipa; host boleh
// IPv4 atau hostname. Protokol dipilih eksplisit (http/socks5/auto) atau
// mengikuti scheme pada teks copas.
const PROXY_PROTOCOLS = ['http', 'socks5', 'auto'];
const normProxyProtocol = (v, fallback) => (PROXY_PROTOCOLS.includes(String(v || '').toLowerCase()) ? String(v).toLowerCase() : (fallback || ''));
const PROXY_FORMAT_HINT = 'Format proxy tidak dikenali. Contoh yang diterima: 1.2.3.4:8080:user:pass · user:pass:1.2.3.4:8080 · socks5://user:pass@host:port · host:port';
const isIPv4 = (t) => /^(\d{1,3}\.){3}\d{1,3}$/.test(t) && t.split('.').every((n) => Number(n) <= 255);
const isHostname = (t) => t === 'localhost' || (/^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(t) && /[a-z]/i.test(t));
const isPort = (t) => /^\d{1,5}$/.test(t) && Number(t) >= 1 && Number(t) <= 65535;
const hostScore = (t) => (isIPv4(t) ? 3 : isHostname(t) ? 2 : 0);

function parseProxyInput(raw, protocolHint) {
  let text = String(raw || '').trim();
  if (!text) return null;
  let scheme = '';
  const sm = text.match(/^(https?|socks5h?|socks):\/\/(.+)$/i);
  if (sm) {
    const sc = sm[1].toLowerCase();
    scheme = sc.startsWith('socks') ? 'socks5' : sc; // http/https dipertahankan apa adanya
    text = sm[2].trim();
  }
  let host = '', port = '', user = '', pass = '', ambiguous = false;
  if (text.includes('@')) {
    const i = text.lastIndexOf('@');
    const cred = text.slice(0, i), hp = text.slice(i + 1).replace(/\/+$/, '');
    const j = cred.indexOf(':');
    try {
      user = decodeURIComponent(j < 0 ? cred : cred.slice(0, j));
      pass = j < 0 ? '' : decodeURIComponent(cred.slice(j + 1));
    } catch (e) { user = j < 0 ? cred : cred.slice(0, j); pass = j < 0 ? '' : cred.slice(j + 1); }
    const parts = hp.split(':');
    if (parts.length !== 2) throw new Error(PROXY_FORMAT_HINT);
    [host, port] = parts;
  } else {
    const tokens = text.split(/[:;,\t |]+/).map((t) => t.trim()).filter(Boolean);
    // Cari pasangan host:port dengan skor tertinggi (IPv4 > hostname).
    let best = null;
    for (let i = 0; i + 1 < tokens.length; i++) {
      const sc = hostScore(tokens[i]);
      if (sc && isPort(tokens[i + 1]) && (!best || sc > best.sc)) best = { i, sc };
    }
    if (!best) throw new Error(PROXY_FORMAT_HINT);
    host = tokens[best.i]; port = tokens[best.i + 1];
    const before = tokens.slice(0, best.i), after = tokens.slice(best.i + 2);
    if (before.length && after.length) throw new Error(PROXY_FORMAT_HINT);
    if (after.length) {
      // host:port:A:B — A/B bisa user:pass atau pass:user (ambigu).
      user = after[0]; pass = after.slice(1).join(':');
      ambiguous = after.length >= 2;
    } else if (before.length) {
      // user:pass:host:port — urutan user lalu pass.
      user = before[0]; pass = before.slice(1).join(':');
    }
  }
  if (!hostScore(host) || !isPort(port)) throw new Error(PROXY_FORMAT_HINT);
  const hint = normProxyProtocol(protocolHint, '');
  const protocol = scheme === 'socks5' ? 'socks5' : scheme ? 'http' : (hint || 'http');
  const serverScheme = scheme || (protocol === 'socks5' ? 'socks5' : 'http');
  return {
    proxyServer: `${serverScheme}://${host}:${port}`,
    proxyUsername: user || '', proxyPassword: pass || '',
    proxyProtocol: protocol, host, port: Number(port), ambiguous,
  };
}

// Normalisasi field proxy profil (data lama & input baru) ke bentuk kanonis:
// proxyServer = scheme://host:port, username/password terpisah, proxyProtocol
// http|socks5|auto (data lama tanpa field = mengikuti scheme, bawaan http).
function normalizeProxyFields(p) {
  if (!p || !p.proxyServer) return { proxyServer: '', proxyUsername: '', proxyPassword: '', proxyProtocol: normProxyProtocol(p && p.proxyProtocol, 'http') };
  const parsed = parseProxyInput(p.proxyServer, p.proxyProtocol);
  return {
    proxyServer: parsed.proxyServer,
    proxyUsername: p.proxyUsername || parsed.proxyUsername,
    proxyPassword: p.proxyPassword || parsed.proxyPassword,
    proxyProtocol: normProxyProtocol(p.proxyProtocol, parsed.proxyProtocol),
    ambiguous: parsed.ambiguous && !p.proxyUsername,
    host: parsed.host, port: parsed.port,
  };
}

// Mengembalikan konfigurasi proxy yang siap dipakai Playwright.
// Chromium TIDAK mendukung SOCKS5 dengan username/password, jadi untuk kasus itu
// kita buat penerus HTTP lokal (proxy-chain) yang meneruskan ke SOCKS5 tersebut.
async function resolveProxy(p, override) {
  const n = normalizeProxyFields({ ...p, ...(override || {}) });
  if (!n.proxyServer) return { proxy: undefined, cleanup: async () => {}, norm: n };
  const u = new URL(n.proxyServer);
  const scheme = u.protocol.replace(':', '').toLowerCase();
  const protocol = n.proxyProtocol === 'auto' ? (scheme === 'socks5' ? 'socks5' : 'http') : n.proxyProtocol;
  const isSocks = protocol === 'socks5';
  const serverScheme = isSocks ? 'socks5' : (scheme === 'https' ? 'https' : 'http');
  if (isSocks && n.proxyUsername) {
    const upstream = `socks5://${encodeURIComponent(n.proxyUsername)}:${encodeURIComponent(n.proxyPassword)}@${u.hostname}:${u.port}`;
    const local = await ProxyChain.anonymizeProxy(upstream);
    return { proxy: { server: local }, cleanup: () => ProxyChain.closeAnonymizedProxy(local, true).catch(() => {}), norm: n, protocol };
  }
  const proxy = { server: `${serverScheme}://${u.hostname}:${u.port}` };
  if (n.proxyUsername) { proxy.username = n.proxyUsername; proxy.password = n.proxyPassword; }
  return { proxy, cleanup: async () => {}, norm: n, protocol };
}

async function detectGeo(proxy, hasProxy, deep, timeoutMs) {
  const api = await request.newContext({ proxy, timeout: timeoutMs || 20000 });
  // GET + parse JSON dengan pesan error yang bisa dipahami
  const getJson = async (url) => {
    const r = await api.get(url);
    if (r.status() === 407) throw new Error('Proxy menolak login: username/password salah (407)');
    const text = await r.text();
    try { return JSON.parse(text); } catch (e) {
      throw new Error(hasProxy
        ? `Proxy memberi respons tidak valid (HTTP ${r.status()}); kemungkinan username/password salah atau proxy mati`
        : `Respons tidak valid (HTTP ${r.status()})`);
    }
  };
  try {
    const sources = [
      async () => {
        const j = await getJson('https://ipapi.co/json/');
        if (!j || j.error || !j.ip) throw new Error((j && j.reason) || 'ipapi.co gagal');
        const isp = j.org || '';
        const ipType = DC_RE.test(`${j.org} ${j.asn}`) ? 'DC' : 'ISP';
        return { ip: j.ip, country: j.country_code, city: j.city, lat: j.latitude, lon: j.longitude, timezone: j.timezone, isp, ipType };
      },
      async () => {
        const j = await getJson('https://ipwho.is/');
        if (!j.success) throw new Error(j.message || 'ipwho.is gagal');
        const c = j.connection || {};
        const isp = c.isp || c.org || '';
        const ipType = DC_RE.test(`${c.isp} ${c.org} ${c.domain}`) ? 'DC' : 'ISP';
        return { ip: j.ip, country: j.country_code, city: j.city, lat: j.latitude, lon: j.longitude, timezone: j.timezone && j.timezone.id, isp, ipType };
      },
    ];
    const errs = [];
    for (const s of sources) {
      try {
        const res = await s();
        // Cek silang data center (hanya cek manual, agar kuota gratis tidak habis oleh kill switch)
        if (deep && res.ipType !== 'DC') {
          try {
            const x = await getJson('https://api.ipapi.is/');
            if (x.ip === res.ip && x.is_datacenter) res.ipType = 'DC';
          } catch (e) {}
        }
        return res;
      } catch (e) { errs.push(String(e.message).split('\n')[0]); }
    }
    // Pesan paling spesifik (mis. 407) didahulukan
    const best = errs.find((m) => /407|username|ECONNREFUSED|timeout|Timeout/i.test(m)) || errs[0];
    throw new Error('Gagal mendeteksi lokasi IP' + (hasProxy ? ' (cek proxy)' : '') + ': ' + best);
  } finally {
    await api.dispose();
  }
}

// Cek proxy: kembalikan IP keluar, lokasi, dan latensi (ms).
// Mode smart (cek manual dari UI): bila urutan user/pass ambigu
// (host:port:A:B) dan percobaan pertama gagal, coba urutan tertukar;
// bila protokol auto, coba HTTP lalu SOCKS5. Urutan/protokol yang berhasil
// dikembalikan agar UI menyimpannya. Password tidak pernah dikembalikan.
async function checkProxy(p, deep, smart, allowDirect, timeoutMs) {
  const n = normalizeProxyFields(p);
  if (!n.proxyServer) {
    // IP asli TIDAK PERNAH asal masuk: scan direct hanya bila pemanggil
    // menyatakan mode Direct eksplisit pilihan user (allowDirect).
    if (!allowDirect) throw new Error('Cek IP diblokir: profil belum memilih mode koneksi / proxy kosong. Pilih Proxy (aman) atau Direct (IP asli terbaca) di Edit Profil; scan direct tidak dijalankan diam-diam.');
    const t0 = Date.now();
    const geo = await detectGeo(undefined, false, deep, timeoutMs);
    return { ok: true, ms: Date.now() - t0, direct: true, ...geo };
  }
  const protocols = smart && n.proxyProtocol === 'auto' ? ['http', 'socks5'] : [n.proxyProtocol === 'auto' ? 'http' : n.proxyProtocol];
  const orders = smart && n.proxyUsername && n.proxyPassword
    ? [{ user: n.proxyUsername, pass: n.proxyPassword, swapped: false }, { user: n.proxyPassword, pass: n.proxyUsername, swapped: true }]
    : [{ user: n.proxyUsername, pass: n.proxyPassword, swapped: false }];
  let lastErr = null;
  for (const protocol of protocols) {
    for (const ord of orders) {
      const t0 = Date.now();
      let cleanup = async () => {};
      try {
        const r = await resolveProxy(n, { proxyProtocol: protocol, proxyUsername: ord.user, proxyPassword: ord.pass });
        cleanup = r.cleanup;
        const geo = await detectGeo(r.proxy, true, deep, timeoutMs);
        return { ok: true, ms: Date.now() - t0, ...geo, protocol, swapped: ord.swapped, username: ord.user, host: n.host, port: n.port };
      } catch (e) { lastErr = e; } finally { await cleanup(); }
    }
  }
  throw lastErr || new Error('Cek proxy gagal');
}

// Cek manual dari UI: uji HTTP dan SOCKS5 sekaligus (paralel) agar ms
// keduanya tampil untuk dibandingkan. Protokol terpilih menentukan hasil:
// - Otomatis: yang berhasil & tercepat dipakai (ditandai di UI).
// - HTTP/SOCKS5 dipilih manual: protokol itu yang menentukan berhasil/gagal
//   (semantik lama dipertahankan); protokol lain hanya info pembanding.
// Urutan user/pass tertukar tetap dicoba per protokol bila percobaan pertama
// gagal. Password tidak pernah dikembalikan.
async function checkProxyBoth(p) {
  const n = normalizeProxyFields(p);
  if (!n.proxyServer) return checkProxy(p, true);
  const orders = n.proxyUsername && n.proxyPassword
    ? [{ user: n.proxyUsername, pass: n.proxyPassword, swapped: false }, { user: n.proxyPassword, pass: n.proxyUsername, swapped: true }]
    : [{ user: n.proxyUsername, pass: n.proxyPassword, swapped: false }];
  async function tryProtocol(protocol) {
    let lastErr = null;
    for (const ord of orders) {
      const t0 = Date.now();
      let cleanup = async () => {};
      try {
        const r = await resolveProxy(n, { proxyProtocol: protocol, proxyUsername: ord.user, proxyPassword: ord.pass });
        cleanup = r.cleanup;
        const geo = await Promise.race([
          detectGeo(r.proxy, true, true),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout cek proxy')), 20000)),
        ]);
        return { ok: true, ms: Date.now() - t0, protocol, swapped: ord.swapped, username: ord.user, ...geo };
      } catch (e) { lastErr = e; } finally { await cleanup(); }
    }
    return { ok: false, protocol, error: String((lastErr && lastErr.message) || 'gagal').split('\n')[0] };
  }
  const [http, socks5] = await Promise.all([tryProtocol('http'), tryProtocol('socks5')]);
  const protocols = {
    http: http.ok ? { ok: true, ms: http.ms } : { ok: false, error: http.error },
    socks5: socks5.ok ? { ok: true, ms: socks5.ms } : { ok: false, error: socks5.error },
  };
  const selected = n.proxyProtocol === 'auto' ? null : n.proxyProtocol;
  const byProto = { http, socks5 };
  let chosen = null;
  if (selected) chosen = byProto[selected].ok ? byProto[selected] : null;
  else chosen = [http, socks5].filter((x) => x.ok).sort((a, b) => a.ms - b.ms)[0] || null;
  const anyOk = [http, socks5].find((x) => x.ok) || null;
  const base = { protocols, selected: selected || 'auto', host: n.host, port: n.port };
  if (!chosen) {
    const errSrc = selected ? byProto[selected] : http;
    return {
      ...base, ok: false,
      ...(anyOk ? { ip: anyOk.ip, country: anyOk.country, city: anyOk.city, ipType: anyOk.ipType } : {}),
      error: (selected && anyOk
        ? `${selected.toUpperCase()} gagal, tapi ${anyOk.protocol.toUpperCase()} berhasil (${anyOk.ms} ms) — ganti pilihan protokol ke ${anyOk.protocol.toUpperCase()} atau Otomatis`
        : errSrc.error),
    };
  }
  return {
    ...base, ok: true, ms: chosen.ms, protocol: chosen.protocol,
    swapped: chosen.swapped, username: chosen.username,
    ip: chosen.ip, country: chosen.country, city: chosen.city, lat: chosen.lat,
    lon: chosen.lon, timezone: chosen.timezone, isp: chosen.isp, ipType: chosen.ipType,
  };
}

// ---------- Cookies per profil (cadangan di luar folder Chromium) ----------
// Folder profil Chromium sudah menyimpan cookie "persisten", tapi cookie sesi (tanpa tanggal kedaluwarsa)
// hilang saat browser ditutup. Kita simpan semuanya ke data/cookies/<id>.json dan pulihkan saat Start.
const COOKIES_DIR = path.join(DATA_DIR, 'cookies');
fs.mkdirSync(COOKIES_DIR, { recursive: true });
const cookieFile = (id) => path.join(COOKIES_DIR, `${id}.json`);
const readCookies = (id) => {
  try {
    const list = JSON.parse(fs.readFileSync(cookieFile(id), 'utf8'));
    return (Array.isArray(list) ? list : []).map((c) => (c && typeof c.value === 'string' ? { ...c, value: decryptValue(c.value) } : c));
  } catch (e) {
    if (fs.existsSync(cookieFile(id))) quarantineCorrupt(cookieFile(id), e);
    return [];
  }
};
const writeCookies = (id, list) => writeFileAtomic(cookieFile(id), JSON.stringify(
  (Array.isArray(list) ? list : []).map((c) => (c && typeof c.value === 'string' ? { ...c, value: encryptValue(c.value) } : c)), null, 2));
const cookieKey = (c) => {
  let host = (c.domain || '').replace(/^\./, '').toLowerCase();
  let p = c.path || '/';
  if (!host && c.url) {
    try { const u = new URL(c.url); host = u.hostname.toLowerCase(); p = u.pathname || '/'; } catch (e) { host = String(c.url); }
  }
  return `${c.name}|${host}|${p}`;
};

function parseNetscape(text) {
  return text.split(/\r?\n/).map((l) => l.trim())
    .filter((l) => l && (!l.startsWith('#') || l.startsWith('#HttpOnly_')))
    .map((l) => {
      let httpOnly = false;
      if (l.startsWith('#HttpOnly_')) { httpOnly = true; l = l.slice(10); }
      const f = l.split('\t');
      if (f.length < 7) return null;
      return { domain: f[0], path: f[2], secure: f[3].toUpperCase() === 'TRUE', expires: Number(f[4]), name: f[5], value: f.slice(6).join('\t'), httpOnly };
    }).filter(Boolean);
}

// Terima: array JSON (Playwright / ekstensi EditThisCookie / Cookie-Editor), storageState {cookies:[]}, atau cookies.txt (Netscape).
function normalizeCookies(input) {
  let arr = input;
  if (typeof arr === 'string') { try { arr = JSON.parse(arr); } catch (e) { arr = parseNetscape(arr); } }
  if (arr && !Array.isArray(arr) && Array.isArray(arr.cookies)) arr = arr.cookies;
  if (!Array.isArray(arr)) throw new Error('Format cookie tidak dikenali (pakai JSON atau cookies.txt Netscape)');
  const out = [];
  for (const c of arr) {
    if (!c || !c.name || c.value === undefined || c.value === null || !(c.domain || c.url)) continue;
    const name = String(c.name);
    const isHostPrefix = name.startsWith('__Host-');
    const isSecurePrefix = name.startsWith('__Secure-');
    const secure = !!(c.secure || isHostPrefix || isSecurePrefix);
    const o = { name, value: String(c.value), httpOnly: !!c.httpOnly, secure };
    let exp = c.expires ?? c.expirationDate ?? c.expiry;
    exp = Number(exp);
    if (Number.isFinite(exp) && exp > 0) {
      if (exp > 1e14) exp = Math.floor(exp / 1e6); // mikrodetik -> detik
      else if (exp > 1e12) exp = Math.floor(exp / 1000); // milidetik -> detik
      if (exp > 253402300799) exp = Math.floor(Date.now() / 1000) + 86400 * 365;
      o.expires = Math.floor(exp);
    } else {
      o.expires = -1;
    }
    const ss = String(c.sameSite || '').toLowerCase();
    if (ss === 'strict') o.sameSite = 'Strict';
    else if (ss === 'lax') o.sameSite = 'Lax';
    else if (ss === 'none' || ss === 'no_restriction') { o.sameSite = 'None'; o.secure = true; }

    const rawPath = isHostPrefix ? '/' : (c.path || '/');
    const hostOnly = isHostPrefix || c.hostOnly === true;
    const cleanDomain = c.domain ? String(c.domain).trim().replace(/^https?:\/\//i, '').split('/')[0] : '';
    if (c.url && !cleanDomain) {
      o.url = String(c.url).trim();
    } else if (hostOnly) {
      // Cookie __Host-* dan hostOnly wajib memakai `url` (tanpa `domain`/`path`) agar tidak ditolak Chromium.
      const host = cleanDomain.replace(/^\.+/, '');
      if (!host) continue;
      o.url = `${o.secure ? 'https' : 'http'}://${host}${rawPath.startsWith('/') ? rawPath : '/' + rawPath}`;
    } else {
      if (!cleanDomain) continue;
      o.domain = cleanDomain;
      o.path = rawPath;
    }
    out.push(o);
  }
  if (!out.length) throw new Error('Tidak ada cookie valid di file itu');
  return out;
}

function prepareCookieForAdd(c) {
  const o = { ...c };
  if (o.expires > 1e14) o.expires = Math.floor(o.expires / 1e6);
  else if (o.expires > 1e12) o.expires = Math.floor(o.expires / 1000);
  if (o.expires > 253402300799) o.expires = Math.floor(Date.now() / 1000) + 86400 * 365;
  if (typeof o.name === 'string' && (o.name.startsWith('__Host-') || o.name.startsWith('__Secure-'))) {
    o.secure = true;
  }
  if (typeof o.name === 'string' && o.name.startsWith('__Host-') && o.domain) {
    const host = String(o.domain).replace(/^\.+/, '');
    delete o.domain;
    delete o.path;
    o.url = `https://${host}/`;
  }
  return o;
}

async function addCookiesSafe(ctx, cookies) {
  // Normalisasi yang sama dengan import cookie: format backup/restore
  // dari ekstensi (expirationDate, sameSite no_restriction, hostOnly,
  // __Host-) tidak boleh gagal inject hanya karena beda format.
  let prepared;
  try { prepared = normalizeCookies(cookies); }
  catch (e) { prepared = (cookies || []).map(prepareCookieForAdd); }
  if (!prepared.length) return { added: 0, failed: 0, firstError: null, failedCookies: [] };
  try {
    await ctx.addCookies(prepared);
    return { added: prepared.length, failed: 0, firstError: null, failedCookies: [] };
  } catch (e) {
    let added = 0, failed = 0, firstError = null;
    const failedCookies = [];
    for (const c of prepared) {
      try { await ctx.addCookies([c]); added++; }
      catch (err) { failed++; failedCookies.push(c); if (!firstError) firstError = `${c.name}: ${String(err.message || err).split('\n')[0]}`; }
    }
    return { added, failed, firstError, failedCookies };
  }
}

async function saveCookiesNow(id) {
  const ctx = running.get(id);
  if (!ctx || ctx.saveCookies === false) return;
  try {
    const current = await ctx.cookies();
    // Cookie restore yang kedaluwarsa / gagal inject tidak ada di
    // context; simpan berkala tidak boleh menghapusnya dari file
    // (itu satu-satunya salinan sesi restore user). Cookie segar
    // dari context selalu menang untuk kunci yang sama.
    const keys = new Set(current.map(cookieKey));
    const preserved = (ctx.preserveCookies || []).filter((c) => !keys.has(cookieKey(c)));
    writeCookies(id, [...current, ...preserved]);
  } catch (e) { /* konteks sedang menutup */ }
}

// ---------- WebRTC ----------
// 'proxy' (default): paksa semua trafik WebRTC lewat proxy -> IP asli & IP lokal tidak bocor.
// 'block'          : matikan API WebRTC sepenuhnya (RTCPeerConnection tidak ada).
// 'real'           : biarkan apa adanya (IP asli bisa bocor lewat STUN).
const WEBRTC_FLAGS = ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--webrtc-ip-handling-policy=disable_non_proxied_udp'];
const webrtcBlockScript = () => `(() => {
  for (const n of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel']) {
    try { Object.defineProperty(window, n, { value: undefined, configurable: true, writable: true }); } catch (e) {}
  }
  // Worker dibuat dari blob berisi prelude pemblokir + kode aslinya (worker
  // klasik saja; module worker dibiarkan agar tidak rusak, flag policy
  // disable_non_proxied_udp tetap menahan kebocoran UDP-nya).
  try {
    const OrigWorker = window.Worker;
    const prelude = "for (const n of ['RTCPeerConnection','webkitRTCPeerConnection']) { try { Object.defineProperty(self, n, { value: undefined, configurable: true, writable: true }); } catch (e) {} }\n";
    window.Worker = function (url, opts) {
      try {
        if (!opts || opts.type !== 'module') {
          const abs = new URL(url, location.href).href;
          const code = prelude + 'importScripts(' + JSON.stringify(abs) + ');';
          return new OrigWorker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })), opts);
        }
      } catch (e) {}
      return new OrigWorker(url, opts);
    };
    window.Worker.prototype = OrigWorker.prototype;
  } catch (e) {}
})();`;

const normWinSize = (w, h) => {
  const W = Math.round(Number(w)), H = Math.round(Number(h));
  return W >= 200 && W <= 7680 && H >= 100 && H <= 4320 ? [W, H] : ['', ''];
};
const applyWinSize = (o) => {
  const [W, H] = normWinSize(o.winWidth, o.winHeight);
  o.winWidth = W; o.winHeight = H;
  if (W) o.followScreen = false; // jendela custom menang atas ikut layar
  return o;
};
// Zoom asli browser: langkah preset Chrome. Input persen bebas
// dibulatkan ke langkah terdekat; angka tersimpan = angka yang
// benar-benar teraplikasi (indikator titik tiga ikut berubah).
const ZOOM_STEPS = [25, 33, 50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200];
const snapZoom = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 100;
  const clamped = Math.min(200, Math.max(25, n));
  return ZOOM_STEPS.reduce((best, z) => (Math.abs(z - clamped) < Math.abs(best - clamped)
    || (Math.abs(z - clamped) === Math.abs(best - clamped) && z > best) ? z : best), 100);
};
const normZoom = (v) => {
  if (v === '' || v == null) return '';
  const z = snapZoom(v);
  return z === 100 ? '' : z;
};
// Zoom diterapkan sebagai zoom ASLI Chromium (Ctrl+0 lalu langkah
// Ctrl +/- lewat raw key event CDP; keyboard Playwright biasa tidak
// memicu akselerator browser, device-metrics emulation lama tidak
// mengubah indikator zoom Chrome). Zoom asli persisten per host di
// profil browser, jadi cukup sekali per host per sesi browser.
// Verifikasi dari rasio innerWidth (devicePixelRatio desktop
// di-spoof fingerprint, tidak bisa jadi patokan).
const zoomSessions = new WeakMap(); // page -> sesi CDP lama (emulasi v72, dibersihkan)
const zoomInFlight = new WeakMap(); // page -> Promise penerapan berjalan
async function applyZoomToPage(pg, z, opts = {}) {
  const target = snapZoom(z || 100);
  try {
    if (!pg || pg.isClosed()) return { ok: false, zoom: target, reason: 'page-closed' };
    let host = '';
    try { host = new URL(pg.url()).host; } catch (e) {}
    if (!host || !/^https?:$/i.test(new URL(pg.url()).protocol)) {
      return { ok: false, zoom: target, reason: 'no-host' };
    }
    const ctx = pg.context();
    if (!ctx.zoomAppliedHosts) ctx.zoomAppliedHosts = new Map();
    if (!opts.force && ctx.zoomAppliedHosts.get(host) === target) {
      return { ok: true, zoom: target, skipped: true };
    }
    if (zoomInFlight.has(pg)) return zoomInFlight.get(pg);
    const run = (async () => {
      const session = await ctx.newCDPSession(pg);
      try {
        // Bersihkan override device-metrics lama (v72) agar tidak
        // dobel skala dengan zoom asli.
        const old = zoomSessions.get(pg);
        if (old && old.session) await old.session.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
        zoomSessions.delete(pg);
        const readIw = () => pg.evaluate(() => window.innerWidth).catch(() => 0);
        const rawKey = async (key, code, vk) => {
          for (const type of ['rawKeyDown', 'keyUp']) {
            await session.send('Input.dispatchKeyEvent', {
              type, modifiers: 2, key, code,
              windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
            });
          }
          await new Promise((r) => setTimeout(r, 220));
        };
        await rawKey('0', 'Digit0', 48); // Ctrl+0: reset ke 100%
        const baseIw = await readIw();
        const from = ZOOM_STEPS.indexOf(100), to = ZOOM_STEPS.indexOf(target);
        const steps = Math.abs(to - from);
        for (let i = 0; i < steps; i++) {
          if (to < from) await rawKey('-', 'Minus', 189);
          else await rawKey('=', 'Equal', 187);
        }
        const iw = await readIw();
        const expected = baseIw ? baseIw * 100 / target : 0;
        const ok = !!(baseIw && iw && Math.abs(iw - expected) <= Math.max(24, expected * 0.04));
        if (ok) ctx.zoomAppliedHosts.set(host, target);
        else ctx.zoomAppliedHosts.delete(host);
        return { ok, zoom: target, baseIw, iw, expected: Math.round(expected) };
      } finally {
        await session.detach().catch(() => {});
      }
    })();
    zoomInFlight.set(pg, run);
    try { return await run; } finally { zoomInFlight.delete(pg); }
  } catch (e) {
    return { ok: false, zoom: target, reason: String(e && e.message || e).split('\n')[0] };
  }
}
// Terapkan zoom ke profil berjalan: satu halaman per host saja
// (zoom asli per host, tab lain se-host ikut), halaman Spotify /
// yang fokus didahulukan. force = set zoom saat jalan.
async function applyZoomToContext(ctx, z, opts = {}) {
  if (!ctx) return { ok: false, zoom: snapZoom(z || 100), applied: 0 };
  const pages = ctx.pages().filter((pg) => !pg.isClosed() && /^https?:/i.test(pg.url() || ''));
  pages.sort((a, b) => (/open\.spotify\.com/i.test(b.url()) ? 1 : 0)
    - (/open\.spotify\.com/i.test(a.url()) ? 1 : 0));
  const seenHosts = new Set();
  let applied = 0, ok = true;
  for (const pg of pages) {
    let host = '';
    try { host = new URL(pg.url()).host; } catch (e) { continue; }
    if (seenHosts.has(host)) continue;
    seenHosts.add(host);
    const r = await applyZoomToPage(pg, z, opts);
    if (r.ok) applied++; else ok = false;
  }
  return { ok: ok && applied > 0, zoom: snapZoom(z || 100), applied };
}
const withTimeout = (promise, ms, fallback) => Promise.race([
  Promise.resolve(promise).catch(() => fallback),
  new Promise((r) => setTimeout(() => r(fallback), ms)),
]);

const launchCancel = new Map(); // id -> token; Stop saat launch membatalkan Start
const launchingProfiles = new Set(); // id yang sedang dalam proses dibuka (belum masuk running)
// Pembungkus launch: profil yang sedang dibuka dihitung aktif/
// terjadwal, jadi Stop Paksa / Stop Semua ikut membatalkannya dan
// tidak ada profil yang lolos nyala sesudah Stop Semua ditekan
// (mis. rotasi sedang membuka grup berikutnya).
async function launch(profile, opts = {}) {
  launchingProfiles.add(profile.id);
  try { return await launchInner(profile, opts); }
  finally { launchingProfiles.delete(profile.id); }
}
async function launchInner(profile, opts = {}) {
  const cancelToken = launchCancel.get(profile.id) || 0;
  assertProxyAllowed(profile); // wajib proxy + proxy kosong -> jangan buka browser sama sekali
  if (running.has(profile.id)) throw new Error('Profile sudah berjalan');
  // Profil terkunci tidak boleh diam-diam fallback ke browser lain.
  const lockId = lockedBrowser(profile);
  if (lockId && !findBrowserExecutable(lockId)) throw lockedMissingError(lockId);
  const eff = { ...profile };
  const { proxy, cleanup } = await resolveProxy(profile);
  let ctx;
  const normUrl = (raw) => {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return s;
    return 'https://' + s;
  };
  const isRestorableUrl = (u) => /^https?:\/\//i.test(String(u || ''));
  const savedUrls = Array.isArray(profile.lastUrls) ? profile.lastUrls.map(normUrl).filter(isRestorableUrl) : [];
  const startUrls = String(profile.startUrl || '').split(/\r?\n/).map(normUrl).filter(isRestorableUrl);
  const restoreUrls = savedUrls.length ? savedUrls : startUrls;
  let isSmallApp = false;
  try {
    let geo = null;
    // GPS, timezone & bahasa SELALU mengikuti IP (proxy, atau IP asli bila direct).
    // Sengaja gagal (bukan diam-diam fallback) agar tidak membuka profil dengan lokasi yang tidak cocok dengan IP.
    try {
      geo = await detectGeo(proxy, !!profile.proxyServer);
    } catch (e) {
      // Proxy terisi tapi mati/expired: JANGAN fallback Direct.
      // Browser belum dibuka sama sekali, IP asli tidak bocor.
      if (profile.proxyServer) {
        const err = new Error(`Start diblokir: proxy profil "${profile.name || ''}" tidak bisa konek (mungkin mati/habis masa aktif). Profil tidak dibuka Direct agar IP asli tidak bocor. Isi/perpanjang proxy dulu, lalu Start lagi. Detail: ${String(e.message || e).split('\n')[0]}`);
        err.status = 409; err.code = 'PROXY_DEAD';
        proxyBlockState.set(profile.id, { at: Date.now(), reason: err.message });
        throw err;
      }
      throw e;
    }
    // IP keluar lewat proxy tapi negaranya beda dari proxy terpasang:
    // ketidakcocokan tegas — jangan buka profil, jangan timpa label/GPS.
    const launchMismatch = ipCountryMismatch(profile, { ok: true, country: geo.country });
    if (launchMismatch) {
      const err = new Error(`Start diblokir: IP terbaca ${launchMismatch.seen}, proxy profil "${profile.name || ''}" seharusnya ${launchMismatch.expected}. Profil tidak dibuka; cek/ganti proxy-nya dulu.`);
      err.status = 409; err.code = 'IP_MISMATCH';
      proxyBlockState.set(profile.id, { at: Date.now(), reason: err.message });
      throw err;
    }
    if (geo.timezone) eff.timezone = geo.timezone;
    eff.locale = COUNTRY_LOCALE[geo.country] || 'en-US';
    // Bila geo live tidak memberi koordinat, pakai GPS tersimpan dari
    // Terapkan proxy selama negaranya sama dengan IP saat ini.
    if ((geo.lat == null || geo.lon == null) && profile.proxyGeo
      && normCountry(profile.proxyGeo.country) === normCountry(geo.country)
      && validLatLon(profile.proxyGeo.lat, profile.proxyGeo.lon)) {
      geo = { ...geo, lat: profile.proxyGeo.lat, lon: profile.proxyGeo.lon, city: geo.city || profile.proxyGeo.city };
      if (!eff.timezone && profile.proxyGeo.timezone) eff.timezone = profile.proxyGeo.timezone;
    }
    // User-Agent dibangun dari browser yang BENAR-BENAR akan jalan (termasuk
    // fallback) dan versi executable terinstall-nya, bukan versi internet.
    let uaMeta = null;
    const osKey = profile.os || osFromPlatform(profile.platform) || HOST_OS;
    const isMobileOs = osKey === 'android' || osKey === 'ios';
    const extArgsEarly = extensionArgs(profile);
    const launchExe = resolveLaunchExecutable(profile, extArgsEarly);
    eff._actualBrowser = launchExe.browserId;
    eff._geoGranted = !!(geo && geo.lat != null && geo.lon != null);
    // Normalisasi nilai mustahil profil lama tanpa mengubah seed/identitas lain.
    eff.deviceMemory = normDeviceMemory(eff.deviceMemory, osKey);
    if (gpuClassOf(eff.webglRenderer) === 'integrated' && Number(eff.hardwareConcurrency) > 12) {
      eff.hardwareConcurrency = 12;
    }
    {
      const b = buildUA(launchExe.browserId, osKey, profile.deviceModel,
        versionInfoFor(launchExe.browserId, launchExe.exe));
      eff.userAgent = b.userAgent; eff.platform = OS_PRESETS[osKey].platform; uaMeta = b.meta; eff.os = osKey;
    }
    const opts = {
      headless: HEADLESS,
      viewport: { width: Number(eff.width) || (isMobileOs ? 390 : 1366), height: Number(eff.height) || (isMobileOs ? 844 : 768) },
      args: [
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-search-engine-choice-screen',
        // JANGAN pakai --disable-blink-features=AutomationControlled: flag
        // blink-features ada di daftar bad-flags Chromium, memicu infobar
        // "unsupported command-line flag" di Chrome/Edge/Brave/Opera/Vivaldi.
        // navigator.webdriver tetap false karena --enable-automation
        // diabaikan (ignoreDefaultArgs di bawah) + patch init script
        // fingerprint (berlaku frame utama & iframe; worker native false
        // selama --enable-automation tidak dipakai).
        '--disable-features=WebGPU', // WebGPU membocorkan GPU asli; matikan konsisten
        // Musik (Spotify Web) boleh bunyi tanpa klik manual pertama;
        // tanpa ini sebagian profil terbuka tapi play ditahan kebijakan
        // autoplay Chrome sampai ada interaksi user.
        '--autoplay-policy=no-user-gesture-required',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
      ],
      chromiumSandbox: process.platform !== 'linux', // tanpa --no-sandbox
    };
    if (isMobileOs) {
      opts.isMobile = true;
      opts.hasTouch = true;
      opts.deviceScaleFactor = Number(eff.deviceScaleFactor) || 3;
      const mw = Math.min(540, (Number(eff.width) || 390) + 48);
      const mh = Math.min(920, (Number(eff.height) || 844) + 120);
      opts.args.push(`--window-size=${mw},${mh}`);
    }
    if (eff.userAgent) opts.userAgent = eff.userAgent;
    // Ukuran jendela custom, atau mengikuti layar desktop (khusus desktop; mobile tetap potret HP)
    const w = Number(eff.winWidth), h = Number(eff.winHeight);
    if (!isMobileOs && w > 0 && h > 0) {
      // Tanpa skala: isi halaman tetap ukuran normal (tidak ikut mengecil).
      // Chrome/Edge punya lebar minimum jendela (~500px di Windows). Untuk jendela yang lebih kecil
      // dipakai mode --app (tanpa tab/address bar). Ubah ke false untuk mematikannya.
      const SMALL_WINDOW_APP_MODE = true;
      opts.args.push(`--window-size=${w},${h}`);
      if (SMALL_WINDOW_APP_MODE && (w < 500 || h < 300)) {
        isSmallApp = true;
        opts.args.push('--app=about:blank'); // navigasi sesudah cookie ter-inject, bukan saat launch
      }
      opts.viewport = null;
    } else if (!isMobileOs && eff.followScreen) {
      opts.args.push('--start-maximized');
      opts.viewport = null;
    }
    if (eff.locale) {
      opts.locale = eff.locale;
      // --lang + header eksplisit: bahasa berlaku sejak request pertama
      // (tab restore sesi termasuk), tidak menunggu override CDP per halaman
      // yang bisa balapan dengan navigasi. Berlaku semua negara proxy,
      // locale selalu diturunkan dari IP di atas (COUNTRY_LOCALE).
      opts.args.push(`--lang=${eff.locale}`);
      opts.extraHTTPHeaders = { 'Accept-Language': acceptLanguageFor(eff.locale) };
    }
    if (eff.timezone) opts.timezoneId = eff.timezone;
    if (geo && geo.lat != null && geo.lon != null) {
      opts.geolocation = { latitude: Number(geo.lat), longitude: Number(geo.lon), accuracy: 30 + (expandSeed(profile) % 70) };
      opts.permissions = ['geolocation'];
    }
    const wmode = eff.webrtcMode || 'proxy';
    if (proxy) opts.proxy = proxy;
    // Policy WebRTC berlaku juga mode direct: tanpa proxy, UDP non-proxy
    // dimatikan sehingga IP lokal/asli tidak bocor lewat STUN.
    if (wmode !== 'real') opts.args.push(...WEBRTC_FLAGS);
    // Abaikan flag bawaan Playwright yang memblokir Widevine DRM dan ekstensi (agar Chrome Web Store / ekstensi manual bisa dipasang & berjalan).
    const ignore = ['--disable-component-update', '--disable-background-networking', '--disable-component-extensions-with-background-pages', '--enable-automation', '--disable-extensions',
      '--disable-popup-blocking', '--disable-client-side-phishing-detection', '--metrics-recording-only',
      '--disable-default-apps', '--disable-hang-monitor', '--disable-prompt-on-repost',
      '--password-store=basic', '--use-mock-keychain', '--disable-field-trial-config',
      '--disable-back-forward-cache', '--disable-ipc-flooding-protection', '--no-service-autorun',
      // Jaga-jaga bila Playwright kelak menambahkan flag blink-features:
      // flag itu memicu infobar unsupported, jadi selalu abaikan.
      '--disable-blink-features', '--enable-blink-features'];
    if (extArgsEarly) opts.args.push(...extArgsEarly);
    opts.ignoreDefaultArgs = ignore;
    if (launchExe.channel) opts.channel = launchExe.channel;
    else if (launchExe.executablePath) opts.executablePath = launchExe.executablePath;
    const profileDir = path.join(PROFILES_DIR, profile.id);
    // Salin WidevineCdm dari Chrome/Edge lokal (Windows) agar pemutaran DRM (Spotify, dll.) langsung aktif sejak buka pertama.
    const wvDst = path.join(profileDir, 'WidevineCdm');
    const hasWv = (d) => { try { return fs.existsSync(d) && fs.readdirSync(d).some((n) => /^\d/.test(n) || n.endsWith('.dll') || n === 'manifest.json'); } catch (e) { return false; } };
    if (process.platform === 'win32' && !hasWv(wvDst)) {
      const localApp = process.env.LOCALAPPDATA || '';
      const wvSrc = [
        path.join(localApp, 'Google', 'Chrome', 'User Data', 'WidevineCdm'),
        path.join(localApp, 'Microsoft', 'Edge', 'User Data', 'WidevineCdm'),
      ].find((d) => localApp && hasWv(d));
      if (wvSrc) { try { fs.mkdirSync(profileDir, { recursive: true }); fs.cpSync(wvSrc, wvDst, { recursive: true, force: true }); } catch (e) {} }
    }
    syncProfileLanguagePrefs(profileDir, eff.locale);
    ctx = await chromium.launchPersistentContext(profileDir, opts);
    await ctx.addInitScript(fingerprintScript(eff));
    if (wmode === 'block') await ctx.addInitScript(webrtcBlockScript());
    ctx.geo = geo && { ...geo, locale: eff.locale, direct: !profile.proxyServer };
    if (uaMeta) {
      const applyUA = async (pg) => {
        try {
          const s = await ctx.newCDPSession(pg);
          await s.send('Emulation.setUserAgentOverride', { userAgent: eff.userAgent, acceptLanguage: acceptLanguageFor(eff.locale), platform: eff.platform, userAgentMetadata: uaMeta });
        } catch (e) {}
      };
      await Promise.all(ctx.pages().map(applyUA));
      ctx.on('page', applyUA);
    }
    ctx.saveCookies = profile.saveCookies !== false;
    { // inject cookie tersimpan selalu; saveCookies hanya mengatur simpan berkala
      const allSaved = readCookies(profile.id);
      const nowSec = Date.now() / 1000;
      // Cookie kedaluwarsa tidak di-inject: Chromium akan membuangnya
      // dan bisa menghapus cookie segar sejenis di folder profil.
      // Tapi file-nya dipertahankan (preserveCookies), tidak dihapus
      // diam-diam oleh simpan berkala.
      const saved = allSaved.filter((c) => !(c.expires > 0 && c.expires < nowSec));
      const expiredCookies = allSaved.filter((c) => c.expires > 0 && c.expires < nowSec);
      const expired = expiredCookies.length;
      ctx.preserveCookies = [...expiredCookies];
      // Halaman yang sudah terlanjur termuat sebelum inject (restore
      // sesi Chromium) harus dimuat ulang sesudah inject, kalau tidak
      // tampilannya tetap versi belum login walau cookie sudah masuk.
      const preLoaded = ctx.pages().filter((pg) => /^https?:\/\//i.test(pg.url() || ''));
      if (saved.length) {
        const res = await addCookiesSafe(ctx, saved);
        ctx.preserveCookies.push(...(res.failedCookies || []));
        console.log(`[cookies:${profile.name || profile.id}] restored=${res.added}, failed=${res.failed}, expired=${expired}${res.firstError ? ' | ' + res.firstError : ''}`);
        for (const pg of preLoaded) {
          if (!pg.isClosed()) await pg.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
        }
      } else if (expired) {
        console.log(`[cookies:${profile.name || profile.id}] semua ${expired} cookie sudah kedaluwarsa (file dipertahankan)`);
      }
    }
  } catch (e) {
    await cleanup();
    throw e;
  }
  if ((launchCancel.get(profile.id) || 0) !== cancelToken) {
    await ctx.close().catch(() => {});
    throw new Error('Start dibatalkan (Stop ditekan saat profil dibuka)');
  }
  ctx.startedAt = Date.now();
  ctx.proxyKey = `${profile.proxyServer || ''}|${profile.proxyUsername || ''}`;
  running.set(profile.id, ctx);

  // Simpan daftar tab terakhir & cookies secara berkala dan setiap halaman berpindah/ditutup,
  // supaya saat profil ditutup (baik lewat tombol Stop maupun X) dan dibuka lagi, tidak blank & cookies tetap utuh.
  const persistLastUrls = (urls) => {
    if (ctx.skipSaveUrls) return;
    const clean = [...new Set((urls || []).filter((u) => /^https?:\/\//i.test(String(u || ''))))].slice(0, 20);
    if (!clean.length) return;
    const list = load(), i = list.findIndex((x) => x.id === profile.id);
    if (i < 0) return;
    if (JSON.stringify(list[i].lastUrls || []) === JSON.stringify(clean)) return;
    list[i].lastUrls = clean;
    save(list);
  };
  ctx.lastUrls = [...restoreUrls];
  ctx.zoom = normZoom(profile.zoom);
  let ckDebounce = null;
  const scheduleCookieSave = () => {
    if (!ctx.saveCookies || ckDebounce) return;
    ckDebounce = setTimeout(() => { ckDebounce = null; saveCookiesNow(profile.id); }, 2000);
  };
  const captureUrls = () => {
    if (ctx.skipSaveUrls) return;
    try {
      const cur = ctx.pages().map((pg) => pg.url()).filter((u) => /^https?:\/\//i.test(String(u || '')));
      if (cur.length) { ctx.lastUrls = cur; persistLastUrls(cur); }
    } catch (e) {}
  };
  const trackPage = (pg) => {
    const zoomPage = () => { applyZoomToPage(pg, ctx.zoom || 100).catch(() => {}); };
    pg.on('domcontentloaded', zoomPage);
    pg.on('framenavigated', (frame) => { if (frame === pg.mainFrame()) { captureUrls(); scheduleCookieSave(); zoomPage(); } });
    pg.on('load', () => { captureUrls(); scheduleCookieSave(); zoomPage(); });
    pg.on('close', () => { captureUrls(); saveCookiesNow(profile.id); });
    zoomPage();
  };
  ctx.pages().forEach(trackPage);
  ctx.on('page', trackPage);
  const syncTimer = setInterval(() => { captureUrls(); if (ctx.saveCookies) saveCookiesNow(profile.id); }, 5000);
  ctx.on('close', () => {
    clearInterval(syncTimer);
    if (ckDebounce) clearTimeout(ckDebounce);
    persistLastUrls(ctx.lastUrls);
    running.delete(profile.id);
    cleanup();
  });

  // Pulihkan tab terakhir yang terbuka sebelum ditutup (atau URL awal jika belum ada riwayat tab)
  const openUrl = async (pg, u) => {
    try { await pg.goto(u, { waitUntil: 'domcontentloaded', timeout: 60000 }); }
    catch (e) {
      if (/ERR_ABORTED/i.test(String(e && e.message))) {
        await new Promise((r) => setTimeout(r, 400));
        await pg.goto(u, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((err) => console.error('goto', u, err.message));
      } else {
        console.error('goto', u, e && e.message);
      }
    }
  };
  const firstPage = ctx.pages()[0] || (await ctx.newPage());
  if (restoreUrls.length) {
    const cur = firstPage.url();
    if (!cur || cur === 'about:blank' || !isRestorableUrl(cur)) {
      openUrl(firstPage, restoreUrls[0]);
    }
    if (!isSmallApp && restoreUrls.length > 1) {
      // Buka tab berikutnya berurutan dengan jeda kecil; membuka belasan tab
      // serentak di profil fresh adalah pola yang tidak wajar bagi situs.
      (async () => {
        for (let idx = 1; idx < restoreUrls.length; idx++) {
          await new Promise((r) => setTimeout(r, 700));
          try { const pg = await ctx.newPage(); openUrl(pg, restoreUrls[idx]); } catch (e) { break; }
        }
      })();
    }
  }
  // Makro Spotify: jalan setelah tab pulih dibuka berurutan. Alasan
  // 'ram-restart' (clean RAM mode Penuh/Bertahap): Auto Play biasa
  // memastikan play lagi bila ceklisnya ON (tidak ada ceklis khusus
  // clean RAM lagi).
  if (macroSettings(profile).autoOn && !opts.skipMacroSchedule) {
    const delay = Math.min(12000, 3500 + restoreUrls.length * 800);
    scheduleSpotifyMacro(profile.id, opts.macroReason || 'start', delay);
  }
  return ctx;
}

// ---------- Mesin makro Spotify Web ----------
// Semua aksi lewat Playwright pada tab Spotify profil itu sendiri
// (klik sungguhan, bukan suntik script ke halaman), jadi fingerprint &
// sesi login profil tidak diubah. Selector dibuat berlapis (data-testid
// dulu, lalu aria-label Inggris/Indonesia) karena DOM Spotify berubah
// dari waktu ke waktu; gagal menemukan elemen = berhenti rapi + catat
// error untuk dashboard, tidak loop klik tanpa batas.
const SPOTIFY_URL_RE = /^https:\/\/open\.spotify\.com\//i;
// Stop Paksa Makro (Noah 2026-12-24): beda dari Batalkan Makro.
// Batalkan = antre kosong, perintah jalan berhenti di batas tahap,
// watcher diam 60 detik. Stop Paksa = SEMUA makro yang lagi
// berjalan dihentikan paksa SAAT ITU JUGA (tidur/tahap yang lagi
// menunggu langsung diputus), antre dikosongkan, watcher Auto
// Play/Penjaga tidak mengklik/mengantre lagi, dan makro tetap
// berhenti sampai Noah menjalankan perintah manual lagi
// (Sinkron Makro / Scan ulang / Simpan makro / Play Aktivitas /
// Start manual). Profil TIDAK ditutup, setting makro tidak
// berubah, musik yang sudah bunyi dibiarkan bunyi.
let macroForceStopped = false;
let macroForceStopWaiters = [];
const macroForceStopActive = () => macroForceStopped;
function macroForceStopError() {
  const e = new Error('makro-distop-paksa');
  e.macroForceStop = true;
  return e;
}
function clearMacroForceStop() {
  if (!macroForceStopped) return false;
  macroForceStopped = false;
  console.log('[makro] Stop Paksa Makro dilepas oleh perintah manual, makro boleh jalan lagi.');
  return true;
}
const macroSleep = (ms) => new Promise((resolve, reject) => {
  if (macroForceStopped) { reject(macroForceStopError()); return; }
  const timer = setTimeout(() => {
    macroForceStopWaiters = macroForceStopWaiters.filter((w) => w !== wake);
    resolve();
  }, ms);
  const wake = () => { clearTimeout(timer); reject(macroForceStopError()); };
  macroForceStopWaiters.push(wake);
});
// Batas waktu satu tahap makro. Tanpa ini, satu page.evaluate/goto
// yang menggantung (halaman/proxy lambat di RDP) membuat makro
// berhenti selamanya di tahap itu (mis. sesudah follow artis, tidak
// pernah lanjut mencari list lagu) dan status busy terkunci.
// Hasil: { ok:true, value } | { ok:false, timedOut, error }.
// Promise yang kalah balapan tetap diberi catch agar tidak jadi
// unhandled rejection; aksi tertundanya idempoten (follow/like
// dicek labelnya saat benar-benar jalan, tidak pernah unfollow/
// unlike), dan navigasi tahap berikutnya membatalkan evaluate lama.
async function macroStage(promise, timeoutMs, opts = {}) {
  let timer = null;
  const guarded = Promise.resolve(promise);
  guarded.catch(() => {});
  let wake = null;
  try {
    const value = await Promise.race([
      guarded,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), Math.max(1, timeoutMs));
      }),
      // Stop Paksa memutus tahap yang lagi menunggu saat itu juga,
      // tidak menunggu timeout tahapnya (bisa 120 detik).
      new Promise((_, reject) => {
        // Bacaan status (readOnly) tetap jalan saat Stop Paksa:
        // badge play/login tidak boleh jadi tidak diketahui.
        if (opts.readOnly) return;
        if (macroForceStopped) { reject(macroForceStopError()); return; }
        wake = () => reject(macroForceStopError());
        macroForceStopWaiters.push(wake);
      }),
    ]);
    return { ok: true, value };
  } catch (e) {
    return { ok: false, timedOut: !!(e && e.message === 'timeout'),
      aborted: !!(e && e.macroForceStop), error: e };
  } finally {
    if (timer) clearTimeout(timer);
    if (wake) macroForceStopWaiters = macroForceStopWaiters.filter((w) => w !== wake);
  }
}
function macroNote(id, action, error) {
  const st = macroStateOf(id);
  if (action) st.lastAction = action;
  st.lastError = error || '';
  st.lastAt = Date.now();
}
// Klasifikasi sinyal login Spotify dari halaman. Murni (tanpa DOM)
// supaya bisa dites: true = login, false = belum login tegas,
// null = belum bisa dinilai (loading / consent saja / sinyal campur).
// Keberadaan cookie TIDAK pernah jadi sinyal di sini.
function classifySpotifyLogin(sig) {
  const g = sig || {};
  if (g.onAccountsPage) return false;
  // Bukti terkuat di DOM: tautan profil pengguna (/user/<id>) di
  // header/nav/menu akun hanya dirender untuk akun yang login.
  // ID-nya sendiri tidak pernah dibaca/disimpan, cukup ada/tidak ada.
  if (g.hasProfileLink) return true;
  if (g.hasUserWidget && g.hasLoginButton) return null; // sinyal campur, tunggu stabil
  if (g.hasUserWidget) return true;
  if (g.hasLoginButton && g.pageReady) return false;
  if (g.hasPlayer && !g.hasLoginButton && g.pageReady) return true;
  return null;
}
// Klasifikasi hasil validasi halaman akun (tab latar ke Liked Songs):
// halaman itu hanya termuat untuk akun login; belum login dialihkan
// ke accounts.spotify.com / tombol login tegas. Murni, bisa dites.
function classifySpotifyAccountValidation(sig) {
  const g = sig || {};
  if (g.onAccountsPage) return false;
  if (g.hasProfileLink) return true;
  if (g.onCollectionPage && !g.hasLoginButton
    && (g.hasUserWidget || g.hasLikedSongsHeading)) return true;
  if (g.hasLoginButton && g.pageReady) return false;
  if (g.hasUserWidget && !g.hasLoginButton) return true;
  return null; // timeout / tidak dikenal: belum pasti
}
// Diagnosa penyebab spesifik gagal play dari sinyal halaman + konteks
// profil. Murni (tanpa DOM) supaya bisa dites fixture. Urutan =
// prioritas: negara tidak cocok & iklan & dialog mengalahkan tebakan
// umum. ctx: { expectedCountry, seenCountry, ipMismatch, directForeign,
// progressStuck, clicked }.
// Hasil { code, message, fatal } — fatal = jangan klik play berulang.
function classifySpotifyPlayBlock(sig, ctx = {}) {
  const s = sig || {};
  const expected = String(ctx.expectedCountry || '').toUpperCase();
  const seen = String(ctx.seenCountry || '').toUpperCase();
  if (s.countryMismatchText || ctx.ipMismatch) {
    return { code: 'ip-country-mismatch', fatal: true,
      message: `IP tidak sesuai negara akun${expected ? ` — pasang proxy ${expected}` : ''}${seen && seen !== expected ? ` (IP terbaca ${seen})` : ''}. Spotify menolak play dari negara lain; klik play tidak diulang.` };
  }
  if (s.adPlaying) return { code: 'ad', fatal: false, message: 'iklan sedang jalan di tab Spotify — menunggu iklan selesai, lalu play lagi' };
  if (s.hasDialog) return { code: 'dialog', fatal: false, message: `${s.dialogKind || 'dialog'} menghalangi tombol play di tab Spotify` };
  if (s.likedEmpty) return { code: 'liked-empty', fatal: true, message: 'Liked Songs kosong — belum ada lagu yang bisa diputar (like lagu dulu / jalankan makro artis)' };
  if (s.playbackErrorText) return { code: 'playback-error', fatal: false, message: `Spotify menampilkan error playback${s.toastText ? `: "${s.toastText}"` : ''}` };
  if (ctx.progressStuck) return { code: 'progress-stuck', fatal: false, message: 'lagu termuat tapi progress tidak bergerak (player macet / buffering tidak jalan)' };
  if (!s.hasPlayer && !s.hasHeaderPlay && !s.hasTrackRows) {
    return { code: 'no-play-button', fatal: false, message: 'tombol play tidak ditemukan di halaman (player belum muncul / halaman belum termuat penuh)' };
  }
  if (s.playDisabled) return { code: 'play-disabled', fatal: false, message: 'tombol play ada tapi nonaktif (belum ada lagu termuat di player)' };
  if (s.visibility === 'hidden') return { code: 'tab-hidden', fatal: false, message: 'tab Spotify tidak fokus / jendela tersembunyi (suspended)' };
  if (ctx.directForeign && ctx.clicked) {
    return { code: 'ip-country-mismatch', fatal: true,
      message: `IP tidak sesuai negara akun — profil ${expected || 'luar'} jalan Direct (IP asli terbaca), pasang proxy ${expected || 'negara akun'} dulu. Klik play tidak diulang.` };
  }
  if (ctx.clicked) return { code: 'clicked-not-playing', fatal: false, message: 'tombol play sudah ditekan tapi musik belum jalan' };
  return { code: 'unknown', fatal: false, message: 'musik belum jalan, penyebab belum terbaca dari halaman' };
}
// ---- Penjaga anti-toggle play/pause ----
// Satu bukti lagu jalan saja cukup untuk TIDAK mengklik: label Pause
// (semua bahasa locale profil), mediaSession playing, progress/posisi
// bergerak antar-bacaan, atau judul tab memuat lagu yang sedang
// termuat. Klik play hanya sesudah paused terkonfirmasi 2 bacaan
// konsisten berjarak, atau player kosong terkonfirmasi 2 bacaan
// (untuk tombol header/baris pertama). Status tidak jelas = tunggu.
// Sesudah klik ada cooldown; pola verdict bolak-balik playing<->paused
// dalam waktu singkat sesudah klik makro = toggle, klik dihentikan
// beberapa menit. Fungsi murni di atas state runtime agar bisa dites.
const PLAY_CLICK_COOLDOWN_MS = 20000;
const PLAY_TOGGLE_COOLDOWN_MS = 10 * 60000;
// Anggaran klik keras: maks 2 klik play per 5 menit per profil bila
// tidak ada bukti playing di antaranya. Ini memutus siklus on-off
// walau bukti playing tidak terbaca sama sekali (label bahasa asing /
// mediaSession kosong): klik ke-3 tidak pernah terjadi, status jelas,
// scan ulang manual Auto Play membuka anggaran lagi.
const PLAY_CLICK_BUDGET = 2;
const PLAY_CLICK_BUDGET_WINDOW_MS = 5 * 60000;
const parsePlaybackSeconds = (text) => {
  const m = String(text || '').trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
  return m ? (Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3])) : null;
};
function observeSpotifyPlayState(st, state, now = Date.now()) {
  const s = state || {};
  const prev = st.playObs || null;
  const sameTrack = !prev || !prev.title || !s.currentTitle || prev.title === s.currentTitle;
  const freshPrev = prev && now - prev.at >= 300 && now - prev.at <= 20000 && sameTrack;
  const progressMoved = !!(freshPrev && prev.progress != null && s.progress != null
    && s.progress > prev.progress);
  const prevSec = prev ? parsePlaybackSeconds(prev.positionText) : null;
  const curSec = parsePlaybackSeconds(s.positionText);
  const positionMoved = !!(freshPrev && prevSec != null && curSec != null && curSec > prevSec);
  // Judul tab memuat lagu BUKAN bukti play: lagu paused pun judulnya
  // tampil di tab. Bukti jalan hanya label Pause, mediaSession
  // playing, atau progress/posisi yang benar-benar bergerak.
  const evidencePlaying = !s.paused && !!(s.playing || s.mediaState === 'playing'
    || progressMoved || positionMoved);
  let verdict = 'unknown';
  if (evidencePlaying) {
    verdict = 'playing';
    st.pausedHits = 0; st.pausedSince = 0;
    st.noTrackHits = 0; st.noTrackSince = 0;
    st.lastPlayingAt = now;
    st.playClickTimes = []; // bukti jalan: anggaran klik pulih
  } else if (s.paused) {
    verdict = 'paused';
    st.noTrackHits = 0; st.noTrackSince = 0;
    if (!st.pausedSince || now - st.pausedSince > 20000) {
      st.pausedSince = now; st.pausedHits = 1;
    } else if (now - (st.lastPausedObsAt || 0) >= 1000) {
      st.pausedHits = Math.min(3, (st.pausedHits || 1) + 1);
    }
    st.lastPausedObsAt = now;
  } else if (!s.currentTitle && !s.titleHasTrack) {
    // Player kosong: belum ada lagu termuat. Ini satu-satunya keadaan
    // selain paused-terkonfirmasi yang boleh diklik (header/baris
    // pertama), dan tetap butuh 2 bacaan konsisten.
    verdict = 'no-track';
    st.pausedHits = 0; st.pausedSince = 0;
    if (!st.noTrackSince || now - st.noTrackSince > 20000) {
      st.noTrackSince = now; st.noTrackHits = 1;
    } else if (now - (st.lastNoTrackObsAt || 0) >= 1000) {
      st.noTrackHits = Math.min(3, (st.noTrackHits || 1) + 1);
    }
    st.lastNoTrackObsAt = now;
  } else {
    // Ada lagu termuat tapi status tidak jelas: jangan klik tebak,
    // konfirmasi paused mulai dari nol lagi.
    st.pausedHits = 0; st.pausedSince = 0;
    st.noTrackHits = 0; st.noTrackSince = 0;
  }
  // Deteksi toggle: verdict playing<->paused berbalik >=2 kali dalam
  // 45 detik dan ada klik makro baru-baru ini. Berhenti mengklik.
  if ((verdict === 'playing' || verdict === 'paused')
    && st.lastPlayVerdict && st.lastPlayVerdict !== verdict) {
    st.playTransitions = [...(st.playTransitions || []), now]
      .filter((t) => now - t <= 180000);
    if (st.playTransitions.length >= 2
      && st.lastPlayClickAt && now - st.lastPlayClickAt <= 300000) {
      st.playToggleCooldownUntil = now + PLAY_TOGGLE_COOLDOWN_MS;
    }
  }
  if (verdict === 'playing' || verdict === 'paused') st.lastPlayVerdict = verdict;
  st.playObs = {
    at: now, progress: s.progress != null ? s.progress : null,
    positionText: s.positionText || '', title: s.currentTitle || '', verdict,
  };
  // Bukti berhenti harus konsisten: 3 bacaan paused/no-track dalam
  // rentang >=4 detik. Bacaan sesaat saat ganti lagu/buffering/iklan
  // (label sempat jadi play) tidak cukup untuk mengklik.
  const pausedConfirmed = verdict === 'paused' && st.pausedHits >= 3
    && st.pausedSince && now - st.pausedSince >= 4000;
  const noTrackConfirmed = verdict === 'no-track' && st.noTrackHits >= 3
    && st.noTrackSince && now - st.noTrackSince >= 4000;
  const inClickCooldown = now < (st.playClickCooldownUntil || 0);
  let inToggleCooldown = now < (st.playToggleCooldownUntil || 0);
  st.playClickTimes = (st.playClickTimes || [])
    .filter((t) => now - t <= PLAY_CLICK_BUDGET_WINDOW_MS);
  const clickBudgetExhausted = st.playClickTimes.length >= PLAY_CLICK_BUDGET;
  if (clickBudgetExhausted && !evidencePlaying) {
    // Anggaran habis tanpa bukti jalan = pola on-off / klik tidak
    // mempan: kunci klik lebih lama, jangan oprek terus.
    st.playToggleCooldownUntil = Math.max(st.playToggleCooldownUntil || 0,
      (st.playClickTimes[0] || now) + PLAY_CLICK_BUDGET_WINDOW_MS);
    inToggleCooldown = now < st.playToggleCooldownUntil;
  }
  return {
    ...s,
    playing: evidencePlaying,
    evidencePlaying, progressMoved, positionMoved, verdict,
    pausedConfirmed, noTrackConfirmed, inClickCooldown, inToggleCooldown,
    // Tombol play bar bawah hanya untuk paused terkonfirmasi.
    clickBudgetExhausted,
    // Iklan jalan: tidak pernah klik play/pause/header/baris.
    canClickPlay: pausedConfirmed && !s.adPlaying && !clickBudgetExhausted
      && !inClickCooldown && !inToggleCooldown,
    // Header/baris pertama juga untuk player kosong terkonfirmasi.
    canClickStart: (pausedConfirmed || noTrackConfirmed) && !s.adPlaying
      && !clickBudgetExhausted && !inClickCooldown && !inToggleCooldown,
  };
}
function noteMacroPlayClick(st, now = Date.now()) {
  st.lastPlayClickAt = now;
  st.playClickTimes = [...(st.playClickTimes || []), now]
    .filter((t) => now - t <= PLAY_CLICK_BUDGET_WINDOW_MS);
  st.playClickCooldownUntil = now + PLAY_CLICK_COOLDOWN_MS;
  // Sesudah klik, status harus stabil dulu: konfirmasi paused/no-track
  // lama tidak boleh dipakai untuk klik berikutnya.
  st.pausedHits = 0; st.pausedSince = 0;
  st.noTrackHits = 0; st.noTrackSince = 0;
}
// Mutex klik play per profil: klaim sinkron (tanpa await di antara
// cek dan set) sehingga watcher, ensure, scan ulang, simpan makro,
// clean RAM, dan transisi login tidak pernah mengklik bersamaan.
// Jalur yang kalah klaim DIBATALKAN (bukan antre lalu klik belakangan
// saat keadaan sudah berubah).
function claimPlayClick(id) {
  if (macroForceStopped) return false; // Stop Paksa: tidak ada klik play lagi
  const st = macroStateOf(id);
  if (st.playClickInFlight) return false;
  st.playClickInFlight = true;
  return true;
}
function releasePlayClick(id) { macroStateOf(id).playClickInFlight = false; }
async function spotifyPageState(page) {
  try {
    const rawStage = await macroStage(page.evaluate(() => {
      const visible = (el) => {
        if (!el) return false;
        const r = el.getClientRects && el.getClientRects();
        return !!(r && r.length) && getComputedStyle(el).visibility !== 'hidden';
      };
      // Tombol play/pause yang sebenarnya saja. Fallback generik
      // "tombol footer pertama" bisa menunjuk shuffle/repeat dan
      // membuat label/status salah baca.
      let btn = document.querySelector('[data-testid="control-button-playpause"]');
      if (!btn) {
        const ppRe = /^(pause|jeda|pausa|pausar|pauze|pauzeren|anhalten|pausieren|mettre en pause|keskeyt|pauza|wstrzymaj|pozastavit|duraklat|play|putar|mainkan|wiedergabe|abspielen|lecture|lire|reproducir|spela|afspelen|riproduci|toista|odtwarzaj|přehrát|çal|tocar|reproduzir)\b/i;
        btn = [...document.querySelectorAll('[data-testid="now-playing-bar"] button[aria-label], footer button[aria-label]')]
          .find((b) => ppRe.test(String(b.getAttribute('aria-label') || b.title || '').trim())) || null;
      }
      const label = btn ? String(btn.getAttribute('aria-label') || btn.title || '').trim() : '';
      const cur = document.querySelector('[data-testid="context-item-info-title"] a')
        || document.querySelector('[data-testid="now-playing-widget"] a[href*="/track/"]')
        || document.querySelector('footer a[href*="/track/"]');
      // Tombol login: testid/href accounts, atau teks tombol header/nav
      // dalam berbagai bahasa (profil bisa locale DE/FR/SE/GB/ID...).
      const loginTextRe = /^(log in|login|masuk|anmelden|einloggen|se connecter|connexion|iniciar sesi[o\u00f3]n|acceder|accedi|logga in|inloggen|zaloguj si[e\u0119]|p\u0159ihl[a\u00e1]sit se|giri\u015f yap|entrar|kirjaudu|log ind|logg inn)$/i;
      let loginBtn = document.querySelector('button[data-testid="login-button"]');
      if (!visible(loginBtn)) loginBtn = null;
      if (!loginBtn) {
        for (const el of document.querySelectorAll('header a, header button, nav a, nav button, [data-testid="topbar"] a, [data-testid="topbar"] button')) {
          if (!visible(el)) continue;
          const t = String(el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim();
          const href = String(el.getAttribute('href') || '');
          if (loginTextRe.test(t) || /accounts\.spotify\.com/i.test(href)) { loginBtn = el; break; }
        }
      }
      // Avatar/menu akun: testid user-widget, avatar header, atau
      // aria-label menu akun berbagai bahasa.
      const accountRe = /(account|akun|konto|compte|cuenta|conto|konto|tili|hesap|conta)/i;
      let userWidget = document.querySelector('[data-testid="user-widget-link"], [data-testid="user-widget-avatar"], [data-testid="user-widget"]');
      if (!visible(userWidget)) userWidget = null;
      if (!userWidget) {
        for (const el of document.querySelectorAll('header button, header a, nav button, nav a, [data-testid="topbar"] button, [data-testid="topbar"] a')) {
          if (!visible(el)) continue;
          const al = String(el.getAttribute('aria-label') || '');
          const href = String(el.getAttribute('href') || '');
          if ((accountRe.test(al) && !loginTextRe.test(al.trim())) || /\/user\//.test(href)) { userWidget = el; break; }
        }
      }
      // Tautan profil pengguna di header/nav/menu akun (bukan tautan
      // pemilik playlist di isi halaman, itu bisa akun orang lain).
      let hasProfileLink = false;
      for (const el of document.querySelectorAll('header a[href*="/user/"], nav a[href*="/user/"], [data-testid="topbar"] a[href*="/user/"], [data-testid="user-widget-link"]')) {
        const href = String(el.getAttribute('href') || '');
        if (/\/user\/[^/?#]+/.test(href)) { hasProfileLink = true; break; }
      }
      const likedRe = /^(liked songs|lagu yang disukai|titres lik[e\u00e9]s|lieblingssongs|canciones que te gustan|brani preferiti|gillade l[a\u00e5]tar|curtidas|polubione utwory)$/i;
      let hasLikedSongsHeading = false;
      for (const el of document.querySelectorAll('main h1, main [data-testid="entityTitle"]')) {
        if (likedRe.test(String(el.textContent || '').replace(/\s+/g, ' ').trim())) { hasLikedSongsHeading = true; break; }
      }
      const ms = (navigator.mediaSession && navigator.mediaSession.playbackState) || 'none';
      const metaTitle = (navigator.mediaSession && navigator.mediaSession.metadata
        && navigator.mediaSession.metadata.title) || '';
      const metaArtist = (navigator.mediaSession && navigator.mediaSession.metadata
        && navigator.mediaSession.metadata.artist) || '';
      const artistAnchors = [...document.querySelectorAll(
        '[data-testid="context-item-info-artist"] a, [data-testid="now-playing-widget"] a[href*="/artist/"], footer a[href*="/artist/"]')]
        .filter((a) => a.getAttribute('data-testid') !== 'context-item-link');
      const artistLinks = artistAnchors
        .map((a) => String(a.textContent || '').trim()).filter(Boolean);
      const currentArtistHref = (artistAnchors.find((a) => /\/artist\//.test(a.getAttribute('href') || '')) || {}).href || '';
      // Konteks putar now-playing: link konteks (cover/judul konteks)
      // di player, BUKAN link judul lagu / artis yang selalu ada.
      let contextHref = '', contextTitle = '';
      const ctxCandidates = [...document.querySelectorAll(
        '[data-testid="now-playing-bar"] a[href], [data-testid="now-playing-widget"] a[href], footer a[href]')];
      for (const a of ctxCandidates) {
        const href = String(a.getAttribute('href') || '');
        const isCtxLink = a.getAttribute('data-testid') === 'context-item-link';
        if (/\/track\//.test(href)) continue;
        if (!isCtxLink && /\/artist\//.test(href)) continue;
        if (/\/(collection\/tracks|playlist|album|show|episode|genre|station|artist|user)\b/.test(href)
          || isCtxLink) {
          contextHref = a.href || href;
          contextTitle = String(a.getAttribute('aria-label') || a.textContent || '').replace(/\s+/g, ' ').trim();
          break;
        }
      }
      const nextBtn = document.querySelector('[data-testid="control-button-skip-forward"]')
        || [...document.querySelectorAll('footer button, [data-testid="now-playing-bar"] button')]
          .find((b) => /^(next|berikutnya|selanjutnya|weiter|suivant|nästa|siguiente|successivo|volgende)$/i
            .test(String(b.getAttribute('aria-label') || '').trim())) || null;
      const nextDisabled = !!(nextBtn && (nextBtn.disabled
        || nextBtn.getAttribute('aria-disabled') === 'true'));
      const currentArtists = [...new Set(artistLinks.length ? artistLinks
        : String(metaArtist).split(',').map((s) => s.trim()).filter(Boolean))];
      const prog = document.querySelector('[data-testid="playback-progressbar"] [role="slider"], [data-testid="playback-progressbar"] input, footer [role="slider"][aria-valuenow]');
      const progress = prog ? Number(prog.getAttribute('aria-valuenow') || prog.value) : NaN;
      const posEl = document.querySelector('[data-testid="playback-position"]');
      // Label play/pause semua bahasa locale profil (DE/FR/SE/ES/ID/GB):
      // tombol berlabel Pause/Pausa/Pausar = lagu SEDANG jalan.
      const pauseLabel = /^(pause|jeda|pausa|pausar|pauze|pauzeren|anhalten|pausieren|mettre en pause|keskeyt|pauza|wstrzymaj|pozastavit|duraklat)\b/i.test(label);
      const playLabel = /^(play|putar|mainkan|wiedergabe|abspielen|lecture|lire|reproducir|spela|afspelen|riproduci|toista|odtwarzaj|přehrát|çal|tocar|reproduzir)\b/i.test(label);
      const playing = pauseLabel || ms === 'playing';
      const paused = !playing && (playLabel || ms === 'paused');
      // Judul tab memuat lagu termuat (mis. "[GB-01] Judul • Artis")
      // = bukti lagu jalan; judul generik Spotify tidak dihitung.
      const docTitle = String(document.title || '').replace(/^\[[^\]]+\]\s*/, '').trim();
      const trackTitle = String((cur && cur.textContent) || metaTitle || '').trim();
      const titleHasTrack = !!(trackTitle && docTitle
        && docTitle.toLowerCase().includes(trackTitle.toLowerCase())
        && !/^spotify\b/i.test(docTitle));
      const hasMain = !!document.querySelector('main, [data-testid="root"]');
      const hasContent = hasMain && document.body && document.body.innerText.trim().length > 40;
      // ---- Sinyal diagnosa gagal play (penyebab spesifik, bukan tebakan) ----
      const bodyText = document.body ? String(document.body.innerText || '') : '';
      const nowBar = document.querySelector('[data-testid="now-playing-bar"], footer');
      const nowText = nowBar ? String(nowBar.innerText || '') : '';
      const adEl = document.querySelector('[data-testid="ad-countdown"], [data-testid*="advertisement" i], [aria-label="Advertisement" i], [aria-label="Iklan" i]');
      const adPlaying = !!(visible(adEl)
        || /^(advertisement|iklan|sponsored|disponsori)$/i.test(String(metaTitle || '').trim())
        || /(^|\n)\s*(advertisement|iklan)\s*(\n|·|$)/i.test(nowText));
      let dialogKind = '';
      for (const el of document.querySelectorAll('[role="dialog"], [aria-modal="true"], [data-testid*="modal" i]')) {
        if (!visible(el)) continue;
        const t = String(el.innerText || '');
        dialogKind = /premium/i.test(t) ? 'upsell Premium'
          : /(cookie|consent|persetujuan)/i.test(t) ? 'persetujuan cookie'
          : /(error|kesalahan|went wrong)/i.test(t) ? 'error'
          : 'dialog';
        break;
      }
      let toastText = '';
      for (const el of document.querySelectorAll('[data-testid="toast"], [role="alert"], [role="status"]')) {
        if (!visible(el)) continue;
        const t = String(el.innerText || '').replace(/\s+/g, ' ').trim();
        if (t) { toastText = t.slice(0, 160); break; }
      }
      const countryMismatchText = /(not available in your country|isn'?t available in your country|unavailable in your country|your account.{0,40}country|country.{0,30}(does not match|doesn'?t match|mismatch)|tidak tersedia di negara|negara akun.{0,40}(tidak sama|tidak sesuai|berbeda)|in deinem land nicht verf|pas disponible dans votre pays|inte tillg.nglig i ditt land|no est. disponible en tu pa)/i.test(bodyText);
      const playbackErrorText = /(playback error|couldn'?t play|can'?t play|error playing|something went wrong|gagal memutar|tidak bisa memutar|terjadi kesalahan|wiedergabefehler|erreur de lecture|uppspelningsfel)/i.test(bodyText)
        || /(error|kesalahan|gagal|failed)/i.test(toastText);
      const rowCount = document.querySelectorAll('main [data-testid="tracklist-row"]').length;
      const likedEmpty = /\/collection\/tracks\b/i.test(location.pathname) && rowCount === 0
        && /(songs you like will live here|find songs you like|lagu yang kamu sukai akan|temukan lagu yang kamu sukai|belum ada lagu)/i.test(bodyText);
      const headerPlay = document.querySelector('main [data-testid="action-bar-row"] button[data-testid="play-button"], main button[data-testid="play-button"]');
      const headerPlayLabel = headerPlay
        ? String(headerPlay.getAttribute('aria-label') || headerPlay.title || '').trim() : '';
      // Halaman Liked Songs + tombol header Pause = konteks Liked
      // Songs yang sedang jalan, walau link konteks tidak terbaca.
      const contextKind = contextHref
        ? (/\/collection\/tracks\b/i.test(contextHref) ? 'liked' : 'other')
        : (/\/collection\/tracks\b/i.test(location.pathname)
          && /^(pause|jeda|pausa|pausar|pauze|anhalten|pausieren|mettre en pause|keskeyt|pauza|wstrzymaj|pozastavit|duraklat)\b/i.test(headerPlayLabel)
          ? 'liked' : 'unknown');
      const durEl = document.querySelector('[data-testid="playback-duration"]');
      return {
        adPlaying, dialogKind, hasDialog: !!dialogKind, toastText,
        countryMismatchText, playbackErrorText, likedEmpty, rowCount,
        hasHeaderPlay: !!headerPlay,
        durationText: durEl ? String(durEl.textContent || '').trim() : '',
        visibility: document.visibilityState || '',
        hasFocus: typeof document.hasFocus === 'function' ? document.hasFocus() : null,
        url: location.href,
        playLabel: label,
        documentTitle: docTitle, titleHasTrack,
        playing, paused,
        mediaState: ms,
        hasPlayer: !!btn,
        playDisabled: !!(btn && (btn.disabled || btn.getAttribute('aria-disabled') === 'true')),
        currentTitle: cur ? String(cur.textContent || '').trim() : String(metaTitle || '').trim(),
        currentArtists, currentArtistHref, contextHref, contextTitle, contextKind,
        nextDisabled, headerPlayLabel,
        progress: Number.isFinite(progress) ? progress : null,
        positionText: posEl ? String(posEl.textContent || '').trim() : '',
        onAccountsPage: /accounts\.spotify\.com|\/login\b/i.test(location.href),
        hasLoginButton: !!loginBtn,
        hasUserWidget: !!userWidget,
        hasProfileLink,
        onCollectionPage: /\/collection\/tracks\b/i.test(location.pathname),
        hasLikedSongsHeading,
        hasConsent: !!document.querySelector('#onetrust-banner-sdk, [id*="cookie" i][class*="banner" i], [data-testid="cookie-banner"]'),
        pageReady: document.readyState !== 'loading' && hasContent,
        hasSearchInput: !!document.querySelector('input[data-testid="search-input"]'),
        hasTrackRows: !!document.querySelector('main [data-testid="tracklist-row"]'),
      };
    }), 15000, { readOnly: true });
    if (!rawStage.ok) throw new Error('cek halaman Spotify timeout');
    const raw = rawStage.value;
    const loggedIn = classifySpotifyLogin(raw);
    return { ...raw, loggedIn, loggedOut: loggedIn === false };
  } catch (e) {
    return { url: page.url(), playLabel: '', documentTitle: '', titleHasTrack: false, playing: false, paused: false, mediaState: 'none', hasPlayer: false, playDisabled: false, currentTitle: '', currentArtists: [], currentArtistHref: '', contextHref: '', contextTitle: '', contextKind: 'unknown', nextDisabled: false, headerPlayLabel: '', progress: null, positionText: '', loggedOut: false, loggedIn: null, onAccountsPage: /accounts\.spotify\.com/i.test(page.url() || ''), hasLoginButton: false, hasUserWidget: false, hasProfileLink: false, onCollectionPage: false, hasLikedSongsHeading: false, hasConsent: false, pageReady: false, hasSearchInput: false, hasTrackRows: false, adPlaying: false, dialogKind: '', hasDialog: false, toastText: '', countryMismatchText: false, playbackErrorText: false, likedEmpty: false, rowCount: 0, hasHeaderPlay: false, durationText: '', visibility: '', hasFocus: null };
  }
}
// Badge akun YouTube / YouTube Music: deteksi HANYA dari tab yang
// memang sudah terbuka di domain itu. Tidak pernah membuka tab baru /
// navigasi paksa hanya untuk cek badge (profil bisa sedang streaming
// Spotify). Tanpa tab terkait, status = terakhir diketahui (persisten).
const YT_URL_RE = /^https:\/\/(www\.|m\.)?youtube\.com\//i;
const YTM_URL_RE = /^https:\/\/music\.youtube\.com\//i;
async function youtubePageLoggedIn(page) {
  try {
    const stg = await macroStage(page.evaluate(() => {
      // Avatar akun di header/nav = sudah login. Batasi ke header/nav
      // agar avatar channel di isi halaman tidak salah terbaca.
      const avatar = document.querySelector(
        'ytd-masthead #avatar-btn, #masthead #avatar-btn, header #avatar-btn, '
        + 'ytmusic-nav-bar #avatar-btn, ytmusic-nav-bar .avatar, '
        + 'header button[aria-label*="Google Account" i], header button[aria-label*="Akun Google" i], '
        + 'nav button[aria-label*="Google Account" i], nav button[aria-label*="Akun Google" i]');
      if (avatar) return true;
      // Tombol Sign in / Masuk di header/nav = belum login.
      const els = document.querySelectorAll(
        'ytd-masthead a, ytd-masthead button, #masthead a, #masthead button, '
        + 'ytmusic-nav-bar a, ytmusic-nav-bar button, header a, header button, nav a, nav button');
      for (const el of els) {
        const t = String(el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim();
        const href = String(el.getAttribute('href') || '');
        if (/^(sign in|masuk|login)$/i.test(t) || /accounts\.google\.com\/ServiceLogin/i.test(href)) return false;
      }
      return null; // loading / tidak dikenal: status lama tidak ditimpa
    }), 8000);
    return stg.ok ? stg.value : null;
  } catch (e) { return null; }
}
async function youtubePagePlayState(page) {
  try {
    const stg = await macroStage(page.evaluate(() => {
      const v = document.querySelector('video');
      const ms = (navigator.mediaSession && navigator.mediaSession.playbackState) || 'none';
      if (v && !v.paused && !v.ended && v.readyState > 2) return 'playing';
      if (ms === 'playing') return 'playing';
      if (v && (v.currentTime > 0 || v.duration > 0 || v.src)) return 'paused';
      if (ms === 'paused') return 'paused';
      return 'unknown';
    }), 8000);
    return stg.ok ? stg.value : 'unknown';
  } catch (e) { return 'unknown'; }
}
async function checkYoutubeBadges(id, ctx, st) {
  if (!ctx || Date.now() - (st.lastYtCheckAt || 0) < 15000) return;
  st.lastYtCheckAt = Date.now();
  const pages = ctx.pages().filter((pg) => !pg.isClosed());
  const ytPage = pages.find((pg) => YT_URL_RE.test(pg.url() || ''));
  const ytmPage = pages.find((pg) => YTM_URL_RE.test(pg.url() || ''));
  notePlayState(id, 'youtube', ytPage ? await youtubePagePlayState(ytPage) : null);
  notePlayState(id, 'ytmusic', ytmPage ? await youtubePagePlayState(ytmPage) : null);
  if (ytPage) noteLoginStatus(id, 'ytLogin', await youtubePageLoggedIn(ytPage));
  if (ytmPage) noteLoginStatus(id, 'ytmLogin', await youtubePageLoggedIn(ytmPage));
  // Halaman login Google: hanya dicatat belum login bila tujuan
  // sesudah login (parameter continue) jelas layanan mana.
  for (const pg of pages) {
    const url = pg.url() || '';
    if (!/accounts\.google\.com/i.test(url)) continue;
    let cont = '';
    try { cont = new URL(url).searchParams.get('continue') || ''; } catch (e) {}
    if (/music\.youtube\.com/i.test(cont)) { if (!ytmPage) noteLoginStatus(id, 'ytmLogin', false); }
    else if (/youtube\.com/i.test(cont)) { if (!ytPage) noteLoginStatus(id, 'ytLogin', false); }
  }
}
async function dismissSpotifyOverlays(page) {
  if (macroForceStopped) return false;
  // Banner cookie / dialog upsell bisa menutupi tombol play. Tutup hanya
  // tombol yang jelas-jelas penutup/persetujuan cookie, bukan tombol
  // lain (tidak pernah klik Play/Pause/Premium/Upgrade). Kembalikan
  // true bila ada yang ditutup.
  try {
    const closedStage = await macroStage(page.evaluate(() => {
      const re = /^(accept cookies|accept all cookies|accept all|i accept|terima cookie|terima semua|setuju|close|tutup|dismiss|not now|nanti saja|maybe later|no thanks|tidak, terima kasih|skip|lewati|got it|mengerti|ok|oke)$/i;
      // Tombol tutup di dalam dialog/modal dulu, baru banner umum.
      const scopes = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"], [data-testid*="modal" i]'), document];
      for (const scope of scopes) {
        for (const el of scope.querySelectorAll('button')) {
          const t = String(el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim();
          if (re.test(t)) { el.click(); return true; }
        }
      }
      return false;
    }), 8000);
    const closed = closedStage.ok && closedStage.value;
    if (closed) return true;
    // Dialog tanpa tombol tutup terbaca: Escape sekali.
    const dialogStage = await macroStage(page.evaluate(() => !!document.querySelector('[role="dialog"], [aria-modal="true"]')), 5000);
    const hasDialog = dialogStage.ok && dialogStage.value;
    if (hasDialog) { await page.keyboard.press('Escape').catch(() => {}); return true; }
    return false;
  } catch (e) { return false; }
}
// Validasi bukti nyata login: buka tab latar sementara ke Liked
// Songs (/collection/tracks), halaman yang hanya bisa diakses akun
// login. Termuat sebagai Liked Songs / ada tautan profil = login;
// dialihkan ke halaman login / tombol login tegas = belum login;
// timeout/tidak dikenal = null (belum pasti). Tab ditutup sesudah
// cek, tab yang sedang play tidak disentuh (tidak klik apa pun),
// token/cookie/nama/ID akun tidak dibaca. Throttle per profil:
// hasil dipakai ulang 2 menit agar watcher tidak membuka tab terus.
async function validateSpotifyAccount(page, id) {
  const st = macroStateOf(id);
  const cached = st.accountValidate;
  if (cached && Date.now() - cached.at < 120000) return cached.loggedIn;
  if (st.accountValidateBusy) return null;
  st.accountValidateBusy = true;
  let tmp = null;
  try {
    const ctx = page.context();
    tmp = await ctx.newPage();
    await page.bringToFront().catch(() => {}); // tab cek tetap di latar
    await tmp.goto('https://open.spotify.com/collection/tracks',
      { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    const deadline = Date.now() + 20000;
    let result = null;
    while (Date.now() < deadline && running.has(id) && !tmp.isClosed()) {
      await dismissSpotifyOverlays(tmp);
      const sig = await spotifyPageState(tmp);
      result = classifySpotifyAccountValidation(sig);
      if (typeof result === 'boolean') break;
      await macroSleep(2000);
    }
    if (typeof result === 'boolean') {
      st.accountValidate = { loggedIn: result, at: Date.now() };
    }
    return result;
  } catch (e) {
    return null;
  } finally {
    st.accountValidateBusy = false;
    if (tmp && !tmp.isClosed()) await tmp.close().catch(() => {});
  }
}
// Pastikan status login sebelum memvonis belum login / melewati
// makro. Halaman diberi waktu stabil dan dicek berulang ~40 detik:
// sesi cookie yang masih dipulihkan, consent banner, dan proxy lambat
// tidak boleh jadi vonis "belum login". Hasil:
//  - 'logged-in'  : tanda login terdeteksi, makro boleh jalan
//  - 'logged-out' : belum login tegas berulang (cookie kedaluwarsa)
//  - 'unknown'    : belum bisa dipastikan, watcher cek lagi berkala
// Reload sekali hanya bila halaman kosong/tidak dikenal; halaman
// login/captcha yang sedang diisi user tidak pernah diganggu.
async function confirmSpotifyLogin(page, id, opts = {}) {
  const startedAt = Date.now();
  const deadline = startedAt + (opts.timeoutMs || 60000);
  let outHits = 0, outSince = 0, reloaded = false, last = null, validated = false;
  // Validasi halaman akun (bukti nyata) sekali per konfirmasi: DOM
  // campur/tidak pasti berkepanjangan, atau sebelum vonis belum
  // login. true/false menyelesaikan, null = lanjut cek berulang.
  const validateOnce = async () => {
    if (validated) return null;
    validated = true;
    if (opts.note) macroPlayNote(id, 'retrying', 'Memvalidasi akun Spotify (cek halaman profil/Liked Songs)…', '');
    const v = await validateSpotifyAccount(page, id);
    if (v === true) {
      noteSpotifyLogin(id, true);
      const st = macroStateOf(id); st.loginOutHits = 0; st.loginOutSince = 0;
      return { status: 'logged-in', state: last, validated: true };
    }
    if (v === false) {
      noteSpotifyLoggedOutConfirmed(id);
      return { status: 'logged-out', state: last, validated: true };
    }
    return null;
  };
  const alive = () => !macroForceStopped && running.has(id) && !page.isClosed();
  while (Date.now() < deadline) {
    if (!alive()) return { status: 'unknown', state: last, aborted: true };
    await dismissSpotifyOverlays(page);
    const state = await spotifyPageState(page);
    last = state;
    if (state.loggedIn === true) {
      noteSpotifyLoginFromState(id, state);
      return { status: 'logged-in', state };
    }
    if (state.loggedIn === false) {
      if (!outSince) outSince = Date.now();
      outHits++;
      const span = Date.now() - outSince;
      if ((outHits >= 3 && span >= 20000) || (state.onAccountsPage && outHits >= 2 && span >= 8000)) {
        // Sebelum vonis belum login: validasi halaman akun dulu.
        // Halaman login accounts yang tegas tidak perlu tab tambahan.
        if (!state.onAccountsPage) {
          const v = await validateOnce();
          if (v) return v;
          // Validasi belum pasti: jangan vonis, hasil akhir unknown
          // dan makro dicoba lagi otomatis (badge tetap ?).
          return { status: 'unknown', state: last };
        }
        noteSpotifyLoggedOutConfirmed(id);
        return { status: 'logged-out', state };
      }
    } else {
      outHits = 0; outSince = 0;
      // DOM campur/tidak pasti >16 detik: validasi halaman akun.
      if (!validated && Date.now() - startedAt >= 16000 && !state.onAccountsPage) {
        const v = await validateOnce();
        if (v) return v;
      }
      // Halaman kosong/tidak dikenal sesudah ~16 detik: reload sekali.
      if (!reloaded && !state.onAccountsPage && Date.now() > deadline - 24000
        && /open\.spotify\.com/i.test(page.url() || '')) {
        reloaded = true;
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
        await macroSleep(2500);
        continue;
      }
    }
    if (opts.note) {
      macroPlayNote(id, 'retrying', 'Memastikan status login Spotify…', '');
    }
    await macroSleep(4000);
  }
  return { status: 'unknown', state: last };
}
// Baca + observasi status play; bila bacaan pertama belum cukup untuk
// klik (paused/no-track baru 1x), tunggu lalu baca sekali lagi.
// Mengembalikan state ter-observasi (playing = ada bukti jalan).
async function readSpotifyPlayState(page, id) {
  const st = macroStateOf(id);
  let state = observeSpotifyPlayState(st, await spotifyPageState(page));
  const started = Date.now();
  while (!state.evidencePlaying && !state.canClickStart && !state.adPlaying
    && (state.verdict === 'paused' || state.verdict === 'no-track')
    && !state.inClickCooldown && !state.inToggleCooldown
    && !state.clickBudgetExhausted && Date.now() - started < 7000) {
    await macroSleep(1500);
    state = observeSpotifyPlayState(st, await spotifyPageState(page));
  }
  return state;
}
// Klik tombol play/pause bar bawah HANYA bila paused terkonfirmasi
// 2 bacaan, tidak ada bukti lagu jalan, dan tidak dalam cooldown.
// Klik dilakukan atomik di dalam halaman: label dicek ulang pada
// elemen yang sama sesaat sebelum klik, jadi label yang berubah
// jadi Pause di tengah jalan tidak ikut terklik (toggle).
async function clickSpotifyPlay(page, id) {
  if (!claimPlayClick(id)) return false;
  try { return await clickSpotifyPlayLocked(page, id); }
  finally { releasePlayClick(id); }
}
async function clickSpotifyPlayLocked(page, id) {
  await dismissSpotifyOverlays(page);
  const state = await readSpotifyPlayState(page, id);
  if (!state.canClickPlay || state.playDisabled) return false;
  try {
    const clickedStage = await macroStage(page.evaluate(() => {
      // Iklan: jangan sentuh play/pause sama sekali.
      const adEl = document.querySelector('[data-testid="ad-countdown"], [data-testid*="advertisement" i], [aria-label="Advertisement" i], [aria-label="Iklan" i]');
      const metaTitle = (navigator.mediaSession && navigator.mediaSession.metadata
        && navigator.mediaSession.metadata.title) || '';
      if (adEl || /^(advertisement|iklan|sponsored|disponsori)$/i.test(String(metaTitle).trim())) return false;
      let btn = document.querySelector('[data-testid="control-button-playpause"]');
      if (!btn) {
        const ppRe = /^(pause|jeda|pausa|pausar|pauze|pauzeren|anhalten|pausieren|mettre en pause|keskeyt|pauza|wstrzymaj|pozastavit|duraklat|play|putar|mainkan|wiedergabe|abspielen|lecture|lire|reproducir|spela|afspelen|riproduci|toista|odtwarzaj|přehrát|çal|tocar|reproduzir)\b/i;
        btn = [...document.querySelectorAll('[data-testid="now-playing-bar"] button[aria-label], footer button[aria-label]')]
          .find((b) => ppRe.test(String(b.getAttribute('aria-label') || b.title || '').trim())) || null;
      }
      if (!btn || btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
      const label = String(btn.getAttribute('aria-label') || btn.title || '');
      const ms = (navigator.mediaSession && navigator.mediaSession.playbackState) || 'none';
      if (ms === 'playing') return false;
      // Label HARUS tanda play. mediaSession paused saja tidak cukup:
      // tombol yang ketemu bisa tombol lain / label belum berubah.
      if (!/^(play|putar|mainkan|wiedergabe|abspielen|lecture|lire|reproducir|spela|afspelen|riproduci|toista|odtwarzaj|přehrát|çal|tocar|reproduzir)\b/i.test(label)) return false;
      btn.click();
      return true;
    }), 10000);
    const clicked = clickedStage.ok && clickedStage.value;
    if (clicked) noteMacroPlayClick(macroStateOf(id));
    return !!clicked;
  } catch (e) { return false; }
}
// Tombol Play utama halaman (header Lagu yang Disukai / action bar).
// Hanya bila paused/player-kosong terkonfirmasi 2 bacaan dan tidak
// ada bukti jalan — header play saat sudah playing bisa mem-pause /
// me-restart. Label Pause (bahasa apa pun) di elemen = tidak klik.
async function clickSpotifyHeaderPlay(page, id) {
  if (!claimPlayClick(id)) return false;
  try { return await clickSpotifyHeaderPlayLocked(page, id); }
  finally { releasePlayClick(id); }
}
async function clickSpotifyHeaderPlayLocked(page, id) {
  await dismissSpotifyOverlays(page);
  const state = await readSpotifyPlayState(page, id);
  if (!state.canClickStart) return false;
  try {
    const clickedStage = await macroStage(page.evaluate(() => {
      const adEl = document.querySelector('[data-testid="ad-countdown"], [data-testid*="advertisement" i], [aria-label="Advertisement" i], [aria-label="Iklan" i]');
      if (adEl) return false;
      const btn = document.querySelector('main [data-testid="action-bar-row"] button[data-testid="play-button"]')
        || document.querySelector('main button[data-testid="play-button"]');
      if (!btn || btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
      const label = String(btn.getAttribute('aria-label') || btn.title || '');
      const ms = (navigator.mediaSession && navigator.mediaSession.playbackState) || 'none';
      if (ms === 'playing') return false;
      if (/^(pause|jeda|pausa|pausar|pauze|pauzeren|anhalten|pausieren|mettre en pause|keskeyt|pauza|wstrzymaj|pozastavit|duraklat)\b/i.test(label)) return false;
      btn.click();
      return true;
    }), 10000);
    const clicked = clickedStage.ok && clickedStage.value;
    if (clicked) noteMacroPlayClick(macroStateOf(id));
    return !!clicked;
  } catch (e) { return false; }
}
// Play baris lagu pertama (fallback bila header play tidak mempan,
// mis. belum ada konteks putar sama sekali). Penjaga sama: hanya
// paused/player-kosong terkonfirmasi, label baris dicek atomik.
async function clickSpotifyFirstTrack(page, id) {
  if (!claimPlayClick(id)) return false;
  try { return await clickSpotifyFirstTrackLocked(page, id); }
  finally { releasePlayClick(id); }
}
async function clickSpotifyFirstTrackLocked(page, id) {
  await dismissSpotifyOverlays(page);
  const state = await readSpotifyPlayState(page, id);
  if (!state.canClickStart) return false;
  try {
    const row = page.locator('main [data-testid="tracklist-row"]').first();
    if (!(await row.count())) return false;
    await row.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
    await row.hover({ timeout: 3000 }).catch(() => {});
    await macroSleep(300);
    // Hover bisa memakan waktu; baca ulang sebelum klik.
    const again = observeSpotifyPlayState(macroStateOf(id), await spotifyPageState(page));
    if (again.evidencePlaying || again.adPlaying || again.inToggleCooldown || again.inClickCooldown || again.clickBudgetExhausted) return false;
    const clickedStage = await macroStage(page.evaluate(() => {
      const adEl = document.querySelector('[data-testid="ad-countdown"], [data-testid*="advertisement" i], [aria-label="Advertisement" i], [aria-label="Iklan" i]');
      if (adEl) return false;
      const row = document.querySelector('main [data-testid="tracklist-row"]');
      if (!row) return false;
      const ms = (navigator.mediaSession && navigator.mediaSession.playbackState) || 'none';
      if (ms === 'playing') return false;
      for (const el of row.querySelectorAll('button')) {
        const label = String(el.getAttribute('aria-label') || '');
        if (/^(pause|jeda|pausa|pausar|pauze|pauzeren|anhalten|pausieren|mettre en pause|keskeyt|pauza|wstrzymaj|pozastavit|duraklat)\b/i.test(label)) return false;
        if (/^(play|putar|mainkan|wiedergabe|abspielen|lecture|lire|reproducir|spela|afspelen|riproduci|toista|odtwarzaj|přehrát|çal|tocar|reproduzir)\b/i.test(label)) {
          el.click(); return true;
        }
      }
      return false;
    }), 10000);
    const clicked = clickedStage.ok && clickedStage.value;
    if (clicked) noteMacroPlayClick(macroStateOf(id));
    return !!clicked;
  } catch (e) { return false; }
}
// Status Shuffle & Repeat dari tombol player. Repeat itu 3-state:
// label tombol menunjukkan aksi BERIKUTNYA — "Enable repeat" = kini
// OFF, "Enable repeat one" = kini repeat ALL, "Disable repeat" =
// kini repeat ONE. Padanan Indonesia: Aktifkan ulangi / Aktifkan
// ulangi satu / Nonaktifkan ulangi. aria-checked/aria-pressed +
// badge "1" dipakai sebagai sinyal tambahan.
//
// Shuffle juga 3-state bila Smart Shuffle tersedia di akun:
// off -> shuffle biasa -> smart shuffle -> off. Label = aksi
// berikutnya, jadi:
//   "Enable shuffle"        = kini OFF
//   "Enable Smart Shuffle"  = kini shuffle BIASA ON (klik lagi = smart!)
//   "Disable Smart Shuffle" = kini SMART ON
//   "Disable shuffle"       = kini shuffle biasa ON (tanpa smart)
// Target makro: shuffle biasa ON, BUKAN smart. Parser di bawah
// membedakan smart dulu sebelum kata shuffle/acak biasa, supaya
// "Disable Smart Shuffle" tidak terbaca shuffle biasa. Fungsi ini
// murni (tanpa closure) agar bisa dikirim ke page.evaluate dan dites.
const parseShuffleState = (label, checked, pressed, activeClass, activeColor) => {
  const text = String(label || '').trim().toLowerCase();
  const smart = /smart|pintar|intelligent|inteligente|intelligente/.test(text);
  // Label = aksi berikutnya (enable/disable) di banyak bahasa,
  // termasuk bentuk "turn shuffle off", "shuffle enabled", DE/FR/SE.
  const disableVerb = /^(disable|turn off|nonaktifkan|matikan|hentikan|deaktivieren|ausschalten|désactiver|desactiver|stäng av|stang av|desactivar|disattiva|uitschakelen)\b/.test(text)
    || /\b(turn|switch|set)\b.*\boff\b/.test(text) || /\boff$/.test(text) && /shuffle|acak/.test(text);
  const enableVerb = /^(enable|turn on|aktifkan|hidupkan|nyalakan|aktivieren|einschalten|activer|slå på|sla pa|activar|attiva|inschakelen)\b/.test(text)
    || /\b(turn|switch|set)\b.*\bon\b/.test(text);
  const enabledWord = /\b(enabled|is on|aktif|aktiviert|activé|active|på|encendido|attivo|aan)\b/.test(text) && !enableVerb;
  const active = checked === 'true' || pressed === 'true' || !!activeClass || !!activeColor;
  const inactive = checked === 'false' || pressed === 'false';
  // Sinyal bertentangan (label bilang disable tapi aria bilang mati,
  // dsb) = ragu -> unknown, makro tidak boleh klik.
  if (disableVerb && inactive && !active) return 'unknown';
  if (enableVerb && active && !smart) return 'unknown';
  if (disableVerb) return smart ? 'smart' : 'on';
  if (enableVerb) return smart ? 'on' : 'off';
  if (enabledWord || active) return smart ? 'smart' : 'on';
  if (inactive) return 'off';
  return 'unknown';
};
// Repeat 3-state, label = aksi berikutnya: "Enable repeat" = OFF,
// "Enable repeat one" = ALL, "Disable repeat" = ONE. Bentuk polos
// "Repeat"/"Repeat one" + aria-pressed/warna hijau/badge 1 dibaca
// dari sinyal aktifnya. Ragu/bertentangan = unknown (jangan klik).
const parseRepeatState = (label, checked, pressed, activeClass, textContent, activeColor) => {
  const text = String(label || '').trim().toLowerCase();
  const oneWord = /repeat one|ulangi satu|ulangi lagu ini|einen titel wiederholen|titel wiederholen|répéter (le|un) titre|repeter (le|un) titre|upprepa (en|låten)|repetir una|ripeti (uno|brano)/.test(text);
  const allWord = /repeat all|ulangi semua|alle wiederholen|répéter tout|upprepa alla|repetir todo/.test(text);
  const disableVerb = /^(disable|turn off|nonaktifkan|matikan|hentikan|deaktivieren|ausschalten|désactiver|desactiver|stäng av|stang av|desactivar|disattiva|uitschakelen)\b/.test(text)
    || /\b(turn|switch|set)\b.*\boff\b/.test(text);
  const enableVerb = /^(enable|turn on|aktifkan|hidupkan|nyalakan|aktivieren|einschalten|activer|slå på|sla pa|activar|attiva|inschakelen)\b/.test(text)
    || /\b(turn|switch|set)\b.*\bon\b/.test(text);
  const active = checked === 'true' || pressed === 'true' || !!activeClass || !!activeColor;
  const inactive = checked === 'false' || pressed === 'false';
  const badgeOne = String(textContent || '').trim() === '1';
  if (disableVerb && inactive && !active) return 'unknown';
  if (disableVerb) return 'one';
  if (enableVerb && oneWord) return 'all';
  if (enableVerb && allWord) return 'one';
  if (enableVerb) return active ? 'unknown' : 'off';
  if (badgeOne && active) return 'one';
  if (oneWord && active) return 'one';
  if (allWord && active) return 'all';
  if (active) return badgeOne ? 'one' : 'all';
  if (inactive) return 'off';
  return 'unknown';
};
async function spotifyPlaybackModes(page) {
  try {
    const stg = await macroStage(page.evaluate((srcs) => {
      const parseShuffle = eval('(' + srcs.shuffle + ')');
      const parseRepeat = eval('(' + srcs.repeat + ')');
      const find = (testid, re) => document.querySelector(`[data-testid="${testid}"]`)
        || [...document.querySelectorAll('footer button, [data-testid="now-playing-bar"] button')]
          .find((b) => re.test(String(b.getAttribute('aria-label') || '')));
      const info = (btn) => btn ? {
        label: String(btn.getAttribute('aria-label') || btn.title || '').trim(),
        checked: btn.getAttribute('aria-checked'),
        pressed: btn.getAttribute('aria-pressed'),
        activeClass: /(^|\s)(active|is-active)(\s|$)/i.test(String(btn.className || '')),
        activeColor: (() => { try {
          const c = getComputedStyle(btn).color || '';
          const svg = btn.querySelector('svg');
          const f = svg ? (getComputedStyle(svg).fill || '') : '';
          return /rgb\(\s*(29|30)\s*,\s*(185|215)\s*,\s*(84|96)\s*\)/.test(c + ' ' + f);
        } catch (e) { return false; } })(),
        text: String(btn.textContent || '').trim(),
        disabled: !!(btn.disabled || btn.getAttribute('aria-disabled') === 'true'),
      } : null;
      const sh = info(find('control-button-shuffle', /shuffle|acak/i));
      const rp = info(find('control-button-repeat', /repeat|ulangi|loop/i));
      const shuffle = sh ? parseShuffle(sh.label, sh.checked, sh.pressed, sh.activeClass, sh.activeColor) : 'unknown';
      const repeat = rp ? parseRepeat(rp.label, rp.checked, rp.pressed, rp.activeClass, rp.text, rp.activeColor) : 'unknown';
      return { shuffle, repeat, shuffleFound: !!sh, repeatFound: !!rp,
        shuffleLabel: sh ? sh.label : '', repeatLabel: rp ? rp.label : '',
        shuffleDisabled: !!(sh && sh.disabled), repeatDisabled: !!(rp && rp.disabled) };
    }, { shuffle: parseShuffleState.toString(), repeat: parseRepeatState.toString() }), 10000, { readOnly: true });
    if (!stg.ok) throw new Error('cek shuffle timeout');
    return stg.value;
  } catch (e) {
    return { shuffle: 'unknown', repeat: 'unknown', shuffleFound: false, repeatFound: false, shuffleDisabled: false, repeatDisabled: false };
  }
}
async function clickSpotifyModeButton(page, kind) {
  if (macroForceStopped) return false;
  const testid = kind === 'shuffle' ? 'control-button-shuffle' : 'control-button-repeat';
  try {
    const loc = page.locator(`button[data-testid="${testid}"]`).first();
    if (await loc.count()) { await loc.click({ timeout: 3000 }); return true; }
  } catch (e) {}
  try {
    const stg = await macroStage(page.evaluate((k) => {
      const re = k === 'shuffle' ? /shuffle|acak/i : /repeat|ulangi|loop/i;
      const btn = [...document.querySelectorAll('footer button, [data-testid="now-playing-bar"] button')]
        .find((b) => re.test(String(b.getAttribute('aria-label') || '')));
      if (btn) { btn.click(); return true; }
      return false;
    }, kind), 10000);
    return stg.ok && !!stg.value;
  } catch (e) { return false; }
}
// Iklan ditunggu sampai selesai tanpa klik apa pun (cara manual
// user). Timeout = lanjut tahap berikut, tidak nyangkut selamanya.
async function waitOutSpotifyAd(page, id, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  let noted = false;
  while (Date.now() < deadline && !macroForceStopped && running.has(id) && !page.isClosed()) {
    const state = await spotifyPageState(page);
    if (!state.adPlaying) return true;
    if (!noted) { noted = true; macroPlayNote(id, 'retrying', 'Penjaga: iklan jalan, ditunggu selesai…', ''); }
    await macroSleep(2000);
  }
  return false;
}
// Banner penawaran: hanya tombol tutup/X-nya yang diklik, isi
// banner (Premium/Upgrade/coba gratis dll) tidak pernah disentuh.
async function dismissOfferBanner(page) {
  if (macroForceStopped) return false;
  try {
    const stg = await macroStage(page.evaluate(() => {
      const closeRe = /^(close|tutup|dismiss|not now|nanti saja|maybe later|no thanks|tidak, terima kasih|schließen|fermer|stäng|cerrar|chiudi|sluiten)$/i;
      const scopes = [...document.querySelectorAll(
        '[role="dialog"], [aria-modal="true"], [data-testid*="modal" i], '
        + '[data-testid*="banner" i], [data-testid*="upsell" i], [data-testid*="premium" i]')];
      for (const scope of scopes) {
        const r = scope.getClientRects && scope.getClientRects();
        if (!r || !r.length) continue;
        for (const el of scope.querySelectorAll('button, [role="button"]')) {
          const t = String(el.getAttribute('aria-label') || el.textContent || '')
            .replace(/\s+/g, ' ').trim();
          if (closeRe.test(t)) { el.click(); return true; }
        }
      }
      return false;
    }), 8000);
    return !!(stg.ok && stg.value);
  } catch (e) { return false; }
}
// Putar di halaman artis (tahap cara manual user). Label Pause =
// sudah jalan dari artis, tidak diklik (anti toggle).
async function clickSpotifyArtistPlay(page, id) {
  if (!claimPlayClick(id)) return false;
  try {
    const stg = await macroStage(page.evaluate(() => {
      if (!/\/artist\//.test(location.pathname)) return 'not-artist';
      const pauseRe = /^(pause|jeda|pausa|pausar|pauze|anhalten|pausieren|mettre en pause|keskeyt|pauza|wstrzymaj|pozastavit|duraklat)\b/i;
      const playRe = /^(play|putar|mainkan|wiedergabe|abspielen|lecture|lire|reproducir|spela|afspelen|riproduci|toista|odtwarzaj|přehrát|çal|tocar|reproduzir)\b/i;
      const header = document.querySelector('main [data-testid="action-bar-row"] button[data-testid="play-button"]')
        || document.querySelector('main button[data-testid="play-button"]');
      if (!header || header.disabled || header.getAttribute('aria-disabled') === 'true') return 'none';
      const label = String(header.getAttribute('aria-label') || header.title || '');
      if (pauseRe.test(label)) return 'already';
      if (playRe.test(label) || !label) { header.click(); return 'clicked'; }
      return 'none';
    }), 10000);
    const v = stg.ok ? stg.value : 'none';
    if (v === 'clicked') noteMacroPlayClick(macroStateOf(id));
    return v === 'clicked' || v === 'already';
  } catch (e) { return false; } finally { releasePlayClick(id); }
}
// Klik Liked Songs di nav (cara manual), fallback navigasi langsung.
async function gotoLikedSongs(page) {
  try {
    const stg = await macroStage(page.evaluate(() => {
      const a = [...document.querySelectorAll('a[href*="/collection/tracks"]')]
        .find((el) => !el.closest('footer, [data-testid="now-playing-bar"]'));
      if (a) { a.click(); return true; }
      return false;
    }), 8000);
    if (stg.ok && stg.value) {
      await macroSleep(1600);
      if (/\/collection\/tracks\b/i.test(new URL(page.url()).pathname)) return true;
    }
  } catch (e) {}
  await spotifyGoto(page, 'https://open.spotify.com/collection/tracks').catch(() => {});
  return /\/collection\/tracks\b/i.test(page.url() || '');
}
// Play dari Liked Songs: tombol play header dulu; terhalang banner /
// tidak bisa diklik = klik lagu barisan ke-2 (cara manual user).
// Label Pause di header = konteks Liked Songs sudah jalan, jangan
// klik (anti toggle). Tanpa tombol Next sama sekali.
async function clickSpotifyLikedContextPlay(page, id, cfg) {
  await waitOutSpotifyAd(page, id);
  await dismissOfferBanner(page);
  if (!claimPlayClick(id)) return false;
  try {
    const stg = await macroStage(page.evaluate(() => {
      if (!/\/collection\/tracks\b/i.test(location.pathname)) return 'not-liked';
      const pauseRe = /^(pause|jeda|pausa|pausar|pauze|anhalten|pausieren|mettre en pause|keskeyt|pauza|wstrzymaj|pozastavit|duraklat)\b/i;
      const playRe = /^(play|putar|mainkan|wiedergabe|abspielen|lecture|lire|reproducir|spela|afspelen|riproduci|toista|odtwarzaj|přehrát|çal|tocar|reproduzir)\b/i;
      const header = document.querySelector('main [data-testid="action-bar-row"] button[data-testid="play-button"]')
        || document.querySelector('main button[data-testid="play-button"]');
      if (header && !header.disabled && header.getAttribute('aria-disabled') !== 'true') {
        const label = String(header.getAttribute('aria-label') || header.title || '');
        if (pauseRe.test(label)) return 'already';
        // Terhalang banner/elemen lain di titik tengah tombol?
        const r = header.getBoundingClientRect();
        const top = (r.width && r.height)
          ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
        const covered = !!(top && top !== header && !header.contains(top));
        if (!covered && (playRe.test(label) || !label)) { header.click(); return 'header'; }
      }
      // Fallback barisan ke-2 (barisan pertama bisa lagu yang sama /
      // ikut terhalang banner di atas daftar).
      const rows = [...document.querySelectorAll('main [data-testid="tracklist-row"]')];
      const row = rows[1] || rows[0];
      if (!row) return 'none';
      for (const el of row.querySelectorAll('button')) {
        const label = String(el.getAttribute('aria-label') || '');
        if (pauseRe.test(label)) return 'already';
        if (playRe.test(label)) { el.click(); return 'row2'; }
      }
      row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
      row.click();
      return 'row2';
    }), 10000);
    const v = stg.ok ? stg.value : 'none';
    if (v === 'header' || v === 'row2') noteMacroPlayClick(macroStateOf(id));
    return v === 'header' || v === 'row2' || v === 'already';
  } catch (e) { return false; } finally { releasePlayClick(id); }
}
// Tarik kembali keluar jalur, persis cara manual user: klik artis
// (artis lagu yang sedang jalan, jika tidak artis pertama daftar)
// -> putar di artis -> klik Liked Songs -> putar dari sana. Iklan
// ditunggu, banner hanya ditutup X-nya, play terhalang = barisan
// ke-2, tanpa Next. Verifikasi akhir: konteks Liked Songs + lagu
// dari daftar + shuffle biasa + repeat all. Gagal = ulangi terbatas
// (2 siklus), cooldown pendek agar looping tidak mati kelamaan.
async function pullBackToLikedSongs(page, id, profile, cfg, opts = {}) {
  const st = macroStateOf(id);
  st.contextPullCooldownUntil = Date.now() + CONTEXT_PULL_COOLDOWN_MS;
  st.contextOutsideKey = ''; st.contextOutsideHits = 0; st.contextOutsideSince = 0;
  const artist = opts.artistName || (cfg.artists || [])[0] || '';
  let verified = false, modes = null, lastState = null;
  for (let cycle = 0; cycle < 2 && running.has(id) && !page.isClosed(); cycle++) {
    if (cycle) await macroSleep(2500);
    await waitOutSpotifyAd(page, id);
    await dismissOfferBanner(page);
    // 1) Ke artis lalu putar di sana. Gagal = lanjut Liked Songs.
    if (artist || opts.artistHref) {
      macroPlayNote(id, 'retrying', `Penjaga: keluar jalur, ke artis${artist ? ` "${artist}"` : ''} dulu…`, '');
      let onArtist = false;
      if (opts.artistHref && /\/artist\//.test(opts.artistHref)) {
        await spotifyGoto(page, opts.artistHref, 30000).catch(() => {});
        onArtist = /\/artist\//.test(page.url() || '');
      }
      if (!onArtist && artist) {
        const openStage = await macroStage(spotifyOpenArtist(page, artist, 30000), 35000);
        onArtist = !!(openStage.ok && openStage.value === 'ok');
        if (!onArtist) console.log(`[makro] profil "${profile.name}": Penjaga gagal buka artis "${artist}", lanjut Liked Songs.`);
      }
      if (onArtist) {
        await waitOutSpotifyAd(page, id);
        await dismissOfferBanner(page);
        await clickSpotifyArtistPlay(page, id).catch(() => false);
        await macroSleep(1800);
        await waitOutSpotifyAd(page, id);
      }
    }
    // 2) Klik Liked Songs lagi, putar dari sana.
    macroPlayNote(id, 'retrying', 'Penjaga: menarik kembali ke Liked Songs…', '');
    await gotoLikedSongs(page).catch(() => false);
    await waitOutSpotifyAd(page, id);
    await dismissOfferBanner(page);
    await clickSpotifyLikedContextPlay(page, id, cfg).catch(() => false);
    await macroSleep(2500);
    await waitOutSpotifyAd(page, id);
    // 3) Verifikasi konteks + lagu + mode.
    lastState = observeSpotifyPlayState(st, await spotifyPageState(page));
    modes = await ensureShuffleLoop(page, id, profile.name)
      .catch(() => ({ ok: false, shuffle: 'error', repeat: 'error' }));
    if (!modes.ok && Date.now() >= (st.shuffleCooldownUntil || 0)) {
      await macroSleep(2000);
      modes = await ensureShuffleLoop(page, id, profile.name)
        .catch(() => modes);
    }
    lastState = observeSpotifyPlayState(st, await spotifyPageState(page));
    const inList = !cfg.likeSongs.length
      || trackInLikeList(cfg.likeSongs, lastState.currentTitle, lastState.currentArtists);
    verified = !!(lastState.evidencePlaying && lastState.contextKind === 'liked'
      && inList && modes.ok);
    if (verified) break;
  }
  st.shuffleEnsuredFor = (running.get(id) || {}).startedAt || 1;
  if (verified) {
    macroPlayNote(id, 'playing', 'Penjaga: sudah kembali ke Liked Songs, shuffle + looping ON.', '');
  } else {
    st.contextPullCooldownUntil = Date.now() + CONTEXT_PULL_FAIL_COOLDOWN_MS;
    macroPlayNote(id, 'retrying',
      'Penjaga: belum berhasil menarik ke Liked Songs, dicoba lagi sesudah jeda singkat.', '');
  }
  console.log(`[makro] profil "${profile.name}": Penjaga tarik ke Liked Songs -> verified=${verified}, konteks=${lastState ? lastState.contextKind : '?'}, shuffle=${modes ? modes.shuffle : '?'}, repeat=${modes ? modes.repeat : '?'}.`);
  return verified;
}
// Pastikan Shuffle BIASA aktif (bukan Smart Shuffle) dan Repeat =
// repeat ALL (looping konteks, bukan repeat one). Siklus tombol
// shuffle: off -> biasa -> smart -> off (urutan bisa beda), jadi
// tiap klik dibaca ulang: klik hanya bila state 'off' atau 'smart',
// berhenti begitu terbaca 'on' (biasa). Maks 4 klik shuffle; bila
// state tidak berubah sesudah klik atau tidak dikenal, berhenti
// (cooldown 60 dtk) agar tidak muter/klik berulang. Repeat: satu
// klik per putaran, berhenti di 'all'. Tombol tidak ketemu/status
// tak terbaca = catat saja, tidak menggagalkan play.
async function ensureShuffleLoop(page, id, profileName, opts = {}) {
  const st = macroStateOf(id);
  let modes = await spotifyPlaybackModes(page);
  const finish = () => {
    const ok = modes.shuffle === 'on' && modes.repeat === 'all';
    st.shuffleState = modes.shuffle; st.repeatState = modes.repeat;
    if (!ok) {
      console.log(`[makro] profil "${profileName}": shuffle=${modes.shuffle} (label "${modes.shuffleLabel || ''}") repeat=${modes.repeat} (tombol shuffle ${modes.shuffleFound ? 'ada' : 'tidak ketemu'}, repeat ${modes.repeatFound ? 'ada' : 'tidak ketemu'}); play tetap jalan.`);
    }
    return { ...modes, ok };
  };
  // Cooldown dihormati di semua jalur (ensure sesudah play + watcher):
  // selama cooldown tidak ada klik mode sama sekali.
  if (Date.now() < (st.shuffleCooldownUntil || 0)) return finish();
  // Sudah plain shuffle + repeat all: jangan klik apa pun.
  if (modes.shuffle === 'on' && modes.repeat === 'all') return finish();
  // Parser tidak jelas (shuffle ATAU repeat unknown): tidak klik
  // tebak, cooldown 60 dtk, coba baca lagi nanti.
  if (modes.shuffle === 'unknown' || modes.repeat === 'unknown') {
    if (!opts.prePlay) st.shuffleCooldownUntil = Date.now() + 60000;
    return finish();
  }
  let shuffleClicks = 0;
  for (let round = 0; round < 6; round++) {
    if (modes.shuffle === 'on' && modes.repeat === 'all') break;
    if (modes.shuffle === 'unknown' || modes.repeat === 'unknown') {
      if (!opts.prePlay) st.shuffleCooldownUntil = Date.now() + 60000;
      break;
    }
    let clicked = false;
    // Baca ulang sesaat sebelum klik: user bisa saja baru menyalakan
    // manual — sudah shuffle biasa + repeat all = jangan klik sama
    // sekali (klik berikutnya justru mematikan).
    modes = await spotifyPlaybackModes(page);
    if (modes.shuffle === 'on' && modes.repeat === 'all') break;
    if (modes.shuffle === 'unknown' || modes.repeat === 'unknown') {
      if (!opts.prePlay) st.shuffleCooldownUntil = Date.now() + 60000;
      break;
    }
    if ((modes.shuffle === 'off' || modes.shuffle === 'smart')
      && !modes.shuffleDisabled && shuffleClicks < 4) {
      const before = modes.shuffle;
      if (await clickSpotifyModeButton(page, 'shuffle')) {
        clicked = true; shuffleClicks++;
        st.lastModeClickAt = Date.now();
        await macroSleep(700);
        modes = await spotifyPlaybackModes(page);
        if (modes.shuffle === before) {
          // Klik tidak mengubah state: berhenti, jangan klik terus.
          if (!opts.prePlay) st.shuffleCooldownUntil = Date.now() + 60000;
          break;
        }
      }
    }
    if ((modes.repeat === 'off' || modes.repeat === 'one') && !modes.repeatDisabled
      && modes.shuffle !== 'unknown' && modes.repeat !== 'unknown') {
      const freshModes = await spotifyPlaybackModes(page);
      if (freshModes.repeat === 'all' || freshModes.repeat === 'unknown') { modes = freshModes; break; }
      modes = freshModes;
      const beforeRepeat = modes.repeat;
      if (await clickSpotifyModeButton(page, 'repeat')) {
        clicked = true;
        st.lastModeClickAt = Date.now();
        await macroSleep(700);
        modes = await spotifyPlaybackModes(page);
        if (modes.repeat === beforeRepeat) {
          if (!opts.prePlay) st.shuffleCooldownUntil = Date.now() + 60000;
          break;
        }
      }
    }
    if (!clicked) break;
  }
  return finish();
}
const macroPlayNote = (id, playStatus, action, error) => {
  if (playStatus === 'logged-out') noteSpotifyLogin(id, false);
  else if (playStatus === 'playing') noteSpotifyLogin(id, true);
  const st = macroStateOf(id);
  st.playStatus = playStatus;
  st.playing = playStatus === 'playing' ? true : (playStatus === 'failed' || playStatus === 'logged-out' ? false : st.playing);
  macroNote(id, action, error);
};
const normNameKey = (v) => String(v || '').toLowerCase().normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
async function spotifyGoto(page, url, timeoutMs = 45000) {
  if (macroForceStopped) throw macroForceStopError();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: Math.max(3000, timeoutMs) });
  await macroSleep(1600);
  await dismissSpotifyOverlays(page);
}
// Cari artis di Spotify Web dan buka halaman artisnya. Rute pencarian
// khusus artis dulu, fallback pencarian umum. Kartu hasil dipilih yang
// namanya paling cocok (sama persis > mengandung), bukan asal klik
// hasil pertama bila ada artis lain yang mirip.
async function spotifyOpenArtist(page, artist, budgetMs = 45000) {
  const deadline = Date.now() + budgetMs;
  const left = () => deadline - Date.now();
  const wanted = normNameKey(artist);
  const routes = [
    'https://open.spotify.com/search/' + encodeURIComponent(artist) + '/artists',
    'https://open.spotify.com/search/' + encodeURIComponent(artist),
  ];
  for (const url of routes) {
    if (left() <= 3000) return 'timeout';
    await spotifyGoto(page, url, left());
    if (left() <= 0) return 'timeout';
    const state = await spotifyPageState(page);
    if (state.loggedOut) return 'logged-out';
    let href = '';
    for (let attempt = 0; attempt < 4 && !href; attempt++) {
      if (left() <= 0) return 'timeout';
      if (attempt) await macroSleep(1500);
      const hrefStage = await macroStage(page.evaluate((w) => {
        const norm = (v) => String(v || '').toLowerCase().normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
        let best = '', bestScore = 0;
        for (const a of document.querySelectorAll('main a[href*="/artist/"]')) {
          const text = norm(a.textContent);
          if (!text) continue;
          const score = text === w ? 3 : (text.startsWith(w) || w.startsWith(text)) ? 2
            : (text.includes(w) || w.includes(text)) ? 1 : 0;
          if (score > bestScore) { bestScore = score; best = a.href; }
        }
        return bestScore ? best : '';
      }, wanted), Math.min(8000, Math.max(1000, left())));
      href = hrefStage.ok ? hrefStage.value : '';
    }
    if (href) {
      if (left() <= 3000) return 'timeout';
      await spotifyGoto(page, href, left());
      if (/\/artist\//.test(new URL(page.url()).pathname)) return 'ok';
    }
  }
  return left() <= 0 ? 'timeout' : 'not-found';
}
// Follow artis bila belum follow; tidak pernah unfollow. Tombol hanya
// diklik bila labelnya persis Follow/Ikuti (atau aria-pressed=false
// dengan label follow); label Following/Mengikuti = sudah follow.
async function spotifyFollowArtist(page, budgetMs = 20000) {
  const deadline = Date.now() + budgetMs;
  const probe = async (allowClick = true) => {
    const stage = await macroStage(page.evaluate((allowClick) => {
    const main = document.querySelector('main') || document;
    for (const btn of main.querySelectorAll('button')) {
      const label = String(btn.getAttribute('aria-label') || btn.textContent || '')
        .replace(/\s+/g, ' ').trim();
      if (/^(following|mengikuti|folge ich|suivi|följer|siguiendo|seguendo|volgend)$/i.test(label)) return 'already';
      if (/^(follow|ikuti|folgen|suivre|följ|seguir|segui|volgen)$/i.test(label)) {
        if (allowClick) { btn.click(); return 'clicked'; }
        return 'not-yet';
      }
    }
    return 'not-found';
    }, allowClick), Math.min(8000, Math.max(1000, deadline - Date.now())));
    return stage.ok ? stage.value : 'not-found';
  };
  for (let attempt = 0; attempt < 4; attempt++) {
    if (Date.now() >= deadline) return 'timeout';
    if (attempt) await macroSleep(1500);
    await dismissSpotifyOverlays(page);
    const r = await probe();
    if (r === 'already') return 'already';
    if (r === 'clicked') {
      await macroSleep(1200);
      const after = await probe(false); // verifikasi baca-saja, jangan klik lagi (unfollow)
      return after === 'already' ? 'followed' : 'followed-unverified';
    }
  }
  return 'not-found';
}
// Klasifikasi tombol simpan/like di satu baris lagu. Sudah tersimpan
// dikenali dari label Remove/Hapus, aria-pressed=true; tombol tambah
// dari label Add to Liked Songs / Save to Your Library dan padanan
// Indonesianya. Tombol generik "Add to playlist" sengaja tidak diklik
// (membuka menu playlist, bukan like).
const SPOTIFY_SAVED_RE = /(remove from (liked songs|your library)|hapus dari (lagu yang disukai|koleksi)|aus (lieblingssongs|deiner bibliothek) entfernen|retirer (des titres likés|de votre bibliothèque)|ta bort från (gillade låtar|ditt bibliotek)|eliminar de (tus me gusta|tu biblioteca))/i;
const SPOTIFY_ADD_RE = /(add to liked songs|save to your library|tambahkan ke lagu yang disukai|simpan ke koleksi|zu lieblingssongs hinzufügen|in deiner bibliothek speichern|ajouter aux titres likés|enregistrer dans votre bibliothèque|lägg till i gillade låtar|spara i ditt bibliotek|añadir a tus me gusta|guardar en tu biblioteca)/i;
async function spotifyRowLikeState(page, rowIndex, allowClick = true) {
  const stage = await macroStage(page.evaluate(({ idx, savedSrc, addSrc, allowClick }) => {
    const savedRe = new RegExp(savedSrc, 'i'), addRe = new RegExp(addSrc, 'i');
    const rows = document.querySelectorAll('main [data-testid="tracklist-row"]');
    const row = rows[idx];
    if (!row) return 'no-row';
    for (const btn of row.querySelectorAll('button')) {
      const label = String(btn.getAttribute('aria-label') || btn.title || '').trim();
      if (savedRe.test(label) || btn.getAttribute('aria-pressed') === 'true') return 'already';
      if (addRe.test(label)) { if (allowClick) btn.click(); return allowClick ? 'clicked' : 'not-saved'; }
    }
    return 'no-button';
  }, { idx: rowIndex, savedSrc: SPOTIFY_SAVED_RE.source, addSrc: SPOTIFY_ADD_RE.source, allowClick }), 8000);
  return stage.ok ? stage.value : 'no-button';
}
async function spotifyLikeViaMenu(page, rowIndex) {
  // Fallback: menu "..." baris lagu -> item Add to Liked Songs.
  try {
    const row = page.locator('main [data-testid="tracklist-row"]').nth(rowIndex);
    await row.hover({ timeout: 3000 }).catch(() => {});
    const more = row.locator('button[aria-label^="More options" i], button[aria-label^="Opsi lainnya" i], button[data-testid="more-button"]').first();
    if (!(await more.count())) return false;
    await more.click({ timeout: 3000, force: true });
    await macroSleep(700);
    const clicked = await page.evaluate(({ savedSrc, addSrc }) => {
      const savedRe = new RegExp(savedSrc, 'i'), addRe = new RegExp(addSrc, 'i');
      for (const item of document.querySelectorAll('[role="menuitem"], [role="menu"] button')) {
        const text = String(item.textContent || '').replace(/\s+/g, ' ').trim();
        if (savedRe.test(text)) return 'already';
        if (addRe.test(text)) { item.click(); return 'clicked'; }
      }
      return '';
    }, { savedSrc: SPOTIFY_SAVED_RE.source, addSrc: SPOTIFY_ADD_RE.source }).catch(() => '');
    if (!clicked) { await page.keyboard.press('Escape').catch(() => {}); return false; }
    return clicked;
  } catch (e) { return false; }
}
// Cari satu lagu spesifik di pencarian Spotify dan Like bila belum.
// Hasil track dipilih yang judulnya paling cocok (normalisasi huruf &
// tanda baca); bila input menyebut artis, baris yang artisnya tidak
// cocok dilewati. Tidak pernah unlike. Kembalikan:
// 'liked' | 'already' | 'not-found' | 'logged-out'
async function spotifyLikeSpecificSong(page, song, budgetMs = 60000) {
  const deadline = Date.now() + budgetMs;
  const left = () => deadline - Date.now();
  const query = song.artist ? `${song.title} ${song.artist}` : song.title;
  const routes = [
    'https://open.spotify.com/search/' + encodeURIComponent(query) + '/tracks',
    'https://open.spotify.com/search/' + encodeURIComponent(query),
  ];
  const wantedTitle = normNameKey(song.title);
  const wantedArtist = normNameKey(song.artist);
  for (const url of routes) {
    if (left() <= 3000) return 'timeout';
    await spotifyGoto(page, url, left());
    if (left() <= 0) return 'timeout';
    const state = await spotifyPageState(page);
    if (state.loggedOut && !state.hasPlayer) return 'logged-out';
    let rowIndex = -1;
    for (let attempt = 0; attempt < 4 && rowIndex < 0; attempt++) {
      if (left() <= 0) return 'timeout';
      if (attempt) await macroSleep(1500);
      const rowStage = await macroStage(page.evaluate(({ wt, wa }) => {
        const norm = (v) => String(v || '').toLowerCase().normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
        let best = -1, bestScore = 0;
        const rows = document.querySelectorAll('main [data-testid="tracklist-row"]');
        rows.forEach((row, idx) => {
          const titleEl = row.querySelector('a[href*="/track/"]');
          const title = norm(titleEl ? titleEl.textContent : '');
          if (!title) return;
          let score = title === wt ? 3 : (title.startsWith(wt) || wt.startsWith(title)) ? 2
            : (title.includes(wt) || wt.includes(title)) ? 1 : 0;
          if (!score) return;
          if (wa) {
            const artists = [...row.querySelectorAll('a[href*="/artist/"]')]
              .map((a) => norm(a.textContent)).filter(Boolean);
            const artistOk = artists.some((a) => a === wa || a.includes(wa) || wa.includes(a));
            if (artists.length && !artistOk) return; // judul sama, artis beda
            if (artistOk) score += 2;
          }
          if (score > bestScore) { bestScore = score; best = idx; }
        });
        return best;
      }, { wt: wantedTitle, wa: wantedArtist }), Math.min(8000, Math.max(1000, left())));
      rowIndex = rowStage.ok ? rowStage.value : -1;
    }
    if (rowIndex < 0) continue;
    const row = page.locator('main [data-testid="tracklist-row"]').nth(rowIndex);
    await row.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
    await row.hover({ timeout: 3000 }).catch(() => {});
    await macroSleep(300);
    let likeState = await spotifyRowLikeState(page, rowIndex);
    if (likeState === 'no-button') likeState = (await spotifyLikeViaMenu(page, rowIndex)) || 'no-button';
    if (likeState === 'already') return 'already';
    if (likeState === 'clicked') {
      // Verifikasi baca-saja: klik saja belum bukti masuk Liked Songs.
      for (let v = 0; v < 3; v++) {
        await macroSleep(800);
        if (await spotifyRowLikeState(page, rowIndex, false) === 'already') return 'liked';
      }
      return 'unverified';
    }
    return 'not-found'; // ketemu tapi tombol like tidak terbaca
  }
  return 'not-found';
}

// Baca isi Liked Songs (/collection/tracks) yang sebenarnya sebagai
// patokan kelengkapan daftar lagu perintah. Daftar Spotify memakai
// virtual scroll (baris di-recycle), jadi scroll bertahap sambil
// mengumpulkan judul+artis unik; berhenti begitu semua lagu perintah
// ketemu, tidak ada baris baru 3x beruntun, atau batas wajar tercapai
// (maks ~300 baris unik / 40 scroll — lagu perintah yang lebih dalam
// dari itu akan terdeteksi "sudah di-like" saat pencarian, jadi aman).
// Hasil: { ok:true, rows, empty } | { ok:false, reason }.
// "Kosong beneran" (heading Liked Songs tampil / teks kosong Spotify,
// tanpa baris) dibedakan dari gagal baca (belum login / halaman tidak
// termuat): gagal baca TIDAK boleh dianggap kosong.
async function spotifyReadLikedSongs(page, wanted) {
  await spotifyGoto(page, 'https://open.spotify.com/collection/tracks');
  const snapshot = async () => {
    const stage = await macroStage(page.evaluate(() => {
    const main = document.querySelector('main') || document;
    const rows = [...main.querySelectorAll('[data-testid="tracklist-row"]')].map((row) => {
      const titleEl = row.querySelector('a[href*="/track/"]');
      return {
        title: titleEl ? String(titleEl.textContent || '').replace(/\s+/g, ' ').trim() : '',
        artists: [...row.querySelectorAll('a[href*="/artist/"]')]
          .map((a) => String(a.textContent || '').replace(/\s+/g, ' ').trim()).filter(Boolean),
      };
    }).filter((r) => r.title);
    const text = String(main.innerText || '');
    const heading = /(liked songs|lagu yang disukai)/i.test(text.slice(0, 2000));
    const emptyText = /(songs you like will live here|find songs you like|lagu yang kamu sukai akan|temukan lagu yang kamu sukai|belum ada lagu)/i.test(text);
    return { rows, heading, emptyText, url: location.href };
    }), 10000);
    return stage.ok ? stage.value : null;
  };
  const collected = new Map();
  let readable = false, empty = false, staleScrolls = 0;
  for (let step = 0; step < 45; step++) {
    if (page.isClosed()) return { ok: false, reason: 'tab tertutup' };
    const state = await spotifyPageState(page);
    if (state.loggedOut && !state.hasPlayer) return { ok: false, reason: 'logged-out' };
    const snap = await snapshot();
    if (snap && /\/collection\/tracks/.test(snap.url)) {
      if (snap.rows.length || snap.heading || snap.emptyText) readable = true;
      empty = !snap.rows.length && (snap.heading || snap.emptyText);
      let added = 0;
      for (const row of snap.rows) {
        const key = normMatchKey(row.title) + '|' + row.artists.map(normMatchKey).join(',');
        if (!collected.has(key)) { collected.set(key, row); added++; }
      }
      if (readable) {
        const rows = [...collected.values()];
        if (!splitLikedSongs(wanted, rows).missing.length) {
          return { ok: true, rows, empty: false };
        }
        if (empty && !rows.length) return { ok: true, rows: [], empty: true };
        if (rows.length >= 300) return { ok: true, rows, empty: false };
        if (step > 0 && !added) {
          staleScrolls++;
          if (staleScrolls >= 3) return { ok: true, rows, empty: !rows.length };
        } else staleScrolls = 0;
      }
    }
    // Scroll wadah daftar (overlay scrollbars Spotify) / halaman.
    await macroStage(page.evaluate(() => {
      const row = document.querySelector('main [data-testid="tracklist-row"]:last-of-type');
      const scrollers = [
        document.querySelector('main [data-overlayscrollbars-viewport]'),
        document.querySelector('[data-overlayscrollbars-viewport]'),
        document.querySelector('main .os-viewport'),
        document.scrollingElement,
      ].filter(Boolean);
      let scrolled = false;
      for (const el of scrollers) {
        if (el.scrollHeight > el.clientHeight + 40) {
          el.scrollTop += Math.max(400, el.clientHeight * 0.9);
          scrolled = true;
        }
      }
      if (!scrolled && row) row.scrollIntoView({ block: 'end' });
      window.scrollBy(0, Math.max(400, window.innerHeight * 0.9));
    }), 8000);
    await macroSleep(readable ? 700 : 1500);
  }
  if (readable) return { ok: true, rows: [...collected.values()], empty: !collected.size };
  return { ok: false, reason: 'halaman Liked Songs tidak termuat' };
}
// Pastikan musik BENAR-BENAR play, tahan lambatnya RDP: coba sampai
// ~80 detik dengan jeda membesar, urutan klik header Lagu yang
// Disukai -> baris lagu pertama -> tombol play bar bawah, dan CEK
// ULANG keadaan sesudah tiap klik (tidak pernah klik toggle saat
// sudah playing, jadi tidak mem-pause). Player tidak muncul sama
// sekali >~25 detik = reload halaman sekali. Belum login terkonfirmasi
// dua kali beruntun = berhenti dengan status jelas, bukan retry abadi.
// opts: { liked (langsung ke Lagu yang Disukai), fallbackLiked (bila
// tidak ada lagu termuat / klik bar bawah gagal terus, pindah ke Lagu
// yang Disukai), prefix (teks status), profileName, shouldContinue }
async function ensureSpotifyPlaying(page, id, opts = {}) {
  const st = macroStateOf(id);
  // Satu perintah play aktif per profil: ensure kedua (watcher /
  // simpan / scan ulang / clean RAM / login yang rebutan) dibatalkan,
  // bukan jalan bersamaan lalu klik bergantian.
  if (st.ensurePlayActive) return 'busy';
  st.ensurePlayActive = true;
  try { return await ensureSpotifyPlayingLocked(page, id, opts); }
  finally { st.ensurePlayActive = false; }
}
async function ensureSpotifyPlayingLocked(page, id, opts = {}) {
  const st = macroStateOf(id);
  const prefix = opts.prefix || '';
  let deadline = Date.now() + 110000;
  let attempt = 0, loggedOutHits = 0, loggedOutSince = 0, reloaded = false, wentLiked = false;
  let lastReason = 'tombol play belum ketemu / halaman masih loading';
  let lastDiag = null, adExtended = false, likedEmptySince = 0;
  // Konteks negara: akun profil vs IP terbaca (dari cek proxy terakhir).
  const prof0 = load().find((x) => x.id === id) || {};
  const expectedCountry = profileCountryCode(prof0) || expectedProxyCountry(prof0);
  const seenCountry = (prof0.lastCheck && prof0.lastCheck.mismatch && prof0.lastCheck.mismatch.seen)
    || (prof0.lastCheck && prof0.lastCheck.ok && !prof0.lastCheck.direct && prof0.lastCheck.country) || '';
  const ipMismatch = !!(prof0.lastCheck && prof0.lastCheck.mismatch);
  const directForeign = !prof0.proxyServer && expectedCountry && expectedCountry !== 'ID';
  const diagCtx = (clicked) => ({ expectedCountry, seenCountry, ipMismatch, directForeign, clicked });
  const alive = () => running.has(id) && !page.isClosed()
    && (!opts.shouldContinue || opts.shouldContinue());
  await page.bringToFront().catch(() => {}); // tab fokus, tidak suspended
  // Sudah playing (tanda pause terbaca): selesai di sini. Simpan
  // makro / scan ulang / shuffle tidak boleh navigasi apalagi klik.
  const preState = observeSpotifyPlayState(st, await spotifyPageState(page));
  if (preState.evidencePlaying) {
    macroPlayNote(id, 'playing', prefix + 'Musik play terkonfirmasi.', '');
    return 'playing';
  }
  if (preState.adPlaying) {
    macroPlayNote(id, 'retrying', `${prefix}Iklan sedang jalan, makro tidak mengklik play/pause.`, '');
    // Lanjut loop di bawah: di sana iklan ditunggu, tidak diklik.
  }
  if (opts.liked) {
    await spotifyGoto(page, 'https://open.spotify.com/collection/tracks').catch(() => {});
    wentLiked = true;
  }
  while (Date.now() < deadline) {
    if (!alive()) return 'aborted';
    attempt++;
    await dismissSpotifyOverlays(page);
    let state = observeSpotifyPlayState(st, await spotifyPageState(page));
    st.playing = state.playing;
    if (state.evidencePlaying) {
      macroPlayNote(id, 'playing', prefix + 'Musik play terkonfirmasi.', '');
      return 'playing';
    }
    if (state.inToggleCooldown || state.clickBudgetExhausted) {
      macroPlayNote(id, 'retrying',
        `${prefix}Play/pause terdeteksi bolak-balik / klik tidak mempan, makro berhenti mengklik profil ini beberapa menit agar tidak oprek on-off. Tekan scan ulang Auto Play untuk mencoba lagi.`, '');
      return 'toggle-cooldown';
    }
    if (state.loggedOut) {
      // Vonis belum login hanya sesudah tanda tegas berulang dalam
      // rentang waktu, bukan satu-dua bacaan saat halaman loading.
      if (!loggedOutSince) loggedOutSince = Date.now();
      loggedOutHits++;
      lastReason = 'Spotify belum login (cookie kedaluwarsa / sesi habis)';
      const span = Date.now() - loggedOutSince;
      if ((loggedOutHits >= 3 && span >= 20000) || (state.onAccountsPage && loggedOutHits >= 2 && span >= 8000)) {
        noteSpotifyLoggedOutConfirmed(id);
        macroPlayNote(id, 'logged-out', prefix, 'Spotify belum login (cookie kedaluwarsa / sesi habis); makro dilewati. Login ulang di profil ini.');
        return 'logged-out';
      }
    } else { loggedOutHits = 0; loggedOutSince = 0; }
    // Diagnosa spesifik sebelum klik apa pun.
    lastDiag = classifySpotifyPlayBlock(state, diagCtx(false));
    if (lastDiag.code === 'ip-country-mismatch') {
      macroPlayNote(id, 'failed', prefix, lastDiag.message);
      console.log(`[makro] profil "${opts.profileName || id}": gagal play — ${lastDiag.message}`);
      return 'ip-mismatch';
    }
    if (state.adPlaying) {
      // Iklan jalan: jangan klik play, tunggu selesai. Batas waktu
      // diperpanjang sekali agar iklan 30-60 dtk tidak memakan jatah.
      if (!adExtended) { adExtended = true; deadline += 90000; }
      lastReason = lastDiag.message;
      macroPlayNote(id, 'retrying', `${prefix}Iklan sedang jalan, menunggu selesai lalu play…`, '');
      await macroSleep(5000);
      continue;
    }
    if (state.likedEmpty) {
      if (!likedEmptySince) likedEmptySince = Date.now();
      lastReason = lastDiag.message;
      if (Date.now() - likedEmptySince >= 10000) {
        macroPlayNote(id, 'failed', prefix, `Gagal play: ${lastDiag.message}.`);
        return 'not-playing';
      }
      await macroSleep(3000);
      continue;
    }
    likedEmptySince = 0;
    if (state.visibility === 'hidden') await page.bringToFront().catch(() => {});
    if (state.hasDialog) {
      lastReason = lastDiag.message;
      await dismissSpotifyOverlays(page);
      await macroSleep(800);
    }
    macroPlayNote(id, 'retrying',
      `${prefix}Mencoba play… (percobaan ${attempt})`, '');
    // Belum ada lagu termuat sama sekali (kasus "dibuka tidak play"):
    // tombol bar bawah kosong/disabled, non-pause lama diam saja.
    // Pindah ke Lagu yang Disukai dan play dari sana.
    const noTrack = !state.currentTitle && !state.paused;
    if (!wentLiked && opts.fallbackLiked && (noTrack || attempt >= 4)) {
      await spotifyGoto(page, 'https://open.spotify.com/collection/tracks').catch(() => {});
      wentLiked = true;
      state = observeSpotifyPlayState(st, await spotifyPageState(page));
      if (state.evidencePlaying) {
        macroPlayNote(id, 'playing', prefix + 'Musik play terkonfirmasi.', '');
        return 'playing';
      }
    }
    const onLiked = /\/collection\/tracks/.test(page.url() || '');
    const clickers = onLiked || wentLiked
      ? [clickSpotifyHeaderPlay, clickSpotifyFirstTrack, clickSpotifyPlay]
      : [clickSpotifyPlay, clickSpotifyHeaderPlay, clickSpotifyFirstTrack];
    let clickedAny = false;
    for (const clicker of clickers) {
      if (!alive()) return 'aborted';
      const before = observeSpotifyPlayState(st, await spotifyPageState(page));
      if (before.evidencePlaying) break;
      if (before.loggedOut) break;
      if (before.adPlaying || before.countryMismatchText) break; // ditangani diagnosa loop
      if (before.inToggleCooldown || before.inClickCooldown || before.clickBudgetExhausted) break;
      const clicked = await clicker(page, id).catch(() => false);
      if (!clicked) continue;
      clickedAny = true;
      // SATU klik per percobaan: sesudah klik tunggu status stabil
      // (cooldown), jangan lanjut klik tombol lain yang bisa toggle.
      await macroSleep(2500);
      const after = observeSpotifyPlayState(st, await spotifyPageState(page));
      st.playing = after.playing;
      if (after.evidencePlaying) {
        macroPlayNote(id, 'playing', prefix + 'Musik play terkonfirmasi.', '');
        return 'playing';
      }
      lastDiag = classifySpotifyPlayBlock(after, diagCtx(true));
      lastReason = lastDiag.message;
      if (lastDiag.fatal) {
        macroPlayNote(id, 'failed', prefix, lastDiag.message);
        console.log(`[makro] profil "${opts.profileName || id}": gagal play — ${lastDiag.message}`);
        return lastDiag.code === 'ip-country-mismatch' ? 'ip-mismatch' : 'not-playing';
      }
      break; // satu klik saja per percobaan
    }
    if (!clickedAny && !state.hasPlayer && !state.hasTrackRows) {
      lastDiag = classifySpotifyPlayBlock(state, diagCtx(false));
      lastReason = lastDiag.message;
      if (!reloaded && Date.now() > deadline - 55000) {
        reloaded = true;
        macroPlayNote(id, 'retrying', `${prefix}Player belum muncul, reload halaman Spotify sekali…`, '');
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
        await macroSleep(2000);
        continue;
      }
    }
    // Backoff membesar, total percobaan tetap di dalam ~80 detik.
    const cooldownWait = Math.max(0, (st.playClickCooldownUntil || 0) - Date.now());
    const waitMs = Math.max(Math.min(12000, 2000 + attempt * 1500), cooldownWait);
    if (Date.now() + waitMs >= deadline) break;
    await macroSleep(waitMs);
  }
  if (!alive()) return 'aborted';
  const endRaw = await spotifyPageState(page).catch(() => null);
  const end = endRaw ? observeSpotifyPlayState(st, endRaw) : null;
  if (end && end.evidencePlaying) {
    macroPlayNote(id, 'playing', prefix + 'Musik play terkonfirmasi.', '');
    return 'playing';
  }
  if (end && end.loggedIn === null) {
    // Status login tidak pasti (halaman tidak termuat / proxy
    // lambat): bukan vonis gagal permanen, watcher cek lagi.
    macroPlayNote(id, 'login-unknown', prefix,
      'Status login Spotify belum bisa dipastikan (halaman lambat / proxy). Akan dicek lagi otomatis.');
    return 'login-unknown';
  }
  if (end) {
    const endDiag = classifySpotifyPlayBlock(end, diagCtx(true));
    if (endDiag.code !== 'unknown' && endDiag.code !== 'clicked-not-playing') lastReason = endDiag.message;
  }
  macroPlayNote(id, 'failed', prefix,
    `Gagal play: ${lastReason}.`);
  console.log(`[makro] profil "${opts.profileName || id}": gagal play — ${lastReason}.`);
  return 'not-playing';
}
// Verifikasi akhir play: progress/posisi harus benar-benar bergerak
// (ikon speaker jalan), bukan cuma label Pause/judul tab. Baca dua
// kali berjarak ~3,5 dtk; iklan = belum terverifikasi (ditunggu
// jalur ensure/watcher, tidak diklik).
async function verifyPlayProgress(page, id) {
  const st = macroStateOf(id);
  const first = observeSpotifyPlayState(st, await spotifyPageState(page));
  if (first.adPlaying) return { verified: false, ad: true, state: first };
  if (!first.evidencePlaying) return { verified: false, ad: false, state: first };
  await macroSleep(3500);
  if (page.isClosed()) return { verified: false, ad: false, state: first };
  const second = observeSpotifyPlayState(st, await spotifyPageState(page));
  const p1 = parsePlaybackSeconds(first.positionText);
  const p2 = parsePlaybackSeconds(second.positionText);
  const moved = (p1 != null && p2 != null && p2 > p1)
    || (first.progress != null && second.progress != null && second.progress > first.progress);
  // Posisi tidak terbaca tapi mediaSession+label Pause konsisten =
  // terverifikasi; posisi terbaca tapi diam = buffering/stuck.
  const verified = moved || (p1 == null && p2 == null
    && first.progress == null && second.progress == null
    && second.evidencePlaying && second.mediaState === 'playing');
  return { verified, ad: !!second.adPlaying, state: second };
}
async function runSpotifyMacroInner(id, reason, opts = {}) {
  const st = macroStateOf(id);
  const profile = load().find((x) => x.id === id);
  const ctx = running.get(id);
  if (!profile || !ctx) return;
  const cfg = macroSettings(profile);
  if (!cfg.autoOn) return;
  const fromRam = reason === 'ram-refresh' || reason === 'ram-restart';
  const scanSig = macroScanSignature(cfg);
  const scanDone = !!(normMacroDone(profile.macroDone) && profile.macroDone.sig === scanSig);
  // Mode daftar lagu: patokannya isi Liked Songs sebenarnya, bukan
  // cuma ingatan aplikasi. Tiap jalan, Liked Songs dibaca dulu:
  // lengkap = langsung play tanpa scan like; kurang = lengkapi yang
  // belum ada saja; kosong = isi sesuai daftar perintah. State
  // persisten tetap dipakai untuk melewati follow artis bila
  // signature sama. Tanpa daftar lagu, ceklis Follow + Like hanya
  // follow artis (tidak ada like lagu teratas/top-N lagi).
  const listMode = cfg.likeSongs.length > 0;
  // Simpan setting / scan ulang manual = perintah eksplisit user:
  // jalankan sekarang juga di sesi berjalan, walau scan signature
  // sama sudah pernah tuntas (follow/like idempoten).
  const forceSettings = reason === 'settings' || reason === 'rescan';
  // Scan ulang per ceklis: 'auto-play' | 'follow-like' | 'shuffle'.
  let only = ['auto-play', 'follow-like', 'shuffle', 'penjaga', 'context'].includes(opts.only) ? opts.only : '';
  const followLikeContent = cfg.followLike && (cfg.artists.length > 0 || cfg.likeSongs.length > 0);
  // Play Aktivitas (Noah 2026-12-24): perjalanan satu profil
  // dituntaskan dulu — masuk Liked Songs, cek shuffle + loop
  // menyala atau tidak lalu nyalakan dua-duanya, klik play sampai
  // bunyi — baru profil berikutnya dibuka. Tanpa tahap follow/
  // like di perjalanan ini (itu tetap jalur Audit Makro/Start).
  const activityJourney = reason === 'activity';
  const wantArtistFlow = followLikeContent && !fromRam && !activityJourney
    && (!only || only === 'follow-like')
    && (forceSettings || listMode || !scanDone);
  const wantLikedPlay = (activityJourney || followLikeContent) && !fromRam && only !== 'shuffle' && only !== 'penjaga' && only !== 'context';
  // Auto Play yang memastikan play (termasuk sesudah clean RAM).
  // Ceklis Follow + Like / Shuffle saja juga butuh play saat mulai
  // (play dari Liked Songs / patokan tanda pause), kecuali habis
  // clean RAM: di sana hanya Auto Play yang menekan play.
  const shouldEnsurePlay = activityJourney ? true
    : (only === 'penjaga' || only === 'context') ? false
    : only === 'follow-like' ? cfg.autoPlay
    : only === 'shuffle' ? cfg.autoPlay
    : only === 'auto-play' ? cfg.autoPlay
    : fromRam ? cfg.autoPlay
    : (cfg.autoPlay || followLikeContent || cfg.shuffleLoop);
  // Hanya Penjaga yang ON: simpan/start langsung cek Penjaga,
  // tidak menunggu watcher.
  if (!only && cfg.penjaga && !wantArtistFlow && !wantLikedPlay && !shouldEnsurePlay) only = 'penjaga';
  if (!wantArtistFlow && !wantLikedPlay && !shouldEnsurePlay && only !== 'shuffle' && only !== 'penjaga' && only !== 'context') return;
  if (reason === 'settings') macroPlayNote(id, 'running', 'Makro menjalankan perintah setting baru…', '');
  if (reason === 'rescan') {
    const label = { 'auto-play': 'Auto Play', 'follow-like': 'Follow + Like list lagu', shuffle: 'Shuffle + Looping', penjaga: 'Penjaga' }[only] || 'makro';
    macroPlayNote(id, 'running', opts.guard === 'mode'
      ? 'Penjaga Shuffle + Looping: mengecek shuffle biasa + repeat all…'
      : `Scan ulang ${label} jalan…`, '');
  }
  try {
    let page = ctx.pages().find((pg) => SPOTIFY_URL_RE.test(pg.url() || ''));
    if (!page) {
      // Tab Spotify hasil restore dibuka berurutan; tunggu sebentar
      // sebelum membuka tab baru agar tidak dobel / salah tab.
      const expectSpotify = [...(profile.lastUrls || []), profile.startUrl || '']
        .some((u) => /open\.spotify\.com/i.test(String(u || '')));
      for (let i = 0; expectSpotify && i < 10 && !page; i++) {
        await macroSleep(800);
        page = ctx.pages().find((pg) => SPOTIFY_URL_RE.test(pg.url() || ''));
      }
    }
    if (!page) {
      page = await ctx.newPage();
      await page.goto('https://open.spotify.com/', { waitUntil: 'domcontentloaded', timeout: 45000 })
        .catch((e) => { throw new Error('Gagal membuka Spotify Web: ' + String(e.message || e).split('\n')[0]); });
      await macroSleep(1600);
    }
    const fresh = macroSettings(load().find((x) => x.id === id) || {});
    if (!fresh.autoOn) return;
    // Pastikan status login dulu (cek berulang ~40 detik) sebelum
    // memvonis belum login: sesi cookie bisa masih dipulihkan,
    // consent banner / proxy lambat bisa menutupi tanda login.
    let initial = observeSpotifyPlayState(st, await spotifyPageState(page));
    if (initial.loggedIn !== true && (wantArtistFlow || only || activityJourney)) {
      const conf = await confirmSpotifyLogin(page, id, { note: true });
      if (conf.aborted || !running.has(id) || page.isClosed()) return;
      initial = conf.state || initial;
      if (conf.status === 'logged-out' && (wantArtistFlow || only || activityJourney)) {
        st.loginSeen = false; st.loginStableSince = 0;
        if (reason === 'login') st.loginRetryAfter = Date.now() + 60000;
        macroPlayNote(id, 'logged-out', '', 'Spotify belum login (cookie kedaluwarsa / sesi habis); makro dilewati. Login ulang di profil ini.');
        console.log(`[makro] profil "${profile.name}": Spotify belum login terkonfirmasi, makro dilewati.`);
        return;
      }
      if (conf.status === 'unknown' && (wantArtistFlow || only || activityJourney)) {
        // Belum pasti: jangan vonis gagal. Watcher transisi login +
        // percobaan ulang terjadwal akan mengecek lagi berkala.
        st.loginSeen = false; st.loginStableSince = 0;
        macroPlayNote(id, 'login-unknown', '',
          'Status login Spotify belum bisa dipastikan (halaman lambat / proxy). Akan dicek lagi otomatis.');
        console.log(`[makro] profil "${profile.name}": status login belum pasti, dicek lagi nanti.`);
        scheduleSpotifyMacro(id, reason === 'login' ? 'login' : 'start', 60000);
        return;
      }
    }
    st.playing = initial.playing;
    if (initial.loggedIn === true) { st.loginSeen = true; noteSpotifyLoginFromState(id, initial); }
    if (activityJourney) {
      const pos = opts.activityTotal
        ? `Play Aktivitas ${opts.activityIndex || 1}/${opts.activityTotal}: ` : 'Play Aktivitas: ';
      // 1) Penjaga DETEKSI DULU (Noah 2026-12-24): lagunya keluar
      // dari Liked Songs (open.spotify.com/collection/tracks)
      // atau tidak, BARU tarik balik bila keluar. Bukan asal cek
      // di akhir sesudah play. Keluar = konteks putar bukan
      // /collection/tracks, atau lagu yang jalan tidak ada di
      // daftar like. Iklan ditunggu dulu, bukan vonis.
      if (initial.adPlaying) {
        await waitOutSpotifyAd(page, id);
        initial = observeSpotifyPlayState(st, await spotifyPageState(page));
        st.playing = initial.playing;
      }
      const detectOutside = (state) => {
        if (!state.currentTitle) return false;
        const inList = !cfg.likeSongs.length
          || trackInLikeList(cfg.likeSongs, state.currentTitle, state.currentArtists);
        return (state.contextKind !== 'liked' && state.contextKind !== 'unknown')
          || !inList;
      };
      let outside = detectOutside(initial);
      if (outside && initial.evidencePlaying) {
        // Konfirmasi bacaan kedua agar transisi lagu tidak salah
        // vonis, baru tarik balik.
        macroNote(id, pos + 'Penjaga deteksi: lagu diduga keluar dari Liked Songs, konfirmasi sekali lagi…', '');
        await macroSleep(3000);
        if (macroCancelRequested(id) || !running.has(id) || page.isClosed()) return;
        initial = observeSpotifyPlayState(st, await spotifyPageState(page));
        st.playing = initial.playing;
        outside = detectOutside(initial);
      }
      if (outside && initial.evidencePlaying) {
        // Keluar + sedang play: tarik balik lewat cara manual
        // Penjaga (artis -> Liked Songs -> play), jangan klik play
        // yang justru mem-pause lagu yang jalan.
        macroNote(id, pos + 'Penjaga deteksi: lagu KELUAR dari Liked Songs, tarik balik…', '');
        const pulled = await pullBackToLikedSongs(page, id, profile, cfg, {
          artistName: (initial.currentArtists || [])[0] || '',
          artistHref: initial.currentArtistHref || '',
        });
        st.auditRun = { ...(st.auditRun || {}), 'auto-play': !!pulled,
          ...(cfg.shuffleLoop ? { shuffle: !!pulled } : {}),
          ...(cfg.penjaga ? { penjaga: !!pulled } : {}) };
        if (!pulled && !macroCancelRequested(id)) {
          macroPlayNote(id, 'failed', pos,
            'Play Aktivitas: Penjaga belum berhasil menarik lagu kembali ke Liked Songs + shuffle/loop ON.');
        }
        return;
      }
      macroNote(id, pos + (initial.evidencePlaying
        ? 'Penjaga deteksi: lagu TIDAK keluar dari Liked Songs, dibiarkan play.'
        : outside
          ? 'Penjaga deteksi: lagu termuat di luar Liked Songs tapi belum play, masuk Liked Songs…'
          : 'Penjaga deteksi: belum ada lagu keluar dari Liked Songs, masuk Liked Songs…'), '');
      // Hasil audit Penjaga baru dicatat sesudah play terverifikasi
      // di tahap akhir, agar tidak ada lagi ⚠ Play tapi ✅ Penjaga.
      // 2) Masuk Liked Songs (sudah di sana + play = jangan navigasi).
      if (!(initial.evidencePlaying && initial.contextKind === 'liked')) {
        await gotoLikedSongs(page).catch(() => false);
        if (macroCancelRequested(id) || !running.has(id) || page.isClosed()) return;
        await waitOutSpotifyAd(page, id);
        await dismissOfferBanner(page);
      }
      // 3) Cek shuffle + loop menyala atau tidak, nyalakan
      // dua-duanya SEBELUM klik play (urutan Noah). Belum terbaca
      // sebelum play (belum ada lagu termuat) tidak mengunci
      // cooldown: sesudah play dicek lagi di tahap akhir.
      if (cfg.shuffleLoop) {
        macroNote(id, pos + 'cek Shuffle + Looping menyala atau tidak…', '');
        let modes = await ensureShuffleLoop(page, id, profile.name, { prePlay: true })
          .catch(() => ({ ok: false, shuffle: 'error', repeat: 'error' }));
        st.auditRun = { ...(st.auditRun || {}), shuffle: !!modes.ok };
        macroNote(id, pos + (modes.ok
          ? 'Shuffle ON, Looping (repeat all) ON, lanjut klik play…'
          : `Shuffle=${modes.shuffle}, Looping/repeat=${modes.repeat} belum ON sebelum play, klik play dulu lalu dicek lagi…`), '');
        if (macroCancelRequested(id) || !running.has(id) || page.isClosed()) return;
      }
      // 4) Klik play sampai bunyi: lanjut ke tahap ensure play +
      // verifikasi progress + cek ulang shuffle/loop di bawah.
      // Cek Penjaga di akhir hanya verifikasi, deteksinya sudah
      // di tahap 1 di atas.
      macroNote(id, pos + 'klik play Liked Songs sampai bunyi…', '');
    }
    if (only === 'penjaga' || only === 'context') {
      // Penjaga: vonis ulang di sini; sudah benar = jangan paksa.
      const freshCfg = macroSettings(load().find((x) => x.id === id) || {});
      if (!freshCfg.autoOn || !freshCfg.penjaga) return;
      if (initial.adPlaying) {
        await waitOutSpotifyAd(page, id);
        initial = observeSpotifyPlayState(st, await spotifyPageState(page));
      }
      if (!initial.evidencePlaying) {
        // Urutan audit (Noah 2026-12-24): Play sampai benar-benar
        // bunyi DULU, baru Penjaga divonis. Dulu Penjaga langsung
        // "selesai" walau musik belum play, jadi audit tampil
        // ⚠ Play tapi ✅ Penjaga. Sekarang: Auto Play ON = tekan
        // play + verifikasi progress dulu; tetap tidak bunyi =
        // Penjaga ⚠ juga, bukan ✅.
        if (!freshCfg.autoPlay) {
          st.auditRun = { ...(st.auditRun || {}), penjaga: false };
          macroPlayNote(id, 'failed', '',
            'Penjaga belum bisa dicek: musik belum play dan Auto Play OFF. Nyalakan Auto Play / tekan scan ulang Auto Play dulu.');
          return;
        }
        macroNote(id, 'Penjaga: Play dulu sampai bunyi, baru cek Penjaga…', '');
        let playedFirst = await ensureSpotifyPlaying(page, id, {
          liked: freshCfg.followLike, fallbackLiked: true, prefix: 'Penjaga: ',
          profileName: profile.name,
          shouldContinue: () => !macroCancelRequested(id)
            && macroSettings(load().find((x) => x.id === id) || {}).autoOn,
        }).catch(() => 'not-playing');
        if (playedFirst === 'playing') {
          const v = await verifyPlayProgress(page, id).catch(() => ({ verified: false, ad: false }));
          if (!v.verified && !v.ad) playedFirst = 'not-playing';
        }
        if (macroCancelRequested(id)) return;
        initial = observeSpotifyPlayState(st, await spotifyPageState(page));
        st.playing = initial.playing;
        if (playedFirst !== 'playing' || !initial.evidencePlaying) {
          st.auditRun = { ...(st.auditRun || {}), 'auto-play': false, penjaga: false };
          macroPlayNote(id, 'failed', '',
            'Penjaga belum dicek: Play belum bunyi (progress tidak bergerak). Watcher Auto Play tetap menjaga; tekan scan ulang Auto Play bila tetap diam.');
          return;
        }
        st.auditRun = { ...(st.auditRun || {}), 'auto-play': true };
        macroNote(id, 'Penjaga: Play sudah bunyi, lanjut cek konteks…', '');
      }
      const inList = !freshCfg.likeSongs.length
        || trackInLikeList(freshCfg.likeSongs, initial.currentTitle, initial.currentArtists);
      if (initial.contextKind === 'liked' && inList) {
        st.auditRun = { ...(st.auditRun || {}), penjaga: true };
        macroPlayNote(id, 'playing', 'Penjaga: konteks Liked Songs, dibiarkan.', '');
        return;
      }
      if (initial.contextKind === 'unknown' && inList && reason === 'context') {
        // Vonis watcher butuh konteks terbaca; scan manual Penjaga
        // (reason rescan/settings) tetap memeriksa dengan tarik-balik.
        // Konteks belum terbaca = belum ada vonis, audit Penjaga
        // tidak diubah (bukan ✅ baru).
        st.auditRun = { ...(st.auditRun || {}), penjaga: null };
        return;
      }
      const pulled = await pullBackToLikedSongs(page, id, profile, freshCfg, {
        artistName: (initial.currentArtists || [])[0] || '',
        artistHref: initial.currentArtistHref || '',
      });
      st.auditRun = { ...(st.auditRun || {}), penjaga: !!pulled };
      if (!pulled && !macroCancelRequested(id)) {
        macroPlayNote(id, 'failed', '', 'Penjaga: tarik balik ke Liked Songs belum terverifikasi.');
      }
      return;
    }
    let summary = '';
    if (wantArtistFlow) {
      let followed = 0, alreadyFollow = 0;
      const problems = [];
      let scanFatal = false; // gagal selain lagu spesifik tidak ketemu
      // Follow dilewati bila signature sudah tuntas;
      // mode daftar spesifik tetap lanjut verifikasi Liked Songs.
      for (const artist of ((scanDone && !forceSettings) ? [] : cfg.artists)) {
        if (!running.has(id) || page.isClosed()) return;
        if (macroCancelRequested(id) || !macroSettings(load().find((x) => x.id === id) || {}).autoOn) return;
        macroNote(id, `Makro tahap artis: mencari/membuka "${artist}" (maks 45 dtk, stuck = dilewati ke Liked Songs)…`, '');
        const openStage = await macroStage(spotifyOpenArtist(page, artist, 45000), 50000);
        const opened = openStage.ok ? openStage.value : 'error';
        if (!openStage.ok || opened === 'timeout') {
          scanFatal = true;
          macroNote(id, `Makro tahap artis: "${artist}" stuck/timeout, dilewati — lanjut Liked Songs/list lagu/play…`, '');
          problems.push(`artis "${artist}" ${openStage.timedOut || opened === 'timeout' ? 'timeout dibuka' : 'gagal dibuka'}, dilewati lanjut Liked Songs`);
          console.log(`[makro] profil "${profile.name}": artis "${artist}" ${openStage.timedOut ? 'timeout' : 'error'} saat dibuka, lanjut.`);
          continue;
        }
        if (opened === 'logged-out') {
          st.loginSeen = false; st.loginStableSince = 0;
          macroPlayNote(id, 'logged-out', '', 'Spotify belum login (cookie kedaluwarsa / sesi habis); makro dilewati. Login ulang di profil ini.');
          return;
        }
        if (opened !== 'ok') { scanFatal = true; problems.push(`artis "${artist}" tidak ditemukan, dilewati lanjut Liked Songs`); continue; }
        macroNote(id, `Makro tahap artis: follow "${artist}" (maks 20 dtk, stuck = dilewati)…`, '');
        const followStage = await macroStage(spotifyFollowArtist(page, 20000), 25000);
        const follow = followStage.ok ? followStage.value : 'timeout';
        if (!followStage.ok) {
          // Follow macet/tidak terverifikasi TIDAK boleh menghentikan
          // makro: catat masalahnya, lalu tetap lanjut ke list lagu.
          console.log(`[makro] profil "${profile.name}": follow "${artist}" ${followStage.timedOut ? 'timeout' : 'error'}, lanjut cari list lagu.`);
        }
        if (follow === 'followed' || follow === 'followed-unverified') followed++;
        else if (follow === 'already') alreadyFollow++;
        else { scanFatal = true; problems.push(follow === 'timeout'
          ? `follow "${artist}" timeout/tidak terverifikasi, lanjut cari list lagu`
          : `tombol Follow "${artist}" tidak ditemukan`); }
        console.log(`[makro] profil "${profile.name}": artis "${artist}" follow=${follow}${cfg.likeSongs.length ? ' (like lagu dari daftar)' : ' (tanpa daftar lagu, follow saja)'}.`);
      }
      // Daftar lagu spesifik: patokan isi Liked Songs sebenarnya.
      // Lengkap di sana = tidak scan like; kurang = lengkapi judul
      // yang belum ada saja; kosong = isi sesuai daftar perintah.
      // Lagu yang sudah ada tidak dicari lagi, lagu ekstra dibiarkan,
      // tidak pernah unlike.
      let songLiked = 0, songAlready = 0, likedComplete = false, likedVerified = false;
      const provenPresent = new Set();
      const songNotFound = [];
      if (listMode) {
        macroNote(id, 'Makro: follow selesai, lanjut cek Liked Songs dan cari list lagu…', '');
        const likedStage = await macroStage(spotifyReadLikedSongs(page, cfg.likeSongs), 120000);
        const likedRead = likedStage.ok ? likedStage.value
          : { ok: false, reason: likedStage.timedOut ? 'timeout membaca Liked Songs' : 'gagal membaca Liked Songs' };
        if (!likedRead.ok && likedRead.reason === 'logged-out') {
          st.loginSeen = false; st.loginStableSince = 0;
          macroPlayNote(id, 'logged-out', '', 'Spotify belum login (cookie kedaluwarsa / sesi habis); makro dilewati. Login ulang di profil ini.');
          return;
        }
        if (!likedRead.ok) {
          // Gagal baca bukan berarti kosong: jangan like membabi
          // buta, jangan tandai selesai; play tetap dicoba di bawah.
          scanFatal = true;
          problems.push(`Liked Songs gagal dibaca (${likedRead.reason}), scan like dilewati`);
          console.log(`[makro] profil "${profile.name}": Liked Songs gagal dibaca (${likedRead.reason}); tidak dianggap kosong.`);
        } else {
          const { present, missing } = splitLikedSongs(cfg.likeSongs, likedRead.rows);
          songAlready = present.length;
          present.forEach((s) => provenPresent.add(s.label));
          likedComplete = !missing.length;
          likedVerified = likedComplete; // terbaca langsung di Liked Songs
          console.log(`[makro] profil "${profile.name}": Liked Songs ${likedRead.empty ? 'kosong' : likedRead.rows.length + ' baris terbaca'}; daftar perintah ${cfg.likeSongs.length}: sudah ada ${present.length}, kurang ${missing.length}.`);
          if (missing.length) {
            macroNote(id, `Makro tahap list lagu: kurang ${missing.length} lagu (${missing.map((s) => s.label).slice(0, 3).join('; ')}${missing.length > 3 ? '…' : ''}), mencari + like satu-satu…`, '');
          }
          for (const song of missing) {
            if (!running.has(id) || page.isClosed()) return;
            if (macroCancelRequested(id) || !macroSettings(load().find((x) => x.id === id) || {}).autoOn) return;
            macroNote(id, `Makro: mencari lagu "${song.label}"…`, '');
            const songStage = await macroStage(spotifyLikeSpecificSong(page, song, 60000), 70000);
            const r = songStage.ok ? songStage.value : 'not-found';
            if (!songStage.ok) {
              scanFatal = true;
              problems.push(`lagu "${song.label}" ${songStage.timedOut ? 'timeout dicari' : 'gagal dicari'}, lanjut lagu berikutnya`);
            }
            if (r === 'logged-out') {
              st.loginSeen = false; st.loginStableSince = 0;
              macroPlayNote(id, 'logged-out', '', 'Spotify belum login (cookie kedaluwarsa / sesi habis); makro dilewati. Login ulang di profil ini.');
              return;
            }
            if (r === 'liked') { songLiked++; provenPresent.add(song.label); }
            else if (r === 'already') { songAlready++; provenPresent.add(song.label); }
            else songNotFound.push(song.label);
            console.log(`[makro] profil "${profile.name}": lagu "${song.label}" -> ${r === 'liked' ? 'ketemu, di-like' : r === 'already' ? 'sudah di-like' : 'tidak ketemu'}.`);
          }
          if (missing.length) {
            // Verifikasi akhir: baca ulang Liked Songs, lagu harus
            // BENAR-BENAR ada di sana. Klik like saja tidak cukup
            // untuk menandai selesai. Lagu yang terbukti already/
            // liked-terverifikasi di baris pencarian tetap dihitung
            // ada (bisa lebih dalam dari jangkauan scroll bacaan).
            macroNote(id, 'Makro tahap list lagu: verifikasi ulang isi Liked Songs…', '');
            const verifyStage = await macroStage(spotifyReadLikedSongs(page, cfg.likeSongs), 120000);
            const verifyRead = verifyStage.ok ? verifyStage.value : { ok: false, reason: 'timeout verifikasi' };
            if (verifyRead.ok) {
              const finalMissing = splitLikedSongs(cfg.likeSongs, verifyRead.rows).missing
                .filter((s) => !provenPresent.has(s.label));
              likedComplete = !finalMissing.length;
              likedVerified = likedComplete;
              songNotFound.length = 0;
              finalMissing.forEach((s) => songNotFound.push(s.label));
              if (finalMissing.length) {
                scanFatal = true;
                macroNote(id, `Makro tahap list lagu: masih kurang ${finalMissing.length} lagu di Liked Songs (${finalMissing.map((s) => s.label).slice(0, 3).join('; ')}), belum ditandai selesai.`, '');
              }
            } else if (cfg.likeSongs.every((s) => provenPresent.has(s.label))) {
              likedComplete = true; likedVerified = true; songNotFound.length = 0;
            } else {
              scanFatal = true;
              problems.push(`verifikasi Liked Songs gagal (${verifyRead.reason}), belum ditandai selesai`);
            }
          }
        }
      }
      if (songNotFound.length) {
        problems.push(`lagu tidak ketemu: ${songNotFound.slice(0, 5).join('; ')}${songNotFound.length > 5 ? ` (+${songNotFound.length - 5} lagi)` : ''}`);
      }
      // Tandai selesai HANYA bila tanpa gagal fatal dan (mode list)
      // Liked Songs terverifikasi lengkap. Lagu kurang/tidak ketemu/
      // gagal baca/verifikasi = tidak ditandai, dicoba lagi berikutnya.
      if (!scanFatal && !songNotFound.length && (!listMode || likedVerified) && markMacroDone(id, scanSig, songNotFound)) {
        console.log(`[makro] profil "${profile.name}": ${likedComplete ? 'Liked Songs lengkap' : 'scan follow+like selesai'}, ditandai persisten${songNotFound.length ? ` (${songNotFound.length} lagu tidak ketemu dicatat)` : ''}.`);
      }
      summary = ((!scanDone || forceSettings) && cfg.artists.length
          ? `Artis ${cfg.artists.length}: follow baru ${followed}, sudah follow ${alreadyFollow}. ` : '')
        + (listMode
          ? (likedComplete
            ? `Liked Songs lengkap (${cfg.likeSongs.length}/${cfg.likeSongs.length}).`
            : `Daftar lagu ${cfg.likeSongs.length}: di-like ${songLiked}, sudah ada ${songAlready}, tidak ketemu ${songNotFound.length}.`)
          : 'Tanpa daftar lagu: follow artis saja.');
      if (problems.length) {
        macroNote(id, summary, 'Makro artis: ' + problems.join('; ') + '.');
        console.log(`[makro] profil "${profile.name}": ${summary} Masalah: ${problems.join('; ')}`);
      }
      st.auditRun = { ...(st.auditRun || {}),
        'follow-like': !scanFatal && !songNotFound.length && (!listMode || likedVerified) };
    }
    const prefix = (summary ? summary + ' ' : '')
      + (fromRam ? 'Auto Play habis clean RAM: ' : '');
    // Scan ulang Follow + Like dengan Auto Play OFF: selesai di sini,
    // tidak memaksa play. Shuffle saja tanpa Auto Play dan musik
    // belum jalan (belum ada tanda pause): laporkan, jangan klik.
    if (!shouldEnsurePlay) {
      if (only === 'shuffle' && !initial.evidencePlaying) {
        macroPlayNote(id, 'failed', prefix,
          'Shuffle + Looping belum bisa dicek: musik belum play (tanda pause belum ada). Nyalakan Auto Play / tekan scan ulang Auto Play dulu.');
        return;
      }
      if (only !== 'shuffle') {
        macroPlayNote(id, summary ? 'playing' : st.playStatus || 'retrying', summary || 'Makro selesai.', st.lastError || '');
        return;
      }
    }
    macroNote(id, only === 'shuffle'
      ? 'Makro: cek Shuffle + Looping (patokan tanda pause)…'
      : 'Makro: tahap follow/list lagu selesai, lanjut play Liked Songs…', st.lastError || '');
    // ensure TIDAK dibungkus macroStage timeout: Promise.race yang
    // timeout meninggalkan ensure lama tetap jalan di belakang,
    // lalu jalur berikutnya klik bersamaan (rebutan = on-off).
    // ensure punya deadline sendiri (~80 dtk + iklan).
    let played = shouldEnsurePlay
      ? await ensureSpotifyPlaying(page, id, {
        liked: wantLikedPlay,
        fallbackLiked: wantLikedPlay || cfg.followLike,
        prefix,
        profileName: profile.name,
        shouldContinue: () => !macroCancelRequested(id) && macroSettings(load().find((x) => x.id === id) || {}).autoOn,
      }).catch(() => 'not-playing')
      : (initial.evidencePlaying ? 'playing' : 'not-playing');
    // Verifikasi akhir WAJIB: progress harus bergerak. Belum jalan =
    // tekan play lagi lewat ensure (anti-toggle) terbatas 3 putaran;
    // tidak selesai sebelum play terverifikasi / gagal tercatat.
    if (played === 'playing' && running.has(id) && !page.isClosed()) {
      let verified = false;
      for (let round = 0; round < 3 && !verified; round++) {
        macroNote(id, `Makro tahap play: verifikasi progress bergerak dari Liked Songs (putaran ${round + 1}/3)…`, '');
        const v = await verifyPlayProgress(page, id).catch(() => ({ verified: false, ad: false }));
        verified = !!v.verified;
        if (verified || v.ad) break;
        if (round < 2 && shouldEnsurePlay) {
          await macroSleep(2000);
          played = await ensureSpotifyPlaying(page, id, {
            liked: wantLikedPlay, fallbackLiked: true, prefix,
            profileName: profile.name,
            shouldContinue: () => !macroCancelRequested(id) && macroSettings(load().find((x) => x.id === id) || {}).autoOn,
          }).catch(() => 'not-playing');
          if (played !== 'playing') break;
        }
      }
      if (!verified) {
        macroPlayNote(id, 'failed', prefix,
          'Play belum terverifikasi: progress lagu tidak bergerak sesudah 3 putaran cek. Watcher Auto Play tetap menjaga; tekan scan ulang Auto Play bila tetap diam.');
        console.log(`[makro] profil "${profile.name}": play TIDAK terverifikasi (progress diam).`);
        played = 'not-playing';
      }
    }
    if (played === 'playing') {
      st.loginSeen = true; st.loginAttempts = 0; st.loginRetryAfter = 0;
      // Shuffle + Looping SELALU dijalankan + diverifikasi sesudah
      // play terverifikasi (ensure no-op bila sudah shuffle biasa +
      // repeat all, jadi tidak klik berulang). Gagal/tidak terbaca =
      // coba lagi terbatas 3x, lalu jadwalkan ulang sesudah cooldown
      // (maks 3 jadwal per sesi), status jelas.
      const freshCfg = macroSettings(load().find((x) => x.id === id) || {});
      const sessionKey = ctx.startedAt || 1;
      if (freshCfg.shuffleLoop && running.has(id) && !page.isClosed()) {
        let modes = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          if (attempt) await macroSleep(3000);
          macroNote(id, `Makro tahap Shuffle + Looping: memastikan shuffle biasa (bukan smart) + repeat all (percobaan ${attempt + 1}/3)…`, '');
          modes = await ensureShuffleLoop(page, id, profile.name)
            .catch(() => ({ ok: false, shuffle: 'error', repeat: 'error' }));
          if (modes.ok) break;
          if (Date.now() < (st.shuffleCooldownUntil || 0)) break; // tunggu cooldown, jangan klik paksa
        }
        st.shuffleEnsuredFor = sessionKey;
        st.auditRun = { ...(st.auditRun || {}), shuffle: !!(modes && modes.ok) };
        if (modes && modes.ok) {
          st.modeRetryCount = 0;
          macroPlayNote(id, 'playing',
            prefix + 'Musik play terverifikasi (progress bergerak). Shuffle ON, Looping (repeat all) ON.',
            st.lastError && wantArtistFlow ? st.lastError : '');
        } else {
          st.modeRetryCount = (st.modeRetryCount || 0) + 1;
          const retryNote = st.modeRetryCount <= 3
            ? ' Dicoba lagi otomatis sesudah jeda.'
            : ' Tekan scan ulang Shuffle + Looping untuk mencoba lagi.';
          if (st.modeRetryCount <= 3) {
            scheduleSpotifyMacro(id, 'rescan', 65000, { only: 'shuffle', guard: 'mode' });
          }
          macroPlayNote(id, 'playing',
            prefix + `Musik play terverifikasi (progress bergerak). Shuffle=${modes ? modes.shuffle : 'error'}, Looping/repeat=${modes ? modes.repeat : 'error'} belum sesuai.${retryNote}`,
            st.lastError && wantArtistFlow ? st.lastError : '');
        }
      } else {
        macroPlayNote(id, 'playing',
          prefix + 'Musik play terverifikasi (progress bergerak).',
          st.lastError && wantArtistFlow ? st.lastError : '');
      }
      st.auditRun = { ...(st.auditRun || {}), 'auto-play': true };
      // Penjaga dicek TERAKHIR, sesudah Play benar-benar bunyi
      // (urutan audit Noah 2026-12-24): konteks Liked Songs +
      // lagu di daftar = ✅; keluar konteks = tarik balik dulu,
      // ✅ hanya bila tarik-balik terverifikasi.
      if (freshCfg.penjaga && !only && running.has(id) && !page.isClosed()
        && !macroCancelRequested(id)) {
        macroNote(id, 'Makro tahap Penjaga: Play sudah bunyi, cek konteks Liked Songs…', st.lastError || '');
        let nowState = observeSpotifyPlayState(st, await spotifyPageState(page));
        if (nowState.adPlaying) {
          await waitOutSpotifyAd(page, id);
          nowState = observeSpotifyPlayState(st, await spotifyPageState(page));
        }
        const inListNow = !freshCfg.likeSongs.length
          || trackInLikeList(freshCfg.likeSongs, nowState.currentTitle, nowState.currentArtists);
        if (!nowState.evidencePlaying) {
          st.auditRun.penjaga = false;
          macroNote(id, 'Penjaga: Play berhenti lagi sebelum konteks dicek, Penjaga ⚠.', st.lastError || '');
        } else if ((nowState.contextKind === 'liked' || nowState.contextKind === 'unknown') && inListNow) {
          st.auditRun.penjaga = true;
          macroNote(id, 'Penjaga: konteks Liked Songs, dibiarkan.', st.lastError || '');
        } else {
          const pulledNow = await pullBackToLikedSongs(page, id, profile, freshCfg, {
            artistName: (nowState.currentArtists || [])[0] || '',
            artistHref: nowState.currentArtistHref || '',
          });
          st.auditRun.penjaga = !!pulledNow;
        }
      }
      console.log(`[makro] profil "${profile.name}": play (${reason}) terverifikasi.`);
    } else if (played === 'login-unknown' && reason !== 'login') {
      st.loginSeen = false; st.loginStableSince = 0;
      scheduleSpotifyMacro(id, 'start', 60000);
    } else if (reason === 'login' && played !== 'aborted' && played !== 'ip-mismatch') {
      // Alur sesudah login gagal: watcher coba lagi sesudah cooldown
      // (maks 3x per transisi login), status gagal tetap tampil.
      st.loginSeen = false; st.loginStableSince = 0;
      st.loginRetryAfter = Date.now() + 120000;
    }
  } catch (e) {
    if (e && e.macroForceStop) {
      macroPlayNote(id, st.playing ? 'playing' : 'retrying',
        '🛑 Makro distop paksa. Profil tetap terbuka; jalan lagi kalau Sinkron/Scan ulang/Play Aktivitas.', '');
      return;
    }
    if (reason === 'login') {
      st.loginSeen = false; st.loginStableSince = 0;
      st.loginRetryAfter = Date.now() + 120000;
    }
    macroPlayNote(id, 'failed', '', 'Makro Spotify gagal: ' + String(e.message || e).split('\n')[0]);
    console.error(`[makro] profil "${profile.name}" (${reason}):`, e.message);
  }
}
// Antrian makro per profil + batas paralel global (RDP CPU tua):
// dulu satu timer per profil saling menimpa (Sinkron per perintah /
// watcher shuffle bisa menghapus perintah sebelumnya) dan Simpan/
// Sinkron menjalankan makro SEMUA profil nyaris serentak sehingga
// RDP berat, tahap timeout, makro terasa tidak jalan sampai
// Stop-Start. Sekarang: perintah antre per profil (dedupe per
// perintah, prioritas Simpan/Sinkron), maks 1 makro penuh jalan
// (cek Chrome aktif satu-satu sesuai perintah, permintaan Noah
// 2026-12-23), sisanya antre dengan status jelas di dashboard.
const MACRO_MAX_PARALLEL = 1;
let macroRunningCount = 0;
const macroSlotWaiters = [];
const macroPriority = (reason) => reason === 'settings' || reason === 'rescan' ? 0
  : reason === 'login' ? 1 : 2;
const macroCommandLabel = (reason, opts = {}) => {
  const only = (opts && opts.only) || '';
  if (only === 'penjaga' || only === 'context' || reason === 'context') return 'Penjaga';
  if (only === 'auto-play') return 'Auto Play';
  if (only === 'follow-like') return 'Follow + Like list lagu';
  if (only === 'shuffle') return opts.guard === 'mode' ? 'Penjaga Shuffle + Looping' : 'Shuffle + Looping';
  return { settings: 'Simpan/Sinkron makro', rescan: 'Scan ulang makro', login: 'Makro sesudah login',
    activity: 'Play Aktivitas',
    start: 'Makro awal Start', 'ram-refresh': 'Auto Play habis clean RAM',
    'ram-restart': 'Auto Play habis clean RAM' }[reason] || 'Makro';
};
// Info antrian per profil untuk dashboard: perintah jalan + tahapnya,
// perintah antre + nomor antre global, hasil terakhir selesai/gagal.
// Label progres Sinkron Makro (Noah 2026-12-24): tiap profil
// antre Sinkron ditandai nomor urutnya (mis. 3/49) + keadaannya
// (antre / sedang dikerjakan / sudah / gagal / dibatalkan), supaya
// Noah tidak bingung mencari antrean mana yang sedang berjalan.
function noteSyncProgress(id, sync, state) {
  if (!sync || !sync.runId) return;
  const st = macroStateOf(id);
  const prev = st.syncProgress;
  const sameRun = prev && prev.runId === sync.runId;
  st.syncProgress = {
    runId: sync.runId, index: sync.index, total: sync.total, state,
    kindsTotal: Math.max(1, sync.kindsTotal || 1),
    kindsDone: sameRun ? (prev.kindsDone || 0) : 0,
    at: Date.now(),
  };
}
function macroQueueInfo(id) {
  const st = macroState.get(id);
  if (!st) return { busy: false, current: '', queued: [], position: 0, stage: '', result: '', forceStopped: macroForceStopped };
  const slotIdx = macroSlotWaiters.findIndex((w) => w.id === id);
  return {
    busy: !!st.busy,
    current: st.currentCommand || '',
    queued: (st.queue || []).map((q) => q.label || macroCommandLabel(q.reason, q.opts)),
    position: slotIdx >= 0 ? slotIdx + 1 : 0,
    stage: st.lastAction || '',
    result: st.lastCommandResult || '', doneAt: st.lastCommandDoneAt || 0,
    audit: st.audit || {}, sync: st.syncProgress || null,
    forceStopped: macroForceStopped,
  };
}
function acquireMacroSlot(reason, id, label) {
  if (macroRunningCount < MACRO_MAX_PARALLEL) { macroRunningCount++; return Promise.resolve(true); }
  return new Promise((resolve) => {
    macroSlotWaiters.push({ id, label, pri: macroPriority(reason), seq: ++macroQueueSeq, resolve });
  });
}
function releaseMacroSlot() {
  macroSlotWaiters.sort((a, b) => a.pri - b.pri || a.seq - b.seq);
  const next = macroSlotWaiters.shift();
  if (next) next.resolve(true); // slot langsung diteruskan, count tetap
  else macroRunningCount = Math.max(0, macroRunningCount - 1);
}
// Batalkan Makro (Noah 2026-12-24): kosongkan antre per profil +
// antre slot global, perintah yang sedang jalan berhenti di batas
// tahap berikutnya. Watcher otomatis tidak langsung antre ulang
// selama 60 detik; perintah manual (Simpan/Sinkron/scan ulang)
// tetap boleh jalan kapan pun.
function macroCancelRequested(id) {
  const st = macroState.get(id);
  return !!(st && st.busy && st.cancelRunSeq && st.cancelRunSeq === st.activeRunSeq);
}
let activityPlayGen = 0; // naik = sisa rantai Play Aktivitas batal
function cancelAllMacros(opts = {}) {
  const force = !!(opts && opts.force);
  if (force && !macroForceStopped) {
    macroForceStopped = true;
    const waiters = macroForceStopWaiters.splice(0, macroForceStopWaiters.length);
    for (const wake of waiters) wake(); // putus tidur/tahap yang lagi menunggu
  }
  activityPlayGen++;
  let queued = 0, runningCmds = 0, profiles = 0;
  const waiters = macroSlotWaiters.splice(0, macroSlotWaiters.length);
  queued += waiters.length;
  for (const w of waiters) w.resolve(false); // tidak pernah dapat slot
  for (const [id, st] of macroState) {
    let touched = false;
    if (st.queue && st.queue.length) { queued += st.queue.length; st.queue = []; touched = true; }
    if (st.timer) { clearTimeout(st.timer); st.timer = null; st.timerReason = ''; }
    if (st.busy) {
      st.cancelRunSeq = st.activeRunSeq;
      runningCmds++; touched = true;
    }
    st.macroCancelUntil = Date.now() + 60000;
    if (st.syncProgress && (st.syncProgress.state === 'queued' || st.syncProgress.state === 'running')) {
      st.syncProgress = { ...st.syncProgress, state: 'cancelled', at: Date.now() };
      touched = true;
    }
    if (touched) {
      profiles++;
      if (!st.busy && (st.playStatus === 'queued' || st.playStatus === 'running')) {
        macroPlayNote(id, st.playing ? 'playing' : 'retrying',
          force ? '🛑 Makro distop paksa, antre kosong. Profil tetap terbuka.'
            : 'Makro dibatalkan, antre kosong.', '');
      } else if (st.busy) {
        macroNote(id, force ? '🛑 Stop Paksa Makro: berhenti sekarang…'
          : 'Membatalkan makro… berhenti di tahap berikutnya.', st.lastError || '');
      }
    }
  }
  console.log(force
    ? `[makro] Stop Paksa Makro: ${queued} antre dibuang, ${runningCmds} perintah jalan dihentikan paksa, watcher ditahan sampai perintah manual.`
    : `[makro] Batalkan Makro: ${queued} antre dibuang, ${runningCmds} perintah jalan diminta berhenti.`);
  return { queued, running: runningCmds, profiles, forceStopped: macroForceStopped };
}
const forceStopAllMacros = () => cancelAllMacros({ force: true });
async function runSpotifyMacro(id, reason, opts = {}) {
  const st = macroStateOf(id);
  if (st.busy) { scheduleSpotifyMacro(id, reason, 500, opts); return; }
  st.busy = true;
  st.activeRunSeq = ++macroQueueSeq;
  st.auditRun = {};
  st.currentCommand = macroCommandLabel(reason, opts);
  st.lastCommandResult = ''; st.lastCommandDoneAt = 0;
  const waitersBefore = macroSlotWaiters.length;
  if (macroRunningCount >= MACRO_MAX_PARALLEL) {
    macroPlayNote(id, 'queued',
      `Antre #${waitersBefore + 1}: ${st.currentCommand} (cek satu-satu)…`, '');
  } else {
    macroPlayNote(id, 'running', `Menjalankan: ${st.currentCommand}…`, st.lastError || '');
  }
  const gotSlot = await acquireMacroSlot(reason, id, st.currentCommand);
  let cancelled = !gotSlot || macroCancelRequested(id);
  if (gotSlot && !cancelled) noteSyncProgress(id, opts.sync, 'running');
  try {
    if (cancelled) {
      st.lastCommandResult = macroForceStopped ? `distop paksa: ${st.currentCommand}` : `dibatalkan: ${st.currentCommand}`;
      return;
    }
    if (!running.has(id)) {
      st.lastCommandResult = 'gagal: profil tidak berjalan';
      return;
    }
    await runSpotifyMacroInner(id, reason, opts);
    cancelled = macroCancelRequested(id);
    if (cancelled) {
      st.lastCommandResult = macroForceStopped ? `distop paksa: ${st.currentCommand}` : `dibatalkan: ${st.currentCommand}`;
    } else if (!st.lastCommandResult) {
      st.lastCommandResult = st.playStatus === 'failed' || st.playStatus === 'logged-out'
        ? `gagal: ${st.currentCommand}` : `selesai: ${st.currentCommand}`;
    }
  } catch (e) {
    if (e && e.macroForceStop) {
      cancelled = true;
      st.lastCommandResult = `distop paksa: ${st.currentCommand}`;
    } else {
      st.lastCommandResult = `gagal: ${st.currentCommand}`;
      macroPlayNote(id, 'failed', '', 'Makro gagal: ' + String(e.message || e).split('\n')[0]);
    }
  } finally {
    // Hasil audit per makro untuk Status: tiap makro dicatat dari
    // hasil tahapnya sendiri (st.auditRun), bukan satu vonis untuk
    // semua. Play/Penjaga tidak pernah ✅ bila musik belum bunyi
    // (Noah 2026-12-24: dulu ⚠ Play tapi ✅ Penjaga). Dibatalkan =
    // audit lama tidak diubah.
    if (!cancelled) {
      try {
        const prof = load().find((x) => x.id === id);
        const cfg = prof ? macroSettings(prof) : null;
        const okAudit = !String(st.lastCommandResult || '').startsWith('gagal');
        let kinds = opts.only ? [opts.only === 'context' ? 'penjaga' : opts.only]
          : reason === 'activity' && cfg
            ? [['auto-play', true], ['shuffle', cfg.shuffleLoop], ['penjaga', cfg.penjaga]]
              .filter(([, on]) => on).map(([k]) => k)
          : cfg ? [['auto-play', cfg.autoPlay], ['follow-like', cfg.followLike],
            ['shuffle', cfg.shuffleLoop], ['penjaga', cfg.penjaga]]
            .filter(([, on]) => on).map(([k]) => k) : [];
        // Penjaga yang memaksa Play dulu ikut mencatat hasil Play.
        if (kinds.includes('penjaga') && st.auditRun
          && Object.prototype.hasOwnProperty.call(st.auditRun, 'auto-play')
          && cfg && cfg.autoPlay && !kinds.includes('auto-play')) {
          kinds = ['auto-play', ...kinds];
        }
        st.audit = st.audit || {};
        for (const k of kinds) {
          let ok;
          if (st.auditRun && Object.prototype.hasOwnProperty.call(st.auditRun, k)) {
            if (st.auditRun[k] === null) continue; // belum ada vonis
            ok = !!st.auditRun[k];
          } else if (k === 'auto-play' || k === 'penjaga') {
            ok = okAudit && st.playing === true;
          } else {
            ok = okAudit;
          }
          st.audit[k] = { ok, at: Date.now() };
        }
      } catch (e) {}
    }
    if (opts.sync && opts.sync.runId) {
      const sp = st.syncProgress;
      if (sp && sp.runId === opts.sync.runId) {
        sp.kindsDone = (sp.kindsDone || 0) + 1;
        sp.at = Date.now();
        if (cancelled) sp.state = 'cancelled';
        else if (sp.kindsDone >= Math.max(1, sp.kindsTotal || 1)) {
          sp.state = String(st.lastCommandResult || '').startsWith('gagal') ? 'failed' : 'done';
        } else sp.state = 'queued'; // perintah Sinkron berikutnya profil ini
      }
    }
    if (gotSlot) releaseMacroSlot();
    st.busy = false;
    st.activeRunSeq = 0; st.cancelRunSeq = 0;
    const doneLabel = st.currentCommand;
    st.currentCommand = '';
    st.lastCommandDoneAt = Date.now();
    if (cancelled) {
      macroPlayNote(id, st.playing ? 'playing' : 'retrying',
        macroForceStopped
          ? `🛑 Makro distop paksa: ${doneLabel}. Profil tetap terbuka; jalan lagi kalau Sinkron/Scan ulang/Play Aktivitas.`
          : `Makro dibatalkan: ${doneLabel}. Antre kosong.`, '');
    } else if (!st.queue.length && (st.playStatus === 'queued' || st.playStatus === 'running')) {
      macroPlayNote(id, st.lastCommandResult.startsWith('gagal') ? 'failed' : 'playing',
        `Perintah ${st.lastCommandResult || ('selesai: ' + doneLabel)}.`, st.lastError || '');
    }
    processMacroQueue(id);
  }
}
function processMacroQueue(id) {
  const st = macroStateOf(id);
  if (st.timer) { clearTimeout(st.timer); st.timer = null; st.timerReason = ''; }
  if (st.busy || !st.queue.length) return;
  st.queue.sort((a, b) => a.pri - b.pri || a.runAt - b.runAt || a.seq - b.seq);
  const now = Date.now();
  const idx = st.queue.findIndex((q) => q.runAt <= now);
  if (idx < 0) {
    const wait = Math.max(50, Math.min(...st.queue.map((q) => q.runAt)) - now);
    st.timer = setTimeout(() => { st.timer = null; processMacroQueue(id); }, wait);
    return;
  }
  const [item] = st.queue.splice(idx, 1);
  runSpotifyMacro(id, item.reason, item.opts).catch((e) => console.error('[makro]', e.message));
}
let macroQueueSeq = 0;
function scheduleSpotifyMacro(id, reason, delayMs = 2500, opts = {}) {
  if (macroForceStopped) return; // Stop Paksa ditahan sampai perintah manual
  const st = macroStateOf(id);
  const only = (opts && opts.only) || '';
  // Habis Batalkan Makro, watcher otomatis (context/start/login/
  // ram) diam 60 detik agar antre tidak langsung penuh lagi.
  // Perintah manual user (settings/rescan) selalu boleh.
  if (reason !== 'settings' && reason !== 'rescan' && reason !== 'activity'
    && Date.now() < (st.macroCancelUntil || 0)) return;
  // Simpan setting penuh menggantikan antrean start/login/ram lama.
  if (reason === 'settings') {
    st.queue = st.queue.filter((q) => q.reason === 'settings' || q.reason === 'rescan' || q.reason === 'context');
  }
  if (opts && opts.sync) noteSyncProgress(id, opts.sync, 'queued');
  const key = reason + ':' + only;
  const runAt = Date.now() + Math.max(0, delayMs);
  const label = macroCommandLabel(reason, opts);
  const existing = st.queue.find((q) => q.key === key);
  if (existing) {
    existing.runAt = Math.min(existing.runAt, runAt);
    existing.opts = opts; existing.label = label;
  } else {
    st.queue.push({ key, reason, opts, label, runAt, pri: macroPriority(reason), seq: ++macroQueueSeq });
  }
  // Tidak menunggu tanpa status: perintah yang dijadwalkan langsung
  // terlihat antre di profilnya (manual/Sinkron prioritas teratas).
  if (!st.busy) {
    macroPlayNote(id, 'queued', `Antre: ${label}…`, st.lastError || '');
  } else if (st.queue.length) {
    macroNote(id, `${st.lastAction || ('Menjalankan: ' + (st.currentCommand || 'makro'))} · antre berikutnya: ${label}`, st.lastError || '');
  }
  processMacroQueue(id);
}
// Scan ulang manual per ceklis pada profil berjalan, tanpa
// Stop-Start. Status langsung berubah agar user melihat perintahnya.
function queueMacroRescan(profiles, kind, syncOf) {
  const label = { 'auto-play': 'Auto Play', 'follow-like': 'Follow + Like list lagu', shuffle: 'Shuffle + Looping', penjaga: 'Penjaga' }[kind] || 'makro';
  const live = (profiles || []).filter((p) => p && running.has(p.id) && macroSettings(p).autoOn);
  if (live.length) clearMacroForceStop(); // Scan ulang/Sinkron manual = jalan lagi
  live.forEach((p, i) => {
    if (kind === 'auto-play') {
      const st = macroStateOf(p.id);
      st.playClickTimes = []; st.playToggleCooldownUntil = 0;
      st.playClickCooldownUntil = 0; st.playTransitions = [];
    }
    macroPlayNote(p.id, 'queued', `Scan ulang ${label} diminta, menjalankan…`, '');
    scheduleSpotifyMacro(p.id, 'rescan', 300 + i * 150, { only: kind, sync: syncOf ? syncOf(p) : undefined });
  });
  return live.length;
}
// Sesudah Simpan makro dari jalur mana pun (global/sub menu/Edit/
// ceklis Auto ON): profil berjalan langsung menjalankan perintah
// baru di sesi yang sama, tanpa Stop lalu Start. Status langsung
// berubah agar user melihat perintahnya diterima; banyak profil
// dijadwalkan berurutan agar tidak menghantam Spotify serentak.
function queueMacroAfterSave(profiles, syncOf) {
  const live = (profiles || []).filter((p) => p && running.has(p.id) && macroSettings(p).autoOn);
  if (live.length) clearMacroForceStop(); // Simpan/Sinkron manual = jalan lagi
  live.forEach((p, i) => {
    macroPlayNote(p.id, 'queued', 'Setting makro baru disimpan, menjalankan perintah…', '');
    scheduleSpotifyMacro(p.id, 'settings', 300 + i * 150, { sync: syncOf ? syncOf(p) : undefined });
  });
  return live.length;
}
// Watcher berkala (5 dtk): Auto Play (tanda pause = jalan dibiarkan,
// tanda play = berhenti ditekan) + transisi login + jaring pengaman
// awal-buka. Shuffle + Looping TIDAK dicek watcher berulang (1x saat
// mulai play / scan ulang manual). Throttle klik play 12 dtk per
// profil agar tidak klik beruntun; hanya tab Spotify yang sudah ada.
let macroTickBusy = false;
async function macroTick() {
  if (macroTickBusy) return;
  if (!running.size) return;
  macroTickBusy = true;
  try {
    const profiles = load();
    // Cek play/login profil diproses paralel terbatas (3 sekaligus, RDP ringan):
    // berurutan membuat status profil terakhir basi berpuluh detik
    // bila banyak profil/proxy lambat (timeout cek 8 dtk per profil).
    const tickIds = [...running.keys()];
    let tickIdx = 0;
    const tickWorker = async () => {
    while (tickIdx < tickIds.length) {
      const id = tickIds[tickIdx++];
      const profile = profiles.find((x) => x.id === id);
      if (!profile) continue;
      const cfg = macroSettings(profile);
      const macroActive = cfg.autoOn && (cfg.autoPlay || cfg.shuffleLoop || cfg.followLike || cfg.penjaga);
      const st = macroStateOf(id);
      const ctx = running.get(id);
      // Badge/status play YouTube/YT Music dari tab yang sudah terbuka
      // saja, makro OFF/busy sekalipun (baca saja, tidak klik apa pun).
      await checkYoutubeBadges(id, ctx, st);
      if (st.busy) continue; // alur makro mencatat status loginnya sendiri
      const page = ctx && ctx.pages().find((pg) => SPOTIFY_URL_RE.test(pg.url() || ''));
      if (!page || page.isClosed()) {
        notePlayState(id, 'spotify', null);
        // Tab lagi di halaman login/captcha Spotify: catat belum
        // login (badge + transisi makro), jangan ganggu login user.
        if (ctx && ctx.pages().some((pg) => /accounts\.spotify\.com/i.test(pg.url() || ''))) {
          noteSpotifyLogin(id, false);
          if (st.loginSeen === true) st.loginAttempts = 0;
          st.loginSeen = false; st.loginStableSince = 0;
        }
        continue;
      }
      // Profil yang terbukti play: cek Spotify cukup tiap 10 detik
      // (watcher ringan di RDP); paused/unknown tetap tiap tick.
      if (st.playing === true && Date.now() - (st.lastWatcherSpotifyAt || 0) < 10000) continue;
      st.lastWatcherSpotifyAt = Date.now();
      // Badge akun Spotify dicek untuk semua profil berjalan, makro
      // OFF sekalipun (deteksi ringan saja, makro tidak dijalankan);
      // profil tanpa makro aktif cukup dicek tiap 15 detik.
      if (!macroActive && Date.now() - (st.lastLoginCheckAt || 0) < 15000) continue;
      st.lastLoginCheckAt = Date.now();
      const state = observeSpotifyPlayState(st, await spotifyPageState(page));
      notePlayState(id, 'spotify', state.adPlaying ? 'ad' : state.evidencePlaying ? 'playing' : (state.paused || state.verdict === 'paused' || state.verdict === 'no-track') ? 'paused' : 'unknown');
      noteSpotifyLoginFromState(id, state);
      if (macroForceStopped) continue; // Stop Paksa: watcher baca saja, tidak klik/antre
      if (!macroActive) continue;
      st.playing = state.playing;
      if (state.loggedOut) {
        if (st.loginSeen === true) st.loginAttempts = 0; // transisi login baru nanti
        st.loginSeen = false; st.loginStableSince = 0;
        // Satu bacaan belum login belum jadi vonis: tunggu tanda
        // tegas berulang (penghitung di noteSpotifyLoginFromState).
        const span = st.loginOutSince ? Date.now() - st.loginOutSince : 0;
        const confirmed = (st.loginOutHits >= 3 && span >= 15000)
          || (state.onAccountsPage && st.loginOutHits >= 2 && span >= 5000);
        if (confirmed) {
          if (st.playStatus !== 'logged-out') {
            macroPlayNote(id, 'logged-out', '', 'Spotify belum login (cookie kedaluwarsa / sesi habis); makro dilewati. Login ulang di profil ini.');
          }
        } else if (st.playStatus !== 'playing' && st.playStatus !== 'logged-out') {
          macroPlayNote(id, 'retrying', 'Memastikan status login Spotify…', '');
        }
        continue;
      }
      // Transisi belum login -> sudah login (login manual di profil
      // berjalan): tunggu halaman stabil ~6 detik (player tampil,
      // bukan halaman login/captcha), lalu jalankan alur makro penuh
      // otomatis di sesi yang sama — tidak perlu Stop lalu Start.
      // Sekali per transisi; gagal = cooldown 2 menit, maks 3x.
      const loggedInNow = state.loggedIn === true;
      if (loggedInNow && st.loginSeen === false) {
        if (!st.loginStableSince) st.loginStableSince = Date.now();
        const stableMs = Date.now() - st.loginStableSince;
        const wantFlow = cfg.autoPlay || cfg.shuffleLoop || cfg.penjaga
          || (cfg.followLike && (cfg.artists.length > 0 || cfg.likeSongs.length > 0));
        if (wantFlow && stableMs >= 6000 && !st.timer) {
          if (st.loginAttempts >= 3) {
            st.loginSeen = true; // menyerah untuk transisi ini, status gagal tetap tampil
          } else if (Date.now() >= (st.loginRetryAfter || 0)) {
            st.loginSeen = true; st.loginStableSince = 0; st.loginAttempts++;
            macroNote(id, 'Login terdeteksi, makro jalan otomatis…', '');
            console.log(`[makro] profil "${profile.name}": login terdeteksi sesudah manual, alur makro jalan otomatis (percobaan ${st.loginAttempts}).`);
            scheduleSpotifyMacro(id, 'login', 500);
            continue;
          }
        }
      } else if (loggedInNow && st.loginSeen === null) {
        st.loginSeen = true; // observasi pertama sudah login: alur Start yang menangani
      } else if (!loggedInNow) {
        st.loginStableSince = 0; // halaman masih loading, belum bisa dinilai
        if (state.loggedIn === null && st.playStatus !== 'playing'
          && st.playStatus !== 'logged-out' && st.playStatus !== 'login-unknown'
          && Date.now() - (ctx.startedAt || 0) > 90000) {
          macroPlayNote(id, 'login-unknown', '',
            'Status login Spotify belum bisa dipastikan (halaman lambat / proxy). Akan dicek lagi otomatis.');
        }
      }
      // Penjaga (ceklis sendiri): konteks putar bukan Liked Songs /
      // lagu di luar daftar like ditarik kembali via antrean makro
      // (maks 3 paralel). Penjaga OFF = tidak ada deteksi sama
      // sekali. Shuffle smart/off atau repeat mati dinyalakan lagi
      // hanya bila ceklis Shuffle + Looping ON (cek mode maks tiap
      // 60 detik, klik mode ber-cooldown di ensureShuffleLoop).
      if ((cfg.penjaga || cfg.shuffleLoop) && state.evidencePlaying && !state.adPlaying
        && !st.ensurePlayActive && !st.playClickInFlight && !st.busy) {
        const verdict = cfg.penjaga ? observeContextGuard(st, cfg, state)
          : { action: 'none', outside: false };
        if (verdict.action === 'pull'
          && !st.queue.some((q) => q.key === 'context:penjaga')) {
          macroPlayNote(id, 'retrying',
            `Penjaga: lagu "${state.currentTitle}" keluar jalur, menarik kembali ke Liked Songs…`, '');
          scheduleSpotifyMacro(id, 'context', 500, { only: 'penjaga' });
          continue;
        }
        if (verdict.action === 'wait' && st.playStatus !== 'retrying') {
          macroPlayNote(id, 'retrying',
            `Penjaga: lagu "${state.currentTitle}" terdeteksi keluar jalur, memastikan dulu…`, '');
        }
        if (cfg.shuffleLoop && verdict.action === 'none' && Date.now() - (st.lastModeGuardAt || 0) >= 60000
          && Date.now() >= (st.shuffleCooldownUntil || 0)
          && !st.queue.some((q) => q.key === 'rescan:shuffle' || q.key === 'context:penjaga')) {
          st.lastModeGuardAt = Date.now();
          const modes = await spotifyPlaybackModes(page);
          if ((modes.shuffle === 'smart' || modes.shuffle === 'off'
              || modes.repeat === 'off' || modes.repeat === 'one')
            && !modes.shuffleDisabled && !modes.repeatDisabled) {
            macroPlayNote(id, 'retrying',
              `Penjaga Shuffle + Looping: shuffle=${modes.shuffle}, repeat=${modes.repeat}, menyalakan shuffle biasa + repeat all…`, '');
            scheduleSpotifyMacro(id, 'rescan', 500, { only: 'shuffle', guard: 'mode' });
            continue;
          }
        }
      } else if (!state.evidencePlaying || state.adPlaying) {
        observeContextGuard(st, cfg, state); // reset hitungan lagu luar
      }
      // Musik mulai play (tanda pause) dan Shuffle + Looping belum
      // dicek sesi ini: cek 1x saja lewat alur makro.
      if (state.evidencePlaying && cfg.shuffleLoop
        && st.shuffleEnsuredFor !== (ctx.startedAt || 1)
        && Date.now() >= (st.shuffleCooldownUntil || 0)
        && !st.queue.some((q) => q.key === 'rescan:shuffle')) {
        scheduleSpotifyMacro(id, 'rescan', 800, { only: 'shuffle' });
        continue;
      }
      if (!cfg.autoPlay) continue;
      // Ensure/scan ulang/simpan/clean RAM sedang memegang perintah
      // play profil ini: watcher tidak ikut mengklik.
      if (st.ensurePlayActive || st.playClickInFlight || st.busy) continue;
      if (state.adPlaying) {
        if (st.playStatus !== 'playing') {
          macroPlayNote(id, 'retrying', 'Auto Play: iklan sedang jalan, makro tidak mengklik play/pause.', '');
        }
        continue;
      }
      if (state.evidencePlaying) {
        if (st.playStatus !== 'playing' || st.lastError) {
          macroPlayNote(id, 'playing', 'Auto Play: tanda pause terbaca, musik jalan.', '');
        }
        continue;
      }
      // Awal buka tapi tidak play & tidak ada lagu termuat (paused pun
      // tidak terbaca): jalankan ensure penuh sekali per sesi launch
      // (ke Lagu yang Disukai), jangan diam seperti watcher lama.
      const startedAt = ctx.startedAt || 0;
      if (state.verdict === 'no-track' && startedAt && Date.now() - startedAt < 180000
        && st.initialEnsureFor !== startedAt && !st.timer) {
        st.initialEnsureFor = startedAt;
        scheduleSpotifyMacro(id, 'start', 500);
        continue;
      }
      if (state.inToggleCooldown || state.clickBudgetExhausted) {
        if (!st.toggleNoteAt || Date.now() - st.toggleNoteAt > 60000) {
          st.toggleNoteAt = Date.now();
          macroPlayNote(id, 'retrying',
            'Auto Play: play/pause terdeteksi bolak-balik / klik tidak mempan, makro berhenti mengklik profil ini beberapa menit agar tidak oprek on-off. Tekan scan ulang Auto Play untuk mencoba lagi.', '');
        }
        continue;
      }
      // Paused harus terkonfirmasi 2 bacaan konsisten dan cooldown
      // sesudah klik sebelumnya harus lewat; status tidak jelas =
      // tunggu bacaan watcher berikutnya, jangan klik tebak.
      if (!state.canClickPlay) continue;
      if (st.busy || st.ensurePlayActive || st.playClickInFlight) continue;
      const ok = await clickSpotifyPlay(page, id);
      if (!ok) {
        macroPlayNote(id, 'retrying', 'Auto Play: mencoba play lagi…',
          'Auto Play: tombol play Spotify tidak ditemukan / belum bisa diklik.');
        continue;
      }
      macroPlayNote(id, 'retrying', 'Auto Play: tanda play terbaca (berhenti), tombol play ditekan, mengecek…', '');
      await macroSleep(1800);
      const afterRaw = await spotifyPageState(page).catch(() => null);
      const after = afterRaw ? observeSpotifyPlayState(st, afterRaw) : null;
      if (after) {
        st.playing = after.playing;
        if (after.evidencePlaying) macroPlayNote(id, 'playing', 'Auto Play: tanda pause terbaca, musik jalan.', '');
      }
      console.log(`[makro] profil "${profile.name}": Auto Play tekan play -> ok, playing=${!!(after && after.evidencePlaying)}.`);
      // Play baru mulai dari watcher: Shuffle + Looping dicek 1x
      // sesi ini (bila belum), lewat alur makro biasa.
      if (after && after.evidencePlaying && cfg.shuffleLoop
        && st.shuffleEnsuredFor !== (ctx.startedAt || 1)
        && Date.now() >= (st.shuffleCooldownUntil || 0)
        && !st.queue.some((q) => q.key === 'rescan:shuffle')) {
        scheduleSpotifyMacro(id, 'rescan', 800, { only: 'shuffle' });
      }
    }
    };
    await Promise.all(Array.from({ length: Math.min(3, tickIds.length) }, tickWorker));
  } finally { macroTickBusy = false; }
}
setInterval(() => macroTick().catch((e) => console.error('[makro]', e.message)), 5000);

// ---------- Random fingerprint generator ----------
const rnd = (arr) => arr[Math.floor(Math.random() * arr.length)];

function playwrightChromiumVersion() {
  try {
    const dir = path.dirname(require.resolve('playwright-core/package.json'));
    const b = JSON.parse(fs.readFileSync(path.join(dir, 'browsers.json'), 'utf8')).browsers.find((x) => x.name === 'chromium');
    return String(b.browserVersion || '120.0.0.0');
  } catch (e) { return '120.0.0.0'; }
}
function chromeMajor() { return playwrightChromiumVersion().split('.')[0]; }

// Versi file executable browser yang benar-benar terinstall (cache per path+mtime).
// Windows: VersionInfo lewat PowerShell (chrome.exe --version bisa membuka jendela).
// macOS: CFBundleShortVersionString. Linux: --version.
const exeVersionCache = new Map();
function exeVersion(exe) {
  if (!exe) return null;
  let key = exe;
  try { key = exe + '|' + fs.statSync(exe).mtimeMs; } catch (e) {}
  if (exeVersionCache.has(key)) return exeVersionCache.get(key);
  let ver = null;
  try {
    if (process.platform === 'win32') {
      const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `(Get-Item -LiteralPath '${exe.replace(/'/g, "''")}').VersionInfo.FileVersion`],
        { encoding: 'utf8', timeout: 8000, windowsHide: true });
      const m = String(r.stdout || '').match(/(\d+\.\d+\.\d+\.\d+)/);
      if (m) ver = m[1];
      if (!ver) { // folder versi di samping exe (Chrome/Edge/Brave/Vivaldi/Opera)
        const dirs = fs.readdirSync(path.dirname(exe)).filter((d) => /^\d+\.\d+\.\d+\.\d+$/.test(d)).sort();
        if (dirs.length) ver = dirs[dirs.length - 1];
      }
    } else if (process.platform === 'darwin') {
      const plist = path.join(path.dirname(exe), '..', 'Info.plist');
      const r = spawnSync('defaults', ['read', plist, 'CFBundleShortVersionString'], { encoding: 'utf8', timeout: 5000 });
      const m = String(r.stdout || '').match(/(\d+(?:\.\d+){1,3})/);
      if (m) ver = m[1];
    } else {
      const r = spawnSync(exe, ['--version'], { encoding: 'utf8', timeout: 5000 });
      const m = String(r.stdout || '').match(/(\d+(?:\.\d+){1,3})/);
      if (m) ver = m[1];
    }
  } catch (e) {}
  exeVersionCache.set(key, ver);
  return ver;
}
// Info versi untuk UA: versi browser sendiri + perkiraan versi engine Chromium-nya.
function versionInfoFor(browserId, exe) {
  const own = exe ? exeVersion(exe) : null;
  const pw = playwrightChromiumVersion();
  if (browserId === 'chromium' || !own) return { own: own || pw, engine: pw };
  const major = parseInt(own, 10);
  if (browserId === 'opera' || browserId === 'opera-gx') {
    return { own, engine: `${major + 15}.0.0.0` }; // Opera N berbasis Chromium N+15
  }
  if (browserId === 'vivaldi') {
    const minor = parseInt(String(own).split('.')[1], 10) || 0;
    const engineMajor = major >= 7 ? 130 + minor * 2 : 120 + minor * 2;
    return { own, engine: `${engineMajor}.0.0.0` };
  }
  return { own, engine: own }; // Chrome/Edge/Brave: versi file = versi Chromium-nya
}

// ---------- Versi browser terbaru + pembuat User-Agent ----------
const BROWSERS = BROWSER_IDS;
const VERS_FILE = path.join(DATA_DIR, 'versions.json');
let versions = null;
try { versions = JSON.parse(fs.readFileSync(VERS_FILE, 'utf8')); } catch (e) {}
function currentMajors() {
  const out = {};
  for (const b of BROWSER_DEFS) {
    const exe = findBrowserExecutable(b.id);
    const info = versionInfoFor(b.id, exe);
    out[b.id] = parseInt(info.own, 10) || parseInt(chromeMajor(), 10);
  }
  out.chrome = out.chrome || parseInt(chromeMajor(), 10);
  out.opera = out.opera || out.chrome - 15;
  out.edge = out.edge || out.chrome;
  out.vivaldi = out.vivaldi || out.chrome;
  return out;
}
// Dulu mengambil versi Chrome Stable terbaru dari internet untuk UA; itu membuat
// UA mengaku lebih baru dari browser yang benar-benar jalan. Sekarang versi
// selalu dari executable terinstall / Chromium Playwright, jadi update cukup
// menyegarkan deteksi.
async function updateVersions() {
  browserCache = null; browserCacheAt = 0;
  exeVersionCache.clear();
  versions = { updatedAt: new Date().toISOString(), source: 'installed' };
  for (const b of BROWSER_DEFS) {
    const exe = findBrowserExecutable(b.id);
    versions[b.id] = versionInfoFor(b.id, exe).own;
  }
  try { fs.writeFileSync(VERS_FILE, JSON.stringify(versions, null, 2)); } catch (e) {}
  return versions;
}
const osFromPlatform = (pl) => ({ Win32: 'windows', MacIntel: 'mac', 'Linux x86_64': 'linux', 'Linux armv81': 'android', 'Linux armv8l': 'android', iPhone: 'ios' }[pl]);
function buildUA(browser, osKey, deviceModel, verInfo) {
  const o = OS_PRESETS[osKey] || OS_PRESETS[HOST_OS];
  const isMobile = osKey === 'android' || osKey === 'ios';
  const info = verInfo || versionInfoFor(browser === 'chromium' ? 'chromium' : browser,
    browser && browser !== 'chromium' ? findBrowserExecutable(browser) : null);
  const engineMajor = parseInt(info.engine, 10) || parseInt(chromeMajor(), 10);
  const ownMajor = parseInt(info.own, 10) || engineMajor;
  const model = deviceModel || (o.models ? o.models[0][0] : '');
  const osVer = (o.models && (o.models.find((x) => x[0] === model) || o.models[0])[1]) || '';
  let ua = o.ua(engineMajor, model, osVer);
  const brands = [{ brand: 'Not.A/Brand', version: '24' }, { brand: 'Chromium', version: String(engineMajor) }];
  const full = [{ brand: 'Not.A/Brand', version: '24.0.0.0' }, { brand: 'Chromium', version: `${engineMajor}.0.0.0` }];
  const add = (brand, v) => { brands.push({ brand, version: String(v) }); full.push({ brand, version: `${v}.0.0.0` }); };
  if (!isMobile && browser === 'edge') { ua += ` Edg/${ownMajor}.0.0.0`; add('Microsoft Edge', ownMajor); }
  else if (!isMobile && (browser === 'opera' || browser === 'opera-gx')) { ua += ` OPR/${ownMajor}.0.0.0`; add('Opera', ownMajor); }
  else if (!isMobile && browser === 'vivaldi') { ua += ` Vivaldi/${info.own}`; add('Vivaldi', ownMajor); }
  else if (browser === 'brave') add('Brave', engineMajor);
  else if (browser === 'chromium') { /* Chromium Playwright: jangan mengaku Google Chrome */ }
  else add('Google Chrome', engineMajor);
  const meta = {
    brands,
    fullVersionList: full,
    mobile: isMobile,
    model: osKey === 'android' ? model : (osKey === 'ios' ? 'iPhone' : ''),
    architecture: isMobile ? '' : (osKey === 'mac' ? 'arm' : 'x86'),
    bitness: isMobile ? '' : '64',
    wow64: false,
    platform: { windows: 'Windows', mac: 'macOS', linux: 'Linux', android: 'Android', ios: 'iOS' }[osKey] || 'Windows',
    platformVersion: { windows: '15.0.0', mac: '14.5.0', linux: '6.5.0', android: `${osVer || '14'}.0.0`, ios: `${(osVer || '17_5').replace(/_/g, '.')}.0` }[osKey] || '15.0.0',
  };
  return { userAgent: ua, meta };
}

const OS_PRESETS = {
  windows: {
    platform: 'Win32',
    ua: (v) => `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36`,
    gpus: [
      ['Google Inc. (NVIDIA)', 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 Direct3D11 vs_5_0 ps_5_0, D3D11)'],
      ['Google Inc. (NVIDIA)', 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)'],
      ['Google Inc. (Intel)', 'ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)'],
      ['Google Inc. (AMD)', 'ANGLE (AMD, AMD Radeon RX 580 Direct3D11 vs_5_0 ps_5_0, D3D11)'],
      ['Google Inc. (NVIDIA)', 'ANGLE (NVIDIA, NVIDIA GeForce RTX 2060 Direct3D11 vs_5_0 ps_5_0, D3D11)'],
      ['Google Inc. (NVIDIA)', 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1050 Ti Direct3D11 vs_5_0 ps_5_0, D3D11)'],
      ['Google Inc. (Intel)', 'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)'],
      ['Google Inc. (AMD)', 'ANGLE (AMD, AMD Radeon RX 6600 Direct3D11 vs_5_0 ps_5_0, D3D11)'],
    ],
    screens: [[1920, 1080], [1366, 768], [1536, 864], [1440, 900], [2560, 1440]],
    cores: [4, 6, 8, 10, 12, 16], mem: [2, 4, 4, 8, 8, 8],
  },
  mac: {
    platform: 'MacIntel',
    ua: (v) => `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36`,
    gpus: [
      ['Google Inc. (Apple)', 'ANGLE (Apple, Apple M1, OpenGL 4.1)'],
      ['Google Inc. (Apple)', 'ANGLE (Apple, Apple M2, OpenGL 4.1)'],
      ['Google Inc. (Intel Inc.)', 'ANGLE (Intel Inc., Intel(R) Iris(TM) Plus Graphics 640, OpenGL 4.1)'],
    ],
    screens: [[1440, 900], [1512, 982], [1728, 1117], [1280, 800]],
    cores: [8, 10, 12], mem: [4, 8, 8],
  },
  linux: {
    platform: 'Linux x86_64',
    ua: (v) => `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36`,
    gpus: [
      ['Google Inc. (NVIDIA Corporation)', 'ANGLE (NVIDIA Corporation, NVIDIA GeForce GTX 1060/PCIe/SSE2, OpenGL 4.5.0)'],
      ['Google Inc. (Intel)', 'ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)'],
      ['Google Inc. (AMD)', 'ANGLE (AMD, AMD Radeon RX 580 Series (polaris10, LLVM 15.0.7, DRM 3.49), OpenGL 4.6)'],
    ],
    screens: [[1920, 1080], [1366, 768], [2560, 1440]],
    cores: [4, 8, 12], mem: [2, 4, 8],
  },
  android: {
    platform: 'Linux armv81',
    ua: (v, model, osVer) => `Mozilla/5.0 (Linux; Android ${osVer || '14'}; ${model || 'K'}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Mobile Safari/537.36`,
    // [model, androidVer, width, height, dpr, gpuVendor, gpuRenderer]
    models: [
      ['SM-S928B', '14', 384, 832, 3, 'Qualcomm', 'Adreno (TM) 750'],
      ['SM-S918B', '14', 384, 832, 3, 'Qualcomm', 'Adreno (TM) 740'],
      ['SM-A556B', '14', 360, 800, 3, 'ARM', 'Mali-G68'],
      ['Pixel 8 Pro', '14', 412, 915, 3, 'ARM', 'Mali-G715'],
      ['Pixel 7', '14', 412, 915, 2.625, 'ARM', 'Mali-G710'],
      ['2311DRK48G', '14', 393, 873, 3, 'Qualcomm', 'Adreno (TM) 730'],
      ['CPH2581', '14', 360, 800, 3, 'Qualcomm', 'Adreno (TM) 740'],
    ],
    cores: [8], mem: [4, 8, 8],
  },
  ios: {
    platform: 'iPhone',
    ua: (v, _model, osVer) => `Mozilla/5.0 (iPhone; CPU iPhone OS ${osVer || '17_5'} like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/${v}.0.0.0 Mobile/15E148 Safari/604.1`,
    models: [
      ['iPhone 15 Pro', '17_5', 393, 852, 3, 'Apple Inc.', 'Apple GPU'],
      ['iPhone 15', '17_5', 393, 852, 3, 'Apple Inc.', 'Apple GPU'],
      ['iPhone 14 Pro', '17_4', 390, 844, 3, 'Apple Inc.', 'Apple GPU'],
      ['iPhone 14', '17_4', 390, 844, 3, 'Apple Inc.', 'Apple GPU'],
      ['iPhone 13', '17_2', 390, 844, 3, 'Apple Inc.', 'Apple GPU'],
    ],
    cores: [6], mem: [null],
  },
};

const LOCALES = [
  ['en-US', ['America/New_York', 'America/Chicago', 'America/Los_Angeles']],
  ['en-GB', ['Europe/London']],
  ['de-DE', ['Europe/Berlin']],
  ['fr-FR', ['Europe/Paris']],
  ['es-ES', ['Europe/Madrid']],
  ['it-IT', ['Europe/Rome']],
  ['pt-BR', ['America/Sao_Paulo']],
  ['id-ID', ['Asia/Jakarta']],
  ['ja-JP', ['Asia/Tokyo']],
  ['nl-NL', ['Europe/Amsterdam']],
];

// OS komputer ini. Memalsukan OS lain membuat font/Client Hints tidak cocok dan mudah terdeteksi
// (mis. whoer.net: "installed fonts do not match the operating system"), jadi default = OS asli.
const HOST_OS = { win32: 'windows', darwin: 'mac', linux: 'linux' }[process.platform] || 'windows';

const FONT_SETS = {
  windows: { base: ['Arial', 'Calibri', 'Cambria', 'Consolas', 'Courier New', 'Georgia', 'Segoe UI', 'Tahoma', 'Times New Roman', 'Verdana', 'Trebuchet MS', 'Impact'],
    extra: ['Comic Sans MS', 'Lucida Console', 'Palatino Linotype', 'Candara', 'Corbel', 'Constantia', 'Franklin Gothic Medium', 'Segoe Print', 'Segoe Script', 'MS Gothic', 'Microsoft Sans Serif', 'Sylfaen'] },
  mac: { base: ['Arial', 'Helvetica', 'Helvetica Neue', 'Times New Roman', 'Courier New', 'Georgia', 'Verdana', 'Menlo', 'Monaco', 'Avenir', 'Futura', 'Optima'],
    extra: ['Gill Sans', 'Palatino', 'Baskerville', 'Didot', 'American Typewriter', 'Hoefler Text', 'Lucida Grande', 'Trebuchet MS', 'Apple Chancery', 'Marker Felt'] },
  linux: { base: ['DejaVu Sans', 'DejaVu Serif', 'DejaVu Sans Mono', 'Liberation Sans', 'Liberation Serif', 'Liberation Mono', 'Noto Sans', 'Ubuntu'],
    extra: ['Noto Serif', 'Noto Mono', 'Cantarell', 'FreeSans', 'FreeSerif', 'Droid Sans', 'Nimbus Sans', 'Arimo', 'Cousine', 'Tinos'] },
  android: { base: ['Roboto', 'Noto Sans', 'Droid Sans', 'Noto Serif', 'Droid Serif', 'Droid Sans Mono'],
    extra: ['Noto Sans CJK', 'Cutive Mono', 'Dancing Script', 'Carrois Gothic SC'] },
  ios: { base: ['Helvetica', 'Helvetica Neue', 'Arial', 'Times New Roman', 'Courier New', 'Georgia', 'Verdana'],
    extra: ['Avenir', 'Futura', 'Gill Sans', 'Palatino', 'Baskerville', 'Menlo'] },
};
function randomFonts(os) {
  const f = FONT_SETS[os] || FONT_SETS.windows;
  const extra = [...f.extra].sort(() => Math.random() - 0.5).slice(0, 3 + Math.floor(Math.random() * Math.max(1, f.extra.length - 3)));
  return [...f.base, ...extra];
}
// Font dikenal = semua set OS + nama umum lain yang sering dites situs cek
// fingerprint. Yang tidak ada di set OS profil dijawab "tidak terpasang"
// oleh document.fonts.check/measureText, jadi profil Windows tidak mengaku
// font macOS/Linux/Android hanya karena namanya tidak dikenal aplikasi.
const EXTRA_KNOWN_FONTS = [
  // macOS / iOS
  'SF Pro Text', 'SF Pro Display', '-apple-system', 'PingFang SC', 'Hiragino Sans', 'Hiragino Kaku Gothic ProN',
  'Apple SD Gothic Neo', 'Apple Color Emoji', 'Chalkboard SE', 'Comic Sans', 'Copperplate', 'Geneva', 'New York',
  'PT Sans', 'PT Serif', 'Rockwell', 'SignPainter', 'Skia', 'Snell Roundhand', 'Zapfino', 'Andale Mono',
  // Linux
  'Noto Sans Display', 'Noto Color Emoji', 'DejaVu Sans Condensed', 'Liberation Sans Narrow', 'Carlito', 'Caladea',
  'Lato', 'Open Sans', 'Source Sans Pro', 'Fira Sans', 'Fira Code', 'JetBrains Mono', 'Hack', 'Inconsolata',
  'PT Mono', 'Roboto Mono', 'Roboto Condensed', 'Kanit', 'Prompt', 'Sarabun',
  // Android
  'Roboto Flex', 'Noto Sans Arabic', 'Noto Sans Devanagari', 'Noto Sans Thai', 'Noto Sans Hebrew',
  // Windows lain yang wajar dites
  'Segoe UI Emoji', 'Segoe UI Symbol', 'Segoe UI Historic', 'Microsoft YaHei', 'Microsoft JhengHei', 'Malgun Gothic',
  'Yu Gothic', 'Meiryo', 'SimSun', 'NSimSun', 'FangSong', 'KaiTi', 'DengXian', 'Leelawadee UI', 'Nirmala UI',
  'Gadugi', 'Ebrima', 'Javanese Text', 'Myanmar Text', 'Mongolian Baiti', 'MV Boli', 'Ink Free',
];
const ALL_KNOWN_FONTS = [...new Set([...Object.values(FONT_SETS).flatMap((f) => [...f.base, ...f.extra]), ...EXTRA_KNOWN_FONTS])];

function randomFingerprint(os, browser) {
  const key = OS_PRESETS[os] ? os : HOST_OS;
  const o = OS_PRESETS[key];
  const br = BROWSERS.includes(browser) ? browser : 'chrome';
  if (o.models) {
    const [model, _osVer, w, h, dpr, vendor, renderer] = rnd(o.models);
    return {
      os: key,
      browser: br,
      userAgent: buildUA(br, key, model).userAgent,
      platform: o.platform,
      width: w, height: h,
      deviceScaleFactor: dpr,
      deviceModel: model,
      followScreen: false,
      hardwareConcurrency: rnd(o.cores),
      deviceMemory: rnd(o.mem),
      webglVendor: vendor, webglRenderer: renderer,
      canvasNoise: true,
      seed: 1000001 + Math.floor(Math.random() * 2000000000),
      fonts: randomFonts(key),
      videoInputs: 2,
      audioInputs: 1,
      audioOutputs: 1,
    };
  }
  // Kelas perangkat: core/RAM/GPU/layar berkorelasi seperti PC nyata
  // (GPU kencang tidak dipasangkan core sedikit + RAM mustahil, dst).
  const tier = rnd(['entry', 'main', 'main', 'high']);
  const gpuPool = o.gpus.filter((g) => {
    const c = gpuClassOf(g[1]);
    return tier === 'entry' ? c === 'integrated' : tier === 'high' ? c !== 'integrated' : true;
  });
  const [vendor, renderer] = rnd(gpuPool.length ? gpuPool : o.gpus);
  const screenPool = tier === 'entry' ? o.screens.filter((x) => x[0] <= 1536)
    : tier === 'high' ? o.screens.filter((x) => x[0] >= 1536) : o.screens;
  const [w, h] = rnd(screenPool.length ? screenPool : o.screens);
  const corePool = tier === 'entry' ? o.cores.filter((c) => c <= 6)
    : tier === 'high' ? o.cores.filter((c) => c >= 8) : o.cores;
  const memPool = tier === 'entry' ? [2, 4, 4] : tier === 'high' ? [8, 8] : [4, 8, 8];
  return {
    os: key,
    browser: br,
    userAgent: buildUA(br, key).userAgent,
    platform: o.platform,
    width: w, height: h,
    deviceScaleFactor: 1,
    deviceModel: '',
    hardwareConcurrency: rnd(corePool.length ? corePool : o.cores),
    deviceMemory: rnd(memPool),
    webglVendor: vendor, webglRenderer: renderer,
    canvasNoise: true,
    seed: 1000001 + Math.floor(Math.random() * 2000000000),
    fonts: randomFonts(key),
    videoInputs: rnd([0, 1, 1, 1]),
    audioInputs: rnd([1, 1, 2]),
    audioOutputs: rnd([1, 2, 2, 3]),
  };
}

const app = express();
// Routing case-sensitive + strict: tanpa ini /API/BACKUP (huruf kapital)
// lolos middleware sesi/kunci yang case-sensitive tapi tetap cocok route.
app.set('case sensitive routing', true);
app.set('strict routing', true);
// Tolak Host asing (cegah DNS rebinding mencuri cookies/password lewat API lokal)
app.use((req, res, next) => {
  if (![`127.0.0.1:${PORT}`, `localhost:${PORT}`].includes(req.headers.host)) return res.status(403).end();
  next();
});
// Token sesi lokal: digenerate tiap server start (tanpa PIN harian). Halaman UI yang
// diserve lokal menerima cookie HttpOnly SameSite=Strict; endpoint /api dan /extfiles
// hanya melayani request yang membawa cookie itu, sehingga situs lain (CSRF) dan
// proses lokal tanpa akses UI tidak bisa memanggil API. Restart server = token baru,
// cukup muat ulang halaman UI.
const SESSION_TOKEN = crypto.randomBytes(32).toString('hex');
const cookieValue = (req, name) => {
  const m = new RegExp(`(?:^|;\\s*)${name}=([^;]*)`).exec(req.headers.cookie || '');
  return m ? decodeURIComponent(m[1]) : '';
};
app.use((req, res, next) => {
  if (req.method === 'GET' && (req.path === '/' || req.path === '/index.html')) {
    res.setHeader('Set-Cookie', `pm_session=${SESSION_TOKEN}; HttpOnly; SameSite=Strict; Path=/`);
    return next();
  }
  if (req.path.startsWith('/api/') || req.path.startsWith('/extfiles/')) {
    const origin = req.headers.origin;
    if (origin && ![`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`].includes(origin)) {
      return res.status(403).json({ error: 'Origin ditolak' });
    }
    const given = Buffer.from(cookieValue(req, 'pm_session'));
    const expected = Buffer.from(SESSION_TOKEN);
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
      return res.status(401).json({ error: 'Sesi tidak valid, muat ulang halaman aplikasi' });
    }
  }
  next();
});
app.use(express.json({ limit: '200mb' }));
app.use(express.text({ type: ['text/plain'], limit: '10mb' }));

// ---------- Kunci password dashboard ----------
// Password opsional untuk SEMUA aksi penting (update, hapus, massal,
// Start/Stop/Login, set proxy, backup/restore, edit profil, pengaturan,
// tata letak, pool, negara, ekstensi, rotasi). Melihat dashboard/statistik
// tetap terbuka. Hash scrypt+salt di data/dashboard-lock.json (folder data/
// ter-gitignore, tidak ikut backup export). Lupa password: tutup aplikasi,
// hapus file itu, buka lagi — tidak ada password backdoor.
const LOCK_FILE = path.join(DATA_DIR, 'dashboard-lock.json');
const UNLOCK_MS = 15 * 60 * 1000;
const unlockSessions = new Map(); // token -> kedaluwarsa (ms)
let lockFails = 0, lockBlockedUntil = 0;
function loadLock() {
  if (!fs.existsSync(LOCK_FILE)) return null;
  try {
    const j = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
    if (j && j.salt && j.hash) return j;
    throw new Error('format tidak dikenal');
  } catch (e) {
    // File kunci ada tapi rusak: fail-closed (tetap terkunci), jangan
    // diam-diam membuka semua aksi. Pulihkan manual: hapus file itu.
    console.error('dashboard-lock.json rusak, dashboard tetap terkunci:', e.message);
    return { corrupt: true, salt: '', hash: '' };
  }
}
const lockEnabled = () => !!loadLock();
function hashPassword(pw, salt) {
  return crypto.scryptSync(String(pw), salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
}
function verifyPassword(pw) {
  const l = loadLock(); if (!l) return false;
  const given = Buffer.from(hashPassword(pw, l.salt), 'hex');
  const expected = Buffer.from(l.hash, 'hex');
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}
function isUnlocked(req) {
  if (!lockEnabled()) return true;
  const t = cookieValue(req, 'pm_unlock');
  const exp = t && unlockSessions.get(t);
  if (!exp || exp < Date.now()) { if (t) unlockSessions.delete(t); return false; }
  unlockSessions.set(t, Date.now() + UNLOCK_MS); // geser: 15 mnt dari aksi terakhir
  return true;
}
const lockStatus = (req) => {
  const enabled = lockEnabled();
  const t = cookieValue(req, 'pm_unlock');
  const exp = enabled && t ? unlockSessions.get(t) : 0;
  const unlocked = !enabled || (!!exp && exp > Date.now());
  return { enabled, unlocked, expiresInSec: unlocked && enabled ? Math.max(0, Math.round((exp - Date.now()) / 1000)) : 0, unlockMinutes: UNLOCK_MS / 60000 };
};
app.get('/api/lock/status', (req, res) => res.json(lockStatus(req)));
app.post('/api/lock/unlock', async (req, res) => {
  if (!lockEnabled()) return res.json({ ok: true, ...lockStatus(req) });
  if (Date.now() < lockBlockedUntil) {
    return res.status(429).json({ error: `Terlalu banyak password salah. Coba lagi ${Math.ceil((lockBlockedUntil - Date.now()) / 1000)} detik lagi.` });
  }
  const pw = String((req.body || {}).password || '');
  if (!verifyPassword(pw)) {
    lockFails++;
    if (lockFails >= 5) { lockBlockedUntil = Date.now() + 60000; lockFails = 0; }
    await new Promise((r) => setTimeout(r, Math.min(2000, 300 * lockFails))); // perlambat tebak password
    return res.status(401).json({ error: 'Password dashboard salah', code: 'LOCKED' });
  }
  lockFails = 0;
  const token = crypto.randomBytes(32).toString('hex');
  unlockSessions.set(token, Date.now() + UNLOCK_MS);
  res.setHeader('Set-Cookie', `pm_unlock=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${UNLOCK_MS / 1000}`);
  res.json({ ok: true, enabled: true, unlocked: true, expiresInSec: UNLOCK_MS / 1000 });
});
app.post('/api/lock/lock', (req, res) => {
  const t = cookieValue(req, 'pm_unlock'); if (t) unlockSessions.delete(t);
  res.setHeader('Set-Cookie', 'pm_unlock=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  res.json({ ok: true, ...lockStatus(req) });
});
// Buat/ubah/hapus password. Sudah ada password -> wajib password lama.
app.post('/api/lock/set', async (req, res) => {
  const b = req.body || {};
  const existing = loadLock();
  if (existing && !verifyPassword(String(b.currentPassword || ''))) {
    await new Promise((r) => setTimeout(r, 500));
    return res.status(401).json({ error: 'Password lama salah', code: 'LOCKED' });
  }
  if (b.remove) {
    try { fs.rmSync(LOCK_FILE, { force: true }); } catch (e) {}
    unlockSessions.clear();
    return res.json({ ok: true, enabled: false, unlocked: true });
  }
  const pw = String(b.newPassword || '');
  if (pw.length < 4) return res.status(400).json({ error: 'Password minimal 4 karakter' });
  if (pw !== String(b.confirmPassword || '')) return res.status(400).json({ error: 'Konfirmasi password tidak sama' });
  const salt = crypto.randomBytes(16).toString('hex');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  writeFileAtomic(LOCK_FILE, JSON.stringify({ algo: 'scrypt', salt, hash: hashPassword(pw, salt), createdAt: new Date().toISOString() }, null, 2));
  unlockSessions.clear();
  const token = crypto.randomBytes(32).toString('hex');
  unlockSessions.set(token, Date.now() + UNLOCK_MS);
  res.setHeader('Set-Cookie', `pm_unlock=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${UNLOCK_MS / 1000}`);
  res.json({ ok: true, enabled: true, unlocked: true, expiresInSec: UNLOCK_MS / 1000 });
});
// Gerbang aksi penting: semua mutasi /api + unduhan sensitif (backup/cookies)
// wajib terbuka bila password terpasang. Baca dashboard/statistik bebas.
app.use((req, res, next) => {
  if (!req.path.startsWith('/api/')) return next();
  if (req.path.startsWith('/api/lock/')) return next();
  const sensitiveGet = req.method === 'GET' && (req.path === '/api/backup' || /^\/api\/profiles\/[^/]+\/cookies$/.test(req.path));
  if (req.method === 'GET' && !sensitiveGet) return next();
  if (isUnlocked(req)) return next();
  return res.status(401).json({ error: 'Dashboard terkunci. Masukkan password dashboard dulu.', code: 'LOCKED' });
});
const extensionArgs = require('./extensions')({ app, load, save, DATA_DIR, PROFILES_DIR, chromeMajor });
require('./chrome-import')({ app, load, save, PROFILES_DIR, normCountry: (v) => normCountry(v) });
const rotationCtl = require('./rotation')({ app, load, launch, running, timers, saveCookiesNow, DATA_DIR, normCountry: (v) => normCountry(v), startProfile: (p) => doStartProfile(p), stopProfile: (id) => doStopProfile(id) });
const SERVER_VERSION = 86;
app.get('/api/info', (req, res) => res.json({ hostOs: HOST_OS, version: SERVER_VERSION }));

// ---------- Update aplikasi dari dashboard ----------
// Tombol "⬆ Update aplikasi": cek commit terbaru GitHub main, lalu (hanya
// setelah konfirmasi eksplisit user di UI) terapkan lewat update.js yang
// sama seperti run.bat (backup versi lama ke data/update-backup/, folder
// data/ tidak disentuh), restart server otomatis, dashboard terbuka lagi.
// PENTING: restart server MENUTUP profil yang sedang berjalan (konteks
// Playwright milik proses server). Karena itu sebelum restart: cookies
// semua profil berjalan disimpan, daftar profil berjalan dicatat ke
// data/.restart-profiles.json, dan server baru membukanya lagi otomatis
// satu per satu. Streaming tetap terputus sesaat selama update+restart.
const UPDATE_REPO = 'boyptr46-cyber/profile-manager-system-v2';
const RESTART_PROFILES_FILE = path.join(DATA_DIR, '.restart-profiles.json');
let updateApplying = false;
const remoteServerCache = new Map(); // sha -> {version, hash}
let localServerHash = '';
try { localServerHash = crypto.createHash('sha256').update(fs.readFileSync(__filename, 'utf8').replace(/\r\n/g, '\n')).digest('hex'); } catch (e) {}
app.get('/api/app/update/check', async (req, res) => {
  // Commit main diambil dari info/refs git (tanpa rate-limit API, tidak
  // basi), lalu server.js dibaca raw PADA commit itu (immutable, CDN
  // tidak bisa menyajikan versi lama). Dulu versi dibaca dari raw main
  // yang bisa basi sesaat setelah push: lokal v30 + raw basi "30" +
  // commit API v31 dibaca "sudah versi terbaru" dan update tidak
  // sampai ke user. Sekarang update = versi remote > lokal ATAU commit
  // remote beda dari commit lokal tercatat (lihat update-check.js).
  const errs = [];
  let latestSha = '';
  try {
    const r = await fetch(`https://github.com/${UPDATE_REPO}.git/info/refs?service=git-upload-pack`, {
      headers: { 'User-Agent': 'profile-manager-updater', 'Cache-Control': 'no-cache' },
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) throw new Error(`info/refs HTTP ${r.status}`);
    const m = (await r.text()).match(/([0-9a-f]{40}) refs\/heads\/main/);
    if (!m) throw new Error('commit main tidak ditemukan');
    latestSha = m[1];
  } catch (e) { errs.push(String(e.message || e).split('\n')[0]); }
  let remoteVersion = null;
  let remoteHash = '';
  const ref = latestSha || 'main';
  if (latestSha && remoteServerCache.has(latestSha)) {
    ({ version: remoteVersion, hash: remoteHash } = remoteServerCache.get(latestSha));
  } else {
    try {
      const r = await fetch(`https://raw.githubusercontent.com/${UPDATE_REPO}/${ref}/server.js?t=${Date.now()}`, {
        headers: { 'User-Agent': 'profile-manager-updater', 'Cache-Control': 'no-cache' },
        signal: AbortSignal.timeout(10000),
      });
      if (!r.ok) throw new Error(`raw GitHub HTTP ${r.status}`);
      const text = await r.text();
      const m = text.match(/SERVER_VERSION\s*=\s*(\d+)/);
      if (!m) throw new Error('nomor versi tidak ditemukan di server.js terbaru');
      remoteVersion = Number(m[1]);
      remoteHash = crypto.createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');
      if (latestSha) remoteServerCache.set(latestSha, { version: remoteVersion, hash: remoteHash });
    } catch (e) { errs.push(String(e.message || e).split('\n')[0]); }
  }
  if (!latestSha && remoteVersion == null) {
    return res.status(502).json({ error: 'Gagal cek update (cek internet): ' + errs.join(' · ') });
  }
  let localSha = '';
  try { localSha = fs.readFileSync(path.join(DATA_DIR, '.last_commit'), 'utf8').trim(); } catch (e) {}
  // Catat commit lokal bila terbukti sama dengan remote (isi server.js
  // identik + versi sama) supaya tidak nag versi-sama selamanya, mis.
  // setelah install/update manual lewat ZIP. Aman: hash identik berarti
  // file lokal memang dari commit itu, bukan raw basi.
  if (latestSha && localSha !== latestSha && remoteVersion === SERVER_VERSION
      && remoteHash && localServerHash && remoteHash === localServerHash) {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(path.join(DATA_DIR, '.last_commit'), latestSha + '\n');
      localSha = latestSha;
    } catch (e) {}
  }
  const updateAvailable = decideUpdate({
    localVersion: SERVER_VERSION, remoteVersion, localSha, latestSha,
  });
  res.json({
    currentVersion: SERVER_VERSION, remoteVersion,
    localSha: localSha.slice(0, 7), latestSha: latestSha.slice(0, 7),
    updateAvailable, runningProfiles: running.size,
    checkNote: errs.length ? errs.join(' · ') : '',
  });
});
app.post('/api/app/update/apply', async (req, res) => {
  if (!req.body || req.body.confirm !== true) {
    return res.status(400).json({ error: 'Update butuh konfirmasi eksplisit' });
  }
  if (updateApplying) return res.status(409).json({ error: 'Update sedang berjalan' });
  updateApplying = true;
  const runningIds = [...running.keys()];
  try {
    for (const id of runningIds) await saveCookiesNow(id).catch(() => {});
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(RESTART_PROFILES_FILE, JSON.stringify(runningIds));
  } catch (e) { /* tetap lanjut: cookies juga tersimpan berkala */ }
  // Jalankan helper update DULU (detached, selamat dari proses ini).
  // Dulu helper dijalankan setelah respons dan kegagalannya ditelan:
  // server tetap keluar, tidak ada yang menyalakan lagi = aplikasi mati
  // diam-diam. Sekarang gagal spawn = error terlihat, server TIDAK keluar.
  let helper;
  try {
    const logFd = fs.openSync(path.join(DATA_DIR, 'update.log'), 'a');
    helper = spawn(process.execPath, [path.join(__dirname, 'update.js'), '--dashboard-restart'], {
      cwd: __dirname, detached: true, stdio: ['ignore', logFd, logFd],
      env: { ...process.env, PM_UPDATE: '1' },
    });
    if (!helper.pid) throw new Error('helper update tidak ter-start');
    helper.unref();
  } catch (e) {
    updateApplying = false;
    console.error('[update] gagal menjalankan helper:', e.message);
    return res.status(500).json({ error: 'Gagal menjalankan proses update: ' + e.message + ' (server tetap jalan, coba lagi atau update lewat run.bat)' });
  }
  res.json({ ok: true, restarting: true, runningProfiles: runningIds.length });
  // Beri waktu respons terkirim, lalu tutup profil + jendela aplikasi dan
  // keluar. Helper menunggu, menerapkan update, menyalakan server baru;
  // server baru membuka dashboard + profil yang tadi berjalan.
  setTimeout(async () => {
    closing = true; // cegah handler uiCtx.on('close') memanggil shutdown dobel
    for (const id of [...running.keys()]) {
      await saveCookiesNow(id).catch(() => {});
      await running.get(id).close().catch(() => {});
    }
    if (uiCtx) await uiCtx.close().catch(() => {});
    process.exit(0);
  }, 600);
});
app.get('/api/browsers', (req, res) => {
  const st = loadSettings();
  res.json({ browsers: detectBrowsers(), defaultBrowser: st.defaultBrowser, autoRefresh: st.autoRefresh, ramGuard: st.ramGuard });
});
app.get('/api/settings', (req, res) => res.json(loadSettings()));
app.put('/api/settings', (req, res) => {
  const body = req.body || {};
  const patch = {};
  if ('defaultBrowser' in body) {
    const b = normBrowser(body.defaultBrowser);
    if (!b) return res.status(400).json({ error: 'Browser tidak dikenal' });
    if (!findBrowserExecutable(b)) return res.status(400).json({ error: `${browserLabel(b)} tidak terinstall di PC ini` });
    patch.defaultBrowser = b;
  }
  if ('autoRefresh' in body) {
    const ar = body.autoRefresh || {};
    if (typeof ar.enabled !== 'boolean' || !AUTO_REFRESH_INTERVALS.includes(Number(ar.intervalSec))) {
      return res.status(400).json({ error: 'Auto refresh tidak valid (interval harus 5/10/30/60 detik)' });
    }
    patch.autoRefresh = { enabled: ar.enabled, intervalSec: Number(ar.intervalSec) };
  }
  if ('ramGuard' in body) {
    const rg = body.ramGuard || {};
    if (typeof rg.enabled !== 'boolean' || !(Number(rg.limitMB) >= RAM_LIMIT_MIN_MB && Number(rg.limitMB) <= RAM_LIMIT_MAX_MB)) {
      return res.status(400).json({ error: `Batas RAM tidak valid (harus angka ${RAM_LIMIT_MIN_MB}–${RAM_LIMIT_MAX_MB} MB)` });
    }
    if (rg.mode != null && !RAM_MODES.includes(rg.mode)) {
      return res.status(400).json({ error: 'Mode RAM guard tidak valid (light/full/staged)' });
    }
    patch.ramGuard = { enabled: rg.enabled, limitMB: Math.round(Number(rg.limitMB)), mode: normRamMode(rg.mode, loadSettings().ramGuard.mode) };
  }
  if (!Object.keys(patch).length) return res.status(400).json({ error: 'Tidak ada pengaturan yang diubah' });
  res.json(saveSettings(patch));
});
app.get('/api/random', (req, res) => res.json(randomFingerprint(req.query.os, req.query.browser)));
app.get('/api/ua', (req, res) => {
  const os = OS_PRESETS[req.query.os] ? req.query.os : HOST_OS;
  res.json({ userAgent: buildUA(req.query.browser, os).userAgent, platform: OS_PRESETS[os].platform, os });
});
app.get('/api/versions', (req, res) => res.json({ ...currentMajors(), full: versions, hostOs: HOST_OS }));
app.post('/api/versions/update', async (req, res) => {
  try { await updateVersions(); res.json({ ...currentMajors(), full: versions }); }
  catch (e) { res.status(502).json({ error: 'Gagal mengambil versi terbaru (cek internet): ' + String(e.message || e).split('\n')[0] }); }
});
app.post('/api/proxy/check', async (req, res) => {
  const b = req.body || {};
  if (b.direct) {
    if (b.confirmDirect !== true) return res.json({ ok: false, error: 'Cek IP asli diblokir: mode Direct harus dipilih dan dikonfirmasi eksplisit dulu.' });
    try { return res.json(await checkProxy({}, true, false, true)); }
    catch (e) { return res.json({ ok: false, error: String(e.message || e).split('\n')[0] }); }
  }
  try {
    // Cek proxy pilihan dari daftar tersimpan (Edit Profil): kredensial
    // diambil server-side dari pool, tidak perlu dikirim/ditampilkan UI.
    const fromPool = b.poolId ? poolEntryById(String(b.poolId)) : null;
    if (b.poolId && !fromPool) return res.json({ ok: false, error: 'Proxy tersimpan tidak ditemukan (mungkin sudah dihapus dari daftar)' });
    const parsed = fromPool ? normalizeProxyFields(fromPool.fields)
      : b.raw ? parseProxyInput(b.raw, b.protocol)
      : normalizeProxyFields({ proxyServer: b.proxyServer, proxyUsername: b.proxyUsername, proxyPassword: b.proxyPassword, proxyProtocol: b.protocol });
    if (!parsed || !parsed.proxyServer) return res.json({ ok: false, error: 'Proxy kosong' });
    res.json(await checkProxyBoth(parsed));
  } catch (e) {
    res.json({ ok: false, error: String(e.message || e).split('\n')[0] });
  }
});
// Cek banyak proxy sekaligus (Set Proxy massal): satu baris per proxy,
// hasil per baris berisi ms/IP/protokol/urutan yang berhasil (tanpa password).
app.post('/api/proxy/check-bulk', async (req, res) => {
  const lines = (Array.isArray(req.body && req.body.lines) ? req.body.lines : []).map((l) => String(l || '').trim()).filter(Boolean).slice(0, 100);
  const protocol = normProxyProtocol(req.body && req.body.protocol, 'auto');
  // Duplikat (host:port+username sama) hanya dicek sekali; hasil yang sama
  // dipetakan ke semua baris duplikatnya + ditandai duplicate.
  const uniq = [], slotOf = new Map();
  lines.forEach((line, i) => {
    let key = 'raw:' + line.toLowerCase();
    try { const q = parseProxyInput(line, protocol); key = poolKey(q.host, q.port, q.proxyUsername || ''); } catch (e) {}
    if (!slotOf.has(key)) { slotOf.set(key, uniq.length); uniq.push({ line, first: i }); }
  });
  const uniqResults = new Array(uniq.length);
  let idx = 0;
  async function worker() {
    while (idx < uniq.length) {
      const i = idx++;
      try {
        const parsed = parseProxyInput(uniq[i].line, protocol);
        uniqResults[i] = await checkProxyBoth(parsed);
      } catch (e) {
        uniqResults[i] = { ok: false, error: String(e.message || e).split('\n')[0] };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, uniq.length || 1) }, worker));
  const results = lines.map((line, i) => {
    let key = 'raw:' + line.toLowerCase();
    try { const q = parseProxyInput(line, protocol); key = poolKey(q.host, q.port, q.proxyUsername || ''); } catch (e) {}
    const slot = slotOf.get(key);
    return { index: i, ...uniqResults[slot], ...(uniq[slot].first !== i ? { duplicate: true } : {}) };
  });
  try { updatePoolFromCheck(uniq.map((u) => u.line), protocol, uniqResults); } catch (e) { console.error('[proxy-pool]', e.message); }
  res.json({ results, duplicates: lines.length - uniq.length });
});

// ---------- Daftar proxy tersimpan (pool lokal) ----------
// Proxy tempelan bisa disimpan agar tidak tempel ulang: terpisah grup
// ISP / DC / Belum dicek. File data/proxy-pool.json LOKAL saja: masuk
// .gitignore (data/), TIDAK ikut backup export, username/password
// dienkripsi at-rest seperti password proxy profil. Password tidak
// pernah ditampilkan di UI; baris lengkap hanya dikembalikan ke UI lokal
// saat dialog proxy dibuka agar ceklis tersimpan langsung bisa dipakai.
const POOL_FILE = path.join(DATA_DIR, 'proxy-pool.json');
// Gabung entri duplikat (host:port+username sama) jadi satu: info terbaik
// dipertahankan (hidup > mati, ada tipe/negara, ms terkecil, cek terbaru).
function dedupePool(list) {
  const byKey = new Map();
  for (const x of (Array.isArray(list) ? list : [])) {
    if (!x || !x.host || !x.port) continue;
    if (x.country) x.country = normCountry(x.country); // mis. "English" lama -> GB
    const key = poolKey(x.host, x.port, decryptValue(x.username || ''));
    const cur = byKey.get(key);
    if (!cur) { byKey.set(key, { ...x }); continue; }
    const score = (e) => (e.health === 'alive' ? 4 : e.health === 'dead' ? 0 : 2) + (e.type ? 2 : 0) + (e.country ? 1 : 0);
    const keep = score(x) > score(cur) ? { ...x, id: cur.id || x.id } : cur;
    const other = keep === cur ? x : cur;
    for (const f of ['type', 'country', 'city', 'lat', 'lon', 'timezone', 'ms', 'protocol', 'health', 'lastError', 'username', 'password']) {
      if (!keep[f] && other[f]) keep[f] = other[f];
    }
    if (keep.ms && other.ms) keep.ms = Math.min(keep.ms, other.ms);
    if (other.lastChecked && (!keep.lastChecked || other.lastChecked > keep.lastChecked)) {
      keep.lastChecked = other.lastChecked;
      if (other.health) { keep.health = other.health; keep.lastError = other.lastError || ''; }
    }
    byKey.set(key, keep);
  }
  return [...byKey.values()];
}
function loadPool() {
  try {
    const list = JSON.parse(fs.readFileSync(POOL_FILE, 'utf8'));
    return dedupePool(Array.isArray(list) ? list : []);
  } catch (e) {
    if (fs.existsSync(POOL_FILE)) quarantineCorrupt(POOL_FILE, e);
    return [];
  }
}
function savePool(list) { writeFileAtomic(POOL_FILE, JSON.stringify(dedupePool(list), null, 2)); }
const poolGroupOf = (x) => (x.type === 'DC' ? 'DC' : (x.type === 'ISP' || x.type === 'MOBILE') ? 'ISP' : 'Belum dicek');
const maskUser = (u) => (!u ? '' : u.length <= 2 ? '••' : u.slice(0, 2) + '•••');
const poolKey = (host, port, user) => `${String(host).toLowerCase()}:${port}:${user || ''}`;
// Pemakaian proxy tersimpan: dihitung dari setting proxy profil saat ini,
// dicocokkan host:port+username (username kosong di salah satu sisi tetap
// dianggap proxy yang sama). Hasilnya hanya nama profil — tanpa kredensial.
function poolUsage() {
  const byKey = new Map(), byHostPort = new Map();
  for (const p of load()) {
    if (!p || !String(p.proxyServer || '').trim()) continue;
    let n; try { n = normalizeProxyFields(p); } catch (e) { continue; }
    if (!n.host || !n.port) continue;
    const name = String(p.name || p.id || 'profil');
    const k = poolKey(n.host, n.port, n.proxyUsername || '');
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(name);
    const hp = `${String(n.host).toLowerCase()}:${n.port}`;
    if (!byHostPort.has(hp)) byHostPort.set(hp, []);
    byHostPort.get(hp).push({ name, user: n.proxyUsername || '' });
  }
  const poolHpCount = new Map();
  for (const x of loadPool()) {
    const hp = `${String(x.host).toLowerCase()}:${x.port}`;
    poolHpCount.set(hp, (poolHpCount.get(hp) || 0) + 1);
  }
  return (x) => {
    const user = decryptValue(x.username || '');
    const exact = byKey.get(poolKey(x.host, x.port, user));
    if (exact && exact.length) return exact.slice();
    const hp = `${String(x.host).toLowerCase()}:${x.port}`;
    if ((poolHpCount.get(hp) || 0) !== 1) return [];
    if (!user) return (byHostPort.get(hp) || []).map((e) => e.name);
    return (byHostPort.get(hp) || []).filter((e) => !e.user).map((e) => e.name);
  };
}
function poolPublic(x, usageOf) {
  const usedBy = usageOf ? usageOf(x) : [];
  return {
    id: x.id, host: x.host, port: x.port, usernameMasked: maskUser(decryptValue(x.username || '')),
    protocol: x.protocol || 'auto', type: x.type || '', group: poolGroupOf(x),
    country: normCountry(x.country), city: x.city || '', lat: x.lat != null ? x.lat : null, lon: x.lon != null ? x.lon : null,
    timezone: x.timezone || '', ms: x.ms || null, lastChecked: x.lastChecked || null,
    health: x.health || null, dead: x.health === 'dead', lastError: x.lastError || '',
    usedBy, usedCount: usedBy.length,
  };
}
// Upsert satu proxy ke daftar tersimpan (sinkron Edit Profil <-> pool):
// kunci dedupe host:port+username. Entri lama dengan username kosong
// di host:port yang sama dianggap proxy yang sama dan diperbarui
// (bukan duplikat); begitu pula proxy tanpa username bila hanya ada
// satu entri di host:port itu. info = hasil cek/geo terakhir bila ada
// ({type, country, city, lat, lon, timezone, ms, health, lastError,
// protocol}); tanpa info, metadata lama dipertahankan.
function upsertPoolEntry(pool, norm, info) {
  if (!norm || !norm.host || !norm.port) return null;
  const user = norm.proxyUsername || '';
  const key = poolKey(norm.host, norm.port, user);
  let entry = pool.find((x) => poolKey(x.host, x.port, decryptValue(x.username || '')) === key);
  if (!entry) {
    const sameHostPort = pool.filter((x) => String(x.host).toLowerCase() === String(norm.host).toLowerCase() && Number(x.port) === Number(norm.port));
    entry = sameHostPort.find((x) => !decryptValue(x.username || ''))
      || (!user && sameHostPort.length === 1 ? sameHostPort[0] : null);
  }
  const added = !entry;
  if (!entry) {
    entry = { id: crypto.randomBytes(8).toString('hex'), host: norm.host, port: norm.port, createdAt: new Date().toISOString() };
    pool.push(entry);
  }
  entry.host = norm.host; entry.port = norm.port;
  entry.username = encryptValue(user);
  entry.password = encryptValue(norm.proxyPassword || '');
  const inf = info || {};
  const proto = normProxyProtocol(inf.protocol, '') || normProxyProtocol(norm.proxyProtocol, '');
  if (proto) entry.protocol = proto;
  if (inf.type) entry.type = String(inf.type).slice(0, 20);
  if (inf.country) entry.country = normCountry(inf.country);
  if (inf.city) entry.city = String(inf.city).slice(0, 80);
  if (validLatLon(inf.lat, inf.lon)) { entry.lat = Number(inf.lat); entry.lon = Number(inf.lon); }
  if (validTimezone(inf.timezone)) entry.timezone = validTimezone(inf.timezone);
  if (Number(inf.ms) > 0) entry.ms = Math.round(Number(inf.ms));
  if (inf.health === 'alive' || inf.health === 'dead') {
    entry.health = inf.health;
    entry.lastError = inf.health === 'dead' ? String(inf.lastError || 'gagal cek').slice(0, 160) : '';
    entry.lastChecked = new Date().toISOString();
  }
  entry.updatedAt = new Date().toISOString();
  return { entry, added };
}
// Sinkronkan proxy profil ke daftar tersimpan. Proxy kosong/Direct
// tidak menghapus apa pun dari daftar. Kegagalan sinkron tidak boleh
// menggagalkan simpan profil.
function syncPoolFromProfile(profile, check) {
  try {
    if (!profile || !String(profile.proxyServer || '').trim()) return null;
    const norm = normalizeProxyFields(profile);
    if (!norm.host || !norm.port) return null;
    const geo = (!check || check.ok !== false) ? (profile.proxyGeo || {}) : {};
    const info = {
      type: (check && (check.ipType || check.type)) || '',
      country: (check && check.country) || geo.country || '',
      city: (check && check.city) || geo.city || '',
      lat: check && check.lat != null ? check.lat : geo.lat,
      lon: check && check.lon != null ? check.lon : geo.lon,
      timezone: (check && check.timezone) || geo.timezone || '',
      ms: check && check.ms,
      protocol: (check && check.protocol) || '',
      health: check && typeof check.ok === 'boolean' ? (check.ok ? 'alive' : 'dead') : '',
      lastError: check && check.ok === false ? check.error : '',
    };
    const pool = loadPool();
    const r = upsertPoolEntry(pool, norm, info);
    if (!r) return null;
    savePool(pool);
    return { added: r.added, updated: !r.added, id: r.entry.id };
  } catch (e) {
    console.error('[proxy-pool] sinkron dari profil gagal:', e.message);
    return null;
  }
}
// Ambil entri pool by id untuk dipilih dari Edit Profil: kredensial
// hanya dipakai server-side mengisi field profil, tidak ditampilkan.
function poolEntryById(id) {
  const entry = loadPool().find((x) => x.id === id);
  if (!entry) return null;
  return {
    entry,
    fields: {
      proxyServer: `${entry.protocol === 'socks5' ? 'socks5' : 'http'}://${entry.host}:${entry.port}`,
      proxyUsername: decryptValue(entry.username || ''),
      proxyPassword: decryptValue(entry.password || ''),
      proxyProtocol: normProxyProtocol(entry.protocol, 'auto'),
    },
  };
}

// Simpan/perbarui entri pool dari hasil cek (bila proxy-nya sudah ada di
// daftar): tipe DC/ISP, negara, ms, protokol, waktu cek ikut ter-update,
// jadi proxy "Belum dicek" pindah grup otomatis setelah dicek.
function updatePoolFromCheck(lines, protocol, results) {
  const pool = loadPool();
  if (!pool.length) return;
  let changed = false;
  lines.forEach((line, i) => {
    const res = results[i];
    if (!res) return;
    let parsed; try { parsed = parseProxyInput(line, protocol); } catch (e) { return; }
    const user = res.username || parsed.proxyUsername || '';
    const entry = pool.find((x) => poolKey(x.host, x.port, decryptValue(x.username || '')) === poolKey(parsed.host, parsed.port, user)
      || poolKey(x.host, x.port, decryptValue(x.username || '')) === poolKey(parsed.host, parsed.port, parsed.proxyUsername || ''));
    if (!entry) return;
    entry.health = res.ok ? 'alive' : 'dead';
    entry.lastError = res.ok ? '' : String(res.error || 'gagal cek').slice(0, 160);
    if (res.ipType) entry.type = res.ipType;
    if (res.country) entry.country = normCountry(res.country);
    if (res.ok && res.city) entry.city = String(res.city).slice(0, 80);
    if (res.ok && validLatLon(res.lat, res.lon)) { entry.lat = Number(res.lat); entry.lon = Number(res.lon); }
    if (res.ok && validTimezone(res.timezone)) entry.timezone = validTimezone(res.timezone);
    if (res.ok && res.ms) entry.ms = res.ms;
    if (res.ok && res.protocol) entry.protocol = res.protocol;
    if (res.swapped && res.username) entry.username = encryptValue(res.username);
    entry.lastChecked = new Date().toISOString();
    entry.updatedAt = entry.lastChecked;
    changed = true;
  });
  if (changed) savePool(pool);
}
app.get('/api/proxy/pool', (req, res) => {
  const usageOf = poolUsage();
  const items = loadPool().map((x) => poolPublic(x, usageOf));
  const counts = { ISP: 0, DC: 0, 'Belum dicek': 0 };
  const usage = { used: 0, unused: 0 };
  let dead = 0;
  items.forEach((x) => { counts[x.group]++; usage[x.usedCount ? 'used' : 'unused']++; if (x.dead) dead++; });
  res.json({ items, counts, usage, dead });
});
// Simpan proxy tempelan ke daftar: {items:[{line, protocol, result}]}.
// Dedupe host:port+user; yang sudah ada diperbarui (tipe/ms dari hasil
// cek bila ada, tipe lama dipertahankan bila belum dicek).
app.post('/api/proxy/pool', (req, res) => {
  const items = (Array.isArray(req.body && req.body.items) ? req.body.items : []).slice(0, 200);
  const pool = loadPool();
  let added = 0, updated = 0, skipped = 0, duplicates = 0;
  const seenKeys = new Set();
  for (const it of items) {
    let parsed;
    try { parsed = parseProxyInput(String((it && it.line) || ''), (it && it.protocol) || 'auto'); }
    catch (e) { skipped++; continue; }
    const r = (it && it.result) || null;
    const user = (r && r.username) || parsed.proxyUsername || '';
    const pass = (r && r.swapped) ? parsed.proxyUsername : parsed.proxyPassword;
    const key = poolKey(parsed.host, parsed.port, user);
    if (seenKeys.has(key)) { duplicates++; continue; }
    seenKeys.add(key);
    let entry = pool.find((x) => poolKey(x.host, x.port, decryptValue(x.username || '')) === key);
    if (!entry) {
      entry = { id: crypto.randomBytes(8).toString('hex'), host: parsed.host, port: parsed.port, createdAt: new Date().toISOString() };
      pool.push(entry); added++;
    } else updated++;
    entry.username = encryptValue(user || '');
    entry.password = encryptValue(pass || '');
    entry.protocol = (r && r.ok && r.protocol) || parsed.proxyProtocol || 'auto';
    if (r && r.ipType) entry.type = r.ipType;
    if (r && r.country) entry.country = normCountry(r.country);
    if (r && r.ok && r.city) entry.city = String(r.city).slice(0, 80);
    if (r && r.ok && validLatLon(r.lat, r.lon)) { entry.lat = Number(r.lat); entry.lon = Number(r.lon); }
    if (r && r.ok && validTimezone(r.timezone)) entry.timezone = validTimezone(r.timezone);
    if (r && r.ok && r.ms) entry.ms = r.ms;
    if (r) {
      entry.health = r.ok ? 'alive' : 'dead';
      entry.lastError = r.ok ? '' : String(r.error || 'gagal cek').slice(0, 160);
      entry.lastChecked = new Date().toISOString();
    }
    entry.updatedAt = new Date().toISOString();
  }
  savePool(pool);
  res.json({ added, updated, skipped, duplicates, total: dedupePool(pool).length });
});
// Daftar untuk dialog proxy: kembalikan baris lengkap grup terpilih
// (ISP / DC / Belum dicek / semua) + metadata hasil cek terakhir.
// Endpoint POST agar kena gerbang password dashboard.
app.post('/api/proxy/pool/load', (req, res) => {
  const group = String((req.body && req.body.group) || 'semua');
  const metaOnly = !!(req.body && req.body.metaOnly);
  const profId = req.body && req.body.profileId;
  const prof = profId ? load().find((x) => x.id === profId) : null;
  let profKey = '';
  if (prof && prof.proxyServer) {
    try { const n = normalizeProxyFields(prof); profKey = poolKey(n.host, n.port, n.proxyUsername || ''); } catch (e) {}
  }
  const usageOf = poolUsage();
  const items = loadPool()
    .filter((x) => group === 'semua' || poolGroupOf(x) === group)
    .map((x) => {
      const user = decryptValue(x.username || ''), pass = decryptValue(x.password || '');
      const line = metaOnly ? `${x.host}:${x.port}` : `${x.host}:${x.port}` + (user ? `:${user}:${pass}` : '');
      return {
        ...poolPublic(x, usageOf), line,
        matchesProfile: !!profKey && poolKey(x.host, x.port, user) === profKey,
        result: x.health === 'dead'
          ? { ok: false, error: x.lastError || 'Proxy mati (cek terakhir gagal)', ipType: x.type || '', country: normCountry(x.country), city: x.city || '', lat: x.lat != null ? x.lat : null, lon: x.lon != null ? x.lon : null, timezone: x.timezone || '', ms: x.ms || null, protocol: x.protocol || 'auto', fromPool: true }
          : x.type ? { ok: true, ipType: x.type, country: normCountry(x.country), city: x.city || '', lat: x.lat != null ? x.lat : null, lon: x.lon != null ? x.lon : null, timezone: x.timezone || '', ms: x.ms || null, protocol: x.protocol || 'auto', fromPool: true } : null,
      };
    });
  res.json({ items });
});
// Terapkan pilihan proxy tersimpan (body.proxyPoolId dari Edit Profil)
// ke objek profil/patch: field proxy + negara/GPS/timezone dari entri
// pool. Mengembalikan pesan error, atau null bila berhasil/tidak ada
// pilihan pool.
function applyPoolChoice(target, body) {
  if (!body || !body.proxyPoolId) return null;
  const found = poolEntryById(String(body.proxyPoolId));
  if (!found) return 'Proxy tersimpan tidak ditemukan (mungkin sudah dihapus dari daftar)';
  Object.assign(target, found.fields);
  const chk = body.proxyCheck;
  if (chk && chk.ok) {
    if (chk.swapped) {
      const t = target.proxyUsername;
      target.proxyUsername = target.proxyPassword;
      target.proxyPassword = t;
    }
    if (chk.protocol) target.proxyProtocol = normProxyProtocol(chk.protocol, target.proxyProtocol);
  }
  applyProxyGeo(target, found.entry);
  return null;
}

// ---------- Ganti proxy otomatis saat proxy mati ----------
// Proxy mati TIDAK PERNAH fallback Direct. Pengganti hanya dari pool
// tersimpan, negara sama, tipe ISP/DC sama bila diketahui, dan WAJIB
// lolos cek live (negara hasil cek harus sama) sebelum dipasang.
const proxySwapBusy = new Set();
const proxyHealthState = new Map(); // id -> {slow, ms, at} proxy lambat tapi hidup
const PROXY_SLOW_MS = 900;
function markPoolHealth(norm, ok, err, check) {
  try {
    const pool = loadPool();
    const r = upsertPoolEntry(pool, norm, {
      health: ok ? 'alive' : 'dead', lastError: ok ? '' : String(err || 'gagal cek').slice(0, 160),
      type: check && (check.ipType || check.type), country: check && check.country,
      city: check && check.city, lat: check && check.lat, lon: check && check.lon,
      timezone: check && check.timezone, ms: check && check.ms, protocol: check && check.protocol,
    });
    if (r) savePool(pool);
  } catch (e) { console.error('[proxy-swap] update pool gagal:', e.message); }
}
function replacementCandidates(profile, pool, usageOf) {
  const country = expectedProxyCountry(profile);
  if (!country) return [];
  let cur = null; try { cur = normalizeProxyFields(profile); } catch (e) {}
  const curKey = cur ? poolKey(cur.host, cur.port, cur.proxyUsername || '') : '';
  const curEntry = cur ? pool.find((x) => poolKey(x.host, x.port, decryptValue(x.username || '')) === curKey) : null;
  const wantGroup = curEntry ? poolGroupOf(curEntry) : '';
  return pool
    .filter((x) => normCountry(x.country) === country && x.health !== 'dead'
      && poolKey(x.host, x.port, decryptValue(x.username || '')) !== curKey)
    .sort((a, b) => {
      const score = (x) => (x.health === 'alive' ? 0 : 2)
        + (wantGroup && wantGroup !== 'Belum dicek' && poolGroupOf(x) !== wantGroup ? 4 : 0)
        + Math.min(usageOf ? usageOf(x).length : 0, 3);
      return score(a) - score(b) || ((a.ms || 99999) - (b.ms || 99999));
    });
}
// Cek proxy profil; bila mati/negara salah, coba pasang pengganti hidup
// dari pool negara sama. Mengembalikan {profile, swapped, check}.
// Gagal total -> throw PROXY_DEAD (profil tidak dibuka sama sekali).
async function ensureLiveProxy(profile, opts = {}) {
  if (!profile || !String(profile.proxyServer || '').trim()) return { profile, swapped: false };
  if (opts.alreadyVerified) return { profile, swapped: true };
  if (proxySwapBusy.has(profile.id)) {
    const e = new Error('Proxy profil ini sedang dicek/diganti otomatis, tunggu sebentar lalu Start lagi.');
    e.status = 409; e.code = 'PROXY_SWAPPING'; throw e;
  }
  proxySwapBusy.add(profile.id);
  try {
    let curNorm = null; try { curNorm = normalizeProxyFields(profile); } catch (e) {}
    let firstErr = null;
    if (!opts.skipCurrentCheck) {
      try {
        const chk = await Promise.race([checkProxy(profile, true, true, false, 20000),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout cek proxy 25 detik')), 25000))]);
        const mm = ipCountryMismatch(profile, chk);
        if (!mm && !chk.direct) {
          if (curNorm) markPoolHealth(curNorm, true, '', chk);
          // Lambat tapi HIDUP: jangan diganti/dihentikan, tandai saja.
          if (chk.ms > PROXY_SLOW_MS) proxyHealthState.set(profile.id, { slow: true, ms: chk.ms, at: Date.now() });
          else proxyHealthState.delete(profile.id);
          return { profile, swapped: false, check: chk, slow: chk.ms > PROXY_SLOW_MS };
        }
        firstErr = mm ? `IP terbaca ${mm.seen}, proxy seharusnya ${mm.expected}` : 'IP terbaca direct padahal profil berproxy';
      } catch (e) { firstErr = String(e.message || e).split('\n')[0]; }
    } else firstErr = opts.reason || 'proxy mati';
    if (curNorm) markPoolHealth(curNorm, false, firstErr);
    const country = expectedProxyCountry(profile);
    const pool = loadPool();
    const cands = replacementCandidates(profile, pool, poolUsage()).slice(0, 6);
    for (const entry of cands) {
      const found = poolEntryById(entry.id);
      if (!found) continue;
      const trial = { ...profile, ...found.fields, connectionMode: 'proxy', requireProxy: true, hadProxy: true };
      let chk;
      try {
        chk = await Promise.race([checkProxy(trial, true, true, false, 12000),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout cek proxy pengganti 15 detik')), 15000))]);
      } catch (e) {
        try { markPoolHealth(normalizeProxyFields(trial), false, String(e.message || e).split('\n')[0]); } catch (e2) {}
        continue;
      }
      if (chk.direct || normCountry(chk.country) !== country) {
        try { markPoolHealth(normalizeProxyFields(trial), false, `negara hasil cek ${normCountry(chk.country) || '?'} bukan ${country}`, chk); } catch (e) {}
        continue;
      }
      if (chk.swapped) { const t = trial.proxyUsername; trial.proxyUsername = trial.proxyPassword; trial.proxyPassword = t; }
      if (chk.protocol) trial.proxyProtocol = normProxyProtocol(chk.protocol, trial.proxyProtocol);
      applyProxyGeo(trial, { ...entry, ...chk, country: chk.country });
      trial.lastCheck = { ok: true, ...chk, at: new Date().toISOString() };
      delete trial.lastKill;
      trial.proxyAutoSwapped = { at: new Date().toISOString(), country, type: chk.ipType || entry.type || '' };
      const list = load(); const i = list.findIndex((x) => x.id === profile.id);
      if (i < 0) break;
      Object.assign(list[i], {
        proxyServer: trial.proxyServer, proxyUsername: trial.proxyUsername,
        proxyPassword: trial.proxyPassword || '', proxyProtocol: trial.proxyProtocol,
        connectionMode: 'proxy', requireProxy: true, hadProxy: true,
        country: trial.country, proxyGeo: trial.proxyGeo, timezone: trial.timezone, locale: trial.locale,
        lastCheck: trial.lastCheck, proxyAutoSwapped: trial.proxyAutoSwapped,
      });
      delete list[i].lastKill;
      save(list);
      try { markPoolHealth(normalizeProxyFields(trial), true, '', chk); } catch (e) {}
      proxyBlockState.delete(profile.id);
      console.error(`[proxy-swap] profil "${profile.name}": proxy mati diganti otomatis dari pool negara ${country}, Start dilanjutkan`);
      return { profile: { ...list[i], proxyPassword: trial.proxyPassword }, swapped: true, check: chk };
    }
    const list = load(); const i = list.findIndex((x) => x.id === profile.id);
    if (i >= 0) {
      list[i].lastKill = { at: new Date().toISOString(), reason: firstErr, noReplacement: true, autoRetry: !!opts.autoRetry, nextRetryAt: opts.autoRetry ? Date.now() + 5 * 60000 : null };
      list[i].lastCheck = { ok: false, error: firstErr, at: new Date().toISOString() };
      save(list);
    }
    const e = new Error(`Proxy profil "${profile.name || ''}" mati dan tidak ada proxy pengganti hidup negara ${country || '?'} di daftar proxy tersimpan. Profil tidak dijalankan Direct agar IP asli tidak bocor. Tambah proxy ${country || ''} ke Daftar Proxy, lalu Start lagi. Detail: ${firstErr}`);
    e.status = 409; e.code = 'PROXY_DEAD_NO_REPLACEMENT';
    proxyBlockState.set(profile.id, { at: Date.now(), reason: e.message });
    throw e;
  } finally { proxySwapBusy.delete(profile.id); }
}

app.post('/api/proxy/pool/delete', (req, res) => {
  const ids = new Set(Array.isArray(req.body && req.body.ids) ? req.body.ids : []);
  const group = String((req.body && req.body.group) || '');
  const deadOnly = !!(req.body && req.body.dead);
  const before = loadPool();
  const pool = before.filter((x) => !ids.has(x.id) && !(group && poolGroupOf(x) === group) && !(deadOnly && x.health === 'dead'));
  savePool(pool);
  res.json({ deleted: before.length - pool.length, total: pool.length });
});

app.use(express.static(path.join(__dirname, 'public')));

// ---------- Timer profil: jalan N menit, jeda M menit, ulangi sebanyak loopCount (0 = tak terbatas) lalu OFF ----------
const minutes = (v, def) => (Number(v) > 0 ? Number(v) : def) * 60000;
const normLoops = (v) => Math.max(0, Math.floor(Number(v) || 0));
function startTimer(p, loop = 1) {
  if (p.timerOn) {
    const randomDelayMin = randomDelayMinutes(p);
    timers.set(p.id, {
      phase: 'on',
      until: Date.now() + minutes(p.onMinutes, 600) + randomDelayMin * 60000,
      randomDelayMin,
      loop: Math.max(1, Number(loop) || 1),
      maxLoops: normLoops(p.loopCount),
    });
  } else {
    timers.delete(p.id);
  }
}
// Terapkan setting timer yang baru disimpan (Timer Global ON/OFF /
// Edit Profil) ke state berjalan:
// - OFF = timer berhenti (ini yang sudah bekerja).
// - ON saat profil jalan = fase nyala dihitung mulai sekarang, lalu
//   jeda, lalu nyala lagi sendiri.
// - ON saat profil BERHENTI = langsung masuk fase jeda sekarang dan
//   nyala lagi sendiri sesudah jeda, TANPA Stop-Start manual. Dulu
//   profil berhenti tidak dijadwalkan apa-apa (timer baru hidup saat
//   Start manual berikutnya), jadi ON terasa tidak work sedangkan
//   OFF bekerja.
function applyTimerSettings(p) {
  // Pengaturan timer disimpan ulang (Timer Global maupun Edit Profil,
  // termasuk mematikan timer): riwayat looping mulai 0 lagi.
  resetTimerLoopDone(p.id);
  const t = timers.get(p.id);
  if (!p.timerOn) { timers.delete(p.id); return; }
  if (running.has(p.id)) { startTimer(p, (t && t.loop) || 1); return; }
  const rd = randomDelayMinutes(p);
  timers.set(p.id, { phase: 'off', until: Date.now() + minutes(p.offMinutes, 180) + rd * 60000, randomDelayMin: rd, loop: (t && t.loop) || 1, maxLoops: normLoops(p.loopCount) });
}
async function timerTick() {
  const list = load();
  for (const [id, t] of timers) {
    if (t.busy || ramState.get(id)?.restarting) continue;
    const p = list.find((x) => x.id === id);
    // Timer dimatikan, profil dihapus, atau jendela ditutup manual -> berhenti.
    // Timer dimatikan = riwayat looping reset; jendela ditutup manual saja
    // (tanpa Stop) riwayatnya dipertahankan untuk Start berikutnya.
    if (!p || !p.timerOn || (t.phase === 'on' && !running.has(id))) {
      if (p && !p.timerOn) resetTimerLoopDone(id);
      timers.delete(id); continue;
    }
    if (Date.now() < t.until) continue;
    t.busy = true;
    try {
      if (t.phase === 'on') {
        await withTimeout(saveCookiesNow(id), 5000);
        if (timers.get(id) !== t) continue;
        await withTimeout(running.get(id)?.close(), 8000);
        running.delete(id);
        const maxLoops = normLoops(p.loopCount);
        const curLoop = t.loop || 1;
        if (maxLoops > 0 && curLoop >= maxLoops) {
          // Semua looping selesai -> OFF otomatis; riwayat reset agar
          // Start berikutnya mulai dari Looping: 0x lagi.
          resetTimerLoopDone(id);
          timers.delete(id);
        } else {
          t.phase = 'off';
          t.randomDelayMin = randomDelayMinutes(p);
          t.until = Date.now() + minutes(p.offMinutes, 300) + t.randomDelayMin * 60000;
          t.maxLoops = maxLoops;
        }
      } else {
        if (!running.has(id)) await doStartProfile(p, { preserveTimer: true });
        if (timers.get(id) !== t) { await withTimeout(running.get(id)?.close(), 8000); running.delete(id); continue; } // di-Stop saat sedang menyala
        // Satu siklus penuh selesai (nyala -> jeda -> nyala lagi):
        // riwayat looping naik tepat 1x, hanya di jalur timer ini.
        incrementTimerLoopDone(id);
        startTimer(p, (t.loop || 1) + 1);
      }
    } catch (e) {
      console.error('Timer', p.name, e.message);
      // Wajib proxy tapi proxy kosong: fase off tetap menunggu, dicoba
      // lagi 5 menit (siapa tahu proxy sudah diisi); status profil
      // menampilkan ⚠ proxy kosong + alasan blokir terakhir.
      t.until = Date.now() + 5 * 60000; // coba lagi 5 menit
    } finally { t.busy = false; }
  }
}
setInterval(() => timerTick().catch((e) => console.error(e)), 5000);

// Badge akun (Spotify/YT/YT Music): cek live terakhir bila ada,
// selain itu status persisten terakhir; null = belum diketahui.
const loginStatusOut = (p, field) => {
  const rt = LOGIN_RUNTIME[field].get(p.id);
  const saved = normLoginStatus(p[field]);
  const cur = rt && (!saved || rt.at >= saved.at) ? rt : saved;
  return cur ? { loggedIn: cur.loggedIn, checkedAt: cur.at ? new Date(cur.at).toISOString() : null } : null;
};
const withStatus = (p) => {
  const st = ramState.get(p.id);
  const guard = effectiveRamGuard(p);
  return {
    ...p,
    // Password proxy tidak pernah dikirim ke dashboard; form Edit
    // menampilkan placeholder dan server mempertahankan yang lama.
    proxyPassword: '',
    hasProxyPassword: !!p.proxyPassword,
    // Field makro yang dikirim ke dashboard = makro EFEKTIF (global
    // untuk pengikut global), supaya ceklis baris & form Edit Profil
    // menampilkan yang benar-benar jalan. Data tersimpan tidak diubah.
    macroFollowGlobal: p.macroFollowGlobal === true,
    ...effectiveMacroFields(p, p.macroFollowGlobal === true ? ensureMacroGlobal() : null),
    timer: timers.get(p.id) ? { ...timers.get(p.id), loopDone: timerLoopDoneOf(p.id) } : null,
    requireProxy: requireProxyOf(p),
    connectionMode: connectionModeOf(p),
    directRisk: directRiskProfile(p),
    ipMismatch: (p.lastCheck && p.lastCheck.mismatch) || null,
    proxyBlocked: proxyGuardBlocked(p),
    proxyHealth: proxyHealthState.get(p.id) || null,
    proxyBlock: proxyBlockState.get(p.id) ? { at: new Date(proxyBlockState.get(p.id).at).toISOString(), reason: proxyBlockState.get(p.id).reason } : null,
    pendingAction: pendingActions.get(p.id) ? { action: pendingActions.get(p.id).action, until: pendingActions.get(p.id).until, delayMin: pendingActions.get(p.id).delayMin } : null,
    running: running.has(p.id),
    launching: launchingProfiles.has(p.id),
    manualLogin: manualRunning.has(p.id),
    // Badge akun Spotify: cek live terakhir bila ada, selain itu
    // status persisten terakhir; null = belum diketahui.
    playStates: running.has(p.id) ? (playRuntime.get(p.id) || { spotify: null, youtube: null, ytmusic: null }) : { spotify: null, youtube: null, ytmusic: null },
    spotifyLogin: loginStatusOut(p, 'spotifyLogin'),
    ytLogin: loginStatusOut(p, 'ytLogin'),
    ytmLogin: loginStatusOut(p, 'ytmLogin'),
    startedAt: (running.get(p.id)?.startedAt || manualRunning.get(p.id)?.startedAt || null),
    cookieCount: readCookies(p.id).length,
    lastCheck: p.lastCheck ? { ...p.lastCheck, username: undefined } : p.lastCheck,
    ram: {
      bytes: running.has(p.id) && st ? st.bytes : null,
      peakBytes: st ? st.peakBytes : null,
      peakAt: st && st.peakAt ? new Date(st.peakAt).toISOString() : null,
      metric: (st && st.metric) || '',
      limitMB: guard.limitMB,
      guardEnabled: guard.enabled,
      mode: guard.mode,
      restarting: !!(st && st.restarting),
      acting: !!(st && st.acting),
      lastActionAt: st && st.lastActionAt ? new Date(st.lastActionAt).toISOString() : null,
      lastActionKind: (st && st.lastActionKind) || '',
      lastActionMode: (st && st.lastActionMode) || '',
      lastActionBytes: st ? st.lastActionBytes : null,
      lastRestartAt: st && st.lastRestartAt ? new Date(st.lastRestartAt).toISOString() : null,
      lastError: (st && st.lastError) || '',
    },
    macro: (() => {
      const ms = macroState.get(p.id);
      return {
        playing: ms ? ms.playing : null,
        playStatus: (ms && ms.playStatus) || '',
        lastAction: (ms && ms.lastAction) || '',
        lastError: (ms && ms.lastError) || '',
        queue: macroQueueInfo(p.id),
        lastAt: ms && ms.lastAt ? new Date(ms.lastAt).toISOString() : null,
      };
    })(),
  };
};

app.get('/api/profiles', (req, res) => res.json(load().map(withStatus)));
// Status live ringan untuk sinkron dashboard tanpa refresh manual:
// hanya field yang berubah sendiri (play/login/berjalan/makro), tanpa
// cookieCount/fingerprint dll. Dashboard poll ini tiap 2 detik dan
// memperbarui badge baris in-place (scroll/dialog/ceklis tidak keganggu).
app.get('/api/live-status', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(load().map((p) => {
    const ms = macroState.get(p.id);
    return {
      id: p.id,
      running: running.has(p.id),
      manualLogin: manualRunning.has(p.id),
      timer: timers.get(p.id) ? { ...timers.get(p.id), loopDone: timerLoopDoneOf(p.id) } : null,
      startedAt: (running.get(p.id)?.startedAt || manualRunning.get(p.id)?.startedAt || null),
      pendingAction: pendingActions.get(p.id) ? { action: pendingActions.get(p.id).action, until: pendingActions.get(p.id).until, delayMin: pendingActions.get(p.id).delayMin } : null,
      playStates: running.has(p.id) ? (playRuntime.get(p.id) || { spotify: null, youtube: null, ytmusic: null }) : { spotify: null, youtube: null, ytmusic: null },
      spotifyLogin: loginStatusOut(p, 'spotifyLogin'),
      ytLogin: loginStatusOut(p, 'ytLogin'),
      ytmLogin: loginStatusOut(p, 'ytmLogin'),
      macro: { playing: ms ? ms.playing : null, playStatus: (ms && ms.playStatus) || '', lastAction: (ms && ms.lastAction) || '', lastError: (ms && ms.lastError) || '', queue: macroQueueInfo(p.id) },
      lastKill: p.lastKill || null,
      proxyHealth: proxyHealthState.get(p.id) || null,
    };
  }));
});

// Statistik kecil dashboard: profil aktif/total, CPU % mesin, RAM terpakai.
// CPU dihitung dari selisih waktu os.cpus() antar panggilan (sampel disimpan),
// jadi panggilan pertama bisa cpuPct null sampai ada sampel kedua.
let cpuPrev = null, cpuLastPct = null;
function cpuTimes() {
  let idle = 0, total = 0;
  for (const c of os.cpus()) {
    for (const k in c.times) total += c.times[k];
    idle += c.times.idle;
  }
  return { idle, total };
}
app.get('/api/stats', (req, res) => {
  const list = load();
  const now = cpuTimes();
  if (cpuPrev && now.total > cpuPrev.total) {
    const dTotal = now.total - cpuPrev.total, dIdle = now.idle - cpuPrev.idle;
    cpuLastPct = Math.max(0, Math.min(100, Math.round((1 - dIdle / dTotal) * 100)));
  }
  cpuPrev = now;
  const ramTotal = os.totalmem(), ramUsed = ramTotal - os.freemem();
  res.json({
    active: list.filter((x) => running.has(x.id)).length,
    manual: list.filter((x) => manualRunning.has(x.id)).length,
    total: list.length,
    cpuPct: cpuLastPct,
    cores: os.cpus().length,
    ramUsedPct: ramTotal ? Math.round((ramUsed / ramTotal) * 100) : 0,
    ramUsedBytes: ramUsed,
    ramTotalBytes: ramTotal,
  });
});
// Monitor RAM per profil (di balik token sesi yang sama seperti /api/* lain;
// hanya angka RAM & status restart, tanpa PID/path).
app.get('/api/ram', (req, res) => {
  const out = {};
  for (const p of load()) out[p.id] = withStatus(p).ram;
  res.json({ profiles: out, settings: loadSettings().ramGuard, checkMs: RAM_CHECK_MS });
});

// --- Aksi massal (profil yang dicentang) ---
const idsOf = (req) => (Array.isArray(req.body && req.body.ids) ? req.body.ids : []);

app.post('/api/profiles/clone', (req, res) => {
  const list = load(), made = [], cloneWarnings = [];
  for (const id of idsOf(req)) {
    const src = list.find((x) => x.id === id);
    if (!src) continue;
    const nid = crypto.randomUUID();
    const { lastCheck, lastGeo, lastUrls: _lu, running: _r, cookieCount: _c, macroDone: _md, spotifyLogin: _sl, ytLogin: _yt, ytmLogin: _ytm, ...rest } = src;
    if (running.has(id)) cloneWarnings.push(`${src.name} (sedang berjalan: data browser tidak disalin, hanya cookie tersimpan)`); // clone tidak mewarisi state selesai makro / status login
    made.push({ ...rest, seed: 1000001 + Math.floor(Math.random() * 2000000000), requireProxy: src.requireProxy !== false, id: nid, name: `${src.name} (clone)`, createdAt: new Date().toISOString() });
    const from = path.join(PROFILES_DIR, id);
    if (!running.has(id) && fs.existsSync(from)) {
      try { fs.cpSync(from, path.join(PROFILES_DIR, nid), { recursive: true, filter: (s) => !/^(Singleton|lockfile)/.test(path.basename(s)) }); }
      catch (e) { console.error('Clone folder profil gagal:', e.message); cloneWarnings.push(src.name); }
    }
    const ck = readCookies(id);
    if (ck.length) writeCookies(nid, ck);
  }
  save(list.concat(made));
  for (const m of made) if (m.proxyServer) syncPoolFromProfile(m, null);
  res.json({ cloned: made.length, warnings: cloneWarnings });
});

app.post('/api/profiles/randomize', (req, res) => {
  const list = load(); let n = 0, live = 0;
  for (const id of idsOf(req)) {
    const i = list.findIndex((x) => x.id === id);
    if (i < 0) continue;
    let fp = randomFingerprint(list[i].os, effectiveBrowser(list[i]));
    const sig = (x) => [x.hardwareConcurrency, x.deviceMemory, x.webglRenderer, x.width, x.height].join('|');
    for (let t = 0; t < 10 && sig(fp) === sig(list[i]); t++) fp = randomFingerprint(list[i].os, effectiveBrowser(list[i])); // pastikan benar-benar berubah
    list[i] = { ...list[i], ...fp }; n++;
    if (running.has(id)) live++;
  }
  save(list);
  res.json({ randomized: n, runningNeedRestart: live, version: SERVER_VERSION });
});

// Negara profil untuk cakupan Timer Global: sama seperti pengelompokan
// dashboard (country profil, fallback hasil cek IP/geo yang bukan direct).
const timerCountryOf = (p) => normCountry((p && p.country)
  || (p && p.lastCheck && p.lastCheck.ok && !p.lastCheck.direct && p.lastCheck.country)
  || (p && p.lastGeo && !p.lastGeo.direct && p.lastGeo.country) || '');
const timerScopeProfiles = (list, scope) => scope === 'all' ? list
  : list.filter((p) => (scope === '__none__' ? !timerCountryOf(p) : timerCountryOf(p) === scope));
// Riwayat Timer Global terakhir + negara yang benar-benar ada (beserta
// jumlah profilnya) untuk dropdown cakupan di dialog.
app.get('/api/timer-global', (req, res) => {
  const list = load();
  const counts = new Map();
  for (const p of list) {
    const c = timerCountryOf(p);
    counts.set(c, (counts.get(c) || 0) + 1);
  }
  const countries = [...counts.entries()]
    .map(([code, count]) => ({ code, count }))
    .sort((a, b) => (a.code === '' ? 1 : b.code === '' ? -1 : a.code.localeCompare(b.code)));
  const history = loadSettings().timerGlobal;
  const modeScope = history ? history.scope : 'all';
  const modeProfiles = timerScopeProfiles(list, modeScope);
  const modeOn = modeProfiles.filter((p) => p.timerOn).length;
  res.json({
    history, total: list.length, countries,
    mode: {
      scope: modeScope,
      timerOn: modeProfiles.length && modeOn === modeProfiles.length ? true
        : modeOn === 0 ? false : null,
      count: modeProfiles.length,
    },
  });
});
// Mode ON/OFF Timer Global (sejak v78 tombolnya digabung ke dialog
// Timer Global; endpoint ini dipertahankan): membalik timerOn
// cakupan terakhir saja.
// Angka nyala/jeda/looping/random tiap profil TIDAK disentuh sama
// sekali; riwayat angka di settings juga dipertahankan persis.
app.post('/api/timer-global/toggle', (req, res) => {
  const list = load();
  const hist = loadSettings().timerGlobal;
  const scope = hist ? hist.scope : 'all';
  const chosen = timerScopeProfiles(list, scope);
  if (!chosen.length) return res.status(400).json({ error: 'Tidak ada profil di cakupan timer terakhir' });
  const target = !chosen.every((p) => p.timerOn);
  const commonNum = (fn, fallback) => {
    const vals = chosen.map(fn);
    return vals.length && vals.every((v) => v === vals[0]) ? vals[0] : fallback;
  };
  const norm = normTimerGlobal({
    scope,
    timerOn: target,
    onMinutes: hist ? hist.onMinutes : commonNum((p) => Number(p.onMinutes) || 720, 720),
    offMinutes: hist ? hist.offMinutes : commonNum((p) => Number(p.offMinutes) || 180, 180),
    loopCount: hist ? hist.loopCount : commonNum((p) => normLoops(p.loopCount), 0),
    randomMin: hist ? hist.randomMin : commonNum((p) => Number(p.randomMin) || 0, 0),
    randomMax: hist ? hist.randomMax : commonNum((p) => Number(p.randomMax) || 0, 0),
    savedAt: new Date().toISOString(),
  });
  const apply = [];
  for (const p of chosen) {
    const changed = !!p.timerOn !== target;
    p.timerOn = target; // hanya ini yang berubah; angka profil tetap
    if (changed || (target && !timers.has(p.id))) apply.push(p);
  }
  save(list);
  saveSettings({ timerGlobal: norm });
  for (const p of apply) applyTimerSettings(p);
  res.json({ updated: chosen.length, scope, timerOn: target, history: norm, mode: { scope, timerOn: target, count: chosen.length } });
});
app.post('/api/profiles/timer', (req, res) => {
  const body = req.body || {};
  const list = load();
  // Mode global: cakupan All / negara / tanpa negara. Semua profil
  // dalam cakupan ditulis field timernya (ceklis di Edit Profil tiap
  // profil jadi bukti/riwayatnya), profil di luar cakupan tidak
  // disentuh. timerOn null = ceklis campur tidak disentuh user:
  // ON/OFF tiap profil dipertahankan, angka tetap diterapkan.
  if (body.scope != null) {
    // Dialog global mengirim setting lengkap (ceklis + angka).
    // Angka yang tidak dikirim memakai riwayat terakhir; belum
    // pernah ada riwayat = bawaan 720/180, looping tak terbatas,
    // random 0.
    const hist = loadSettings().timerGlobal;
    const numOr = (v, fallback) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : fallback);
    const norm = normTimerGlobal({
      scope: body.scope,
      timerOn: body.timerOn,
      onMinutes: numOr(body.onMinutes, hist ? hist.onMinutes : 720),
      offMinutes: numOr(body.offMinutes, hist ? hist.offMinutes : 180),
      loopCount: numOr(body.loopCount, hist ? hist.loopCount : 0),
      randomMin: numOr(body.randomMin, hist ? hist.randomMin : 0),
      randomMax: numOr(body.randomMax, hist ? hist.randomMax : 0),
      savedAt: new Date().toISOString(),
    });
    if (!norm) return res.status(400).json({ error: 'Cakupan timer tidak dikenal' });
    const chosen = timerScopeProfiles(list, norm.scope);
    if (!chosen.length) return res.status(400).json({ error: 'Tidak ada profil di cakupan itu' });
    // Hanya ON/OFF dibalik di dialog Timer Global: timerOn saja yang
    // berubah, angka nyala/jeda/looping/random tiap profil utuh
    // (riwayat angka di settings dipertahankan persis oleh norm di
    // atas karena angka tidak dikirim).
    if (body.toggleOnly) {
      const apply = [];
      for (const p of chosen) {
        if (norm.timerOn !== null) {
          const changed = !!p.timerOn !== norm.timerOn;
          p.timerOn = norm.timerOn;
          if (changed || (norm.timerOn && !timers.has(p.id))) apply.push(p);
        }
      }
      save(list);
      saveSettings({ timerGlobal: norm });
      for (const p of apply) applyTimerSettings(p);
      return res.json({
        updated: chosen.length, scope: norm.scope, history: norm,
        mode: { scope: norm.scope, timerOn: norm.timerOn, count: chosen.length },
      });
    }
    for (const p of chosen) {
      if (norm.timerOn !== null) p.timerOn = norm.timerOn;
      p.onMinutes = norm.onMinutes;
      p.offMinutes = norm.offMinutes;
      p.loopCount = norm.loopCount;
      p.randomMin = norm.randomMin;
      p.randomMax = norm.randomMax;
      delete p.randomOpenMin; delete p.randomOpenMax;
      delete p.randomCloseMin; delete p.randomCloseMax;
    }
    save(list);
    saveSettings({ timerGlobal: norm });
    // Profil berjalan langsung menerapkan timer baru (applyTimerSettings
    // juga mereset riwayat Looping: Nx sesuai aturan simpan ulang v72).
    for (const p of chosen) applyTimerSettings(p);
    return res.json({ updated: chosen.length, scope: norm.scope, history: norm });
  }
  const ids = new Set(body.ids || []);
  const chosen = list.filter((p) => ids.has(p.id));
  for (const p of chosen) {
    p.timerOn = !!body.timerOn;
    p.onMinutes = Number(body.onMinutes) || 600;
    p.offMinutes = Number(body.offMinutes) || 300;
    p.loopCount = normLoops(body.loopCount);
    applyTimerRandomFields(p, body);
  }
  save(list);
  for (const p of chosen) applyTimerSettings(p);
  res.json({ updated: chosen.length });
});

// Makro Spotify massal & per profil (popup yang sama): simpan ceklis
// Auto ON + pilihan makro + daftar artis + jumlah lagu per artis.
// Artis hanya diterapkan bila applyTitle true (popup massal: artis
// kosong = artis tiap profil tetap). Profil berjalan langsung
// menjalankan makro tanpa restart.
app.post('/api/profiles/macro', (req, res) => {
  const ids = new Set(idsOf(req)), list = load();
  if (!ids.size) return res.status(400).json({ error: 'Pilih minimal satu profil' });
  const body = req.body || {};
  let updated = 0, live = 0;
  for (const p of list) {
    if (!ids.has(p.id)) continue;
    const keepTitle = p.macroSongTitle;
    const keepSongs = p.macroLikeSongs;
    applyMacroFields(p, body);
    // Popup massal artis kosong (applyTitle false): artis tiap profil tetap.
    if (!body.applyTitle) p.macroSongTitle = keepTitle;
    // Sama untuk daftar lagu spesifik (applySongs false = tetap).
    if (body.applySongs === false) p.macroLikeSongs = keepSongs;
    updated++;
    if (running.has(p.id)) live++;
  }
  // Cakupan semua profil = setara Makro Global: nilai yang sama ikut
  // tersimpan sebagai makro global, semua profil jadi pengikutnya.
  // Cakupan sebagian/satu profil = khusus profil itu (lepas global),
  // makro global tidak berubah diam-diam.
  const coversAll = list.length > 0 && list.every((p) => ids.has(p.id));
  if (coversAll) {
    const global = macroFieldsOf(list[0]);
    for (const p of list) { Object.assign(p, global); p.macroFollowGlobal = true; }
    saveSettings({ macroGlobal: global, macroGlobalUnified: true });
  } else {
    // Simpan sebagian = khusus profil itu: lepas dari global agar
    // nilainya benar-benar efektif (bukan tertutup nilai global).
    for (const p of list) if (ids.has(p.id)) p.macroFollowGlobal = false;
  }
  save(list);
  live = queueMacroAfterSave(list.filter((p) => ids.has(p.id)));
  res.json({ updated, live, coversAll });
});

// Scan ulang makro manual PER CEKLIS: kind 'auto-play' |
// 'follow-like' | 'shuffle' | 'penjaga' (tanpa kind = follow-like, perilaku
// lama). Profil berjalan langsung menjalankan ceklis itu tanpa
// Stop-Start; Follow + Like juga menghapus state selesai persisten
// (profil berhenti scan saat Start berikutnya). Ceklis yang OFF /
// Auto ON OFF dilewati dan dilaporkan. Mutasi /api = gerbang lock.
app.post('/api/profiles/macro-rescan', (req, res) => {
  const ids = new Set(idsOf(req)), list = load();
  if (!ids.size) return res.status(400).json({ error: 'Pilih minimal satu profil' });
  const kind = ['auto-play', 'follow-like', 'shuffle', 'penjaga'].includes(req.body && req.body.kind)
    ? req.body.kind : 'follow-like';
  const kindOn = (cfg) => kind === 'auto-play' ? cfg.autoPlay
    : kind === 'shuffle' ? cfg.shuffleLoop
    : kind === 'penjaga' ? cfg.penjaga
    : cfg.followLike && (cfg.artists.length > 0 || cfg.likeSongs.length > 0);
  let reset = 0, skippedOff = 0, skippedStopped = 0;
  const targets = [];
  for (const p of list) {
    if (!ids.has(p.id)) continue;
    const cfg = macroSettings(p);
    if (!cfg.autoOn || !kindOn(cfg)) { skippedOff++; continue; }
    if (kind === 'follow-like' && p.macroDone) { delete p.macroDone; reset++; }
    if (running.has(p.id)) targets.push(p);
    else if (kind !== 'follow-like') skippedStopped++;
  }
  save(list);
  const live = queueMacroRescan(targets, kind);
  res.json({ kind, reset, live, total: ids.size, skippedOff, skippedStopped });
});

// Makro global: satu pengaturan setara semua setting. GET bebas
// (melihat), POST kena gerbang password dashboard seperti mutasi
// /api lain. Simpan = berlaku ke SEMUA profil dan nilainya ditulis
// ke field makro tiap profil, jadi sub menu Makro tidak pernah kosong
// atau berbeda dari Makro Global.
app.get('/api/macro-global', (req, res) => {
  const global = ensureMacroGlobal();
  res.json({ global, counts: macroGlobalCounts(load()) });
});
app.post('/api/macro-global', (req, res) => {
  const body = req.body || {};
  const global = macroFieldsOf(body.global && typeof body.global === 'object' ? body.global : body);
  if (global.macroAutoOn
    && !global.macroNonPause && !global.macroSearchTitle && !global.macroShuffleLoop && !global.macroPenjaga) {
    return res.status(400).json({ error: 'Ceklis minimal satu makro, atau matikan Auto ON Makro global.' });
  }
  if (global.macroAutoOn && global.macroSearchTitle
    && !parseMacroArtists(global.macroSongTitle).length && !parseMacroLikeSongs(global.macroLikeSongs).length) {
    return res.status(400).json({ error: 'Makro artis & lagu butuh daftar artis atau daftar lagu di makro global.' });
  }
  saveSettings({ macroGlobal: global, macroGlobalUnified: true });
  const applyAll = true; // Simpan selalu ke semua profil (v53)
  const list = applyMacroGlobalToAll(global);
  // Profil pengikut yang berjalan langsung menjalankan makro dengan
  // setting global baru, tanpa restart.
  const live = queueMacroAfterSave(list);
  res.json({ ok: true, global, counts: macroGlobalCounts(list), appliedAll: applyAll, live });
});

// Sinkron Makro manual: ceklis perintah (kinds: auto-play /
// follow-like / shuffle / penjaga, bisa lebih dari satu) + cakupan profil
// (ids = negara terpilih / profil tampil / profil tercekis;
// ids null + scope 'all' = semua profil), lalu pencet Sinkron.
// Field perintah terpilih dari Makro Global tersimpan ditulis ke
// profil cakupan saja, perintahnya antre dijalankan di profil
// berjalan (status antrian terlihat). Kompatibel lama: {kind}.
// Batalkan Makro: kosongkan antre audit/makro semua profil,
// perintah yang sedang jalan berhenti di tahap berikutnya.
// Setting makro tidak berubah; watcher otomatis diam 60 detik.
app.post('/api/macro-global/cancel', (req, res) => {
  const r = cancelAllMacros();
  res.json({ ok: true, ...r });
});

// Stop Paksa Makro semua (Noah 2026-12-24): semua makro yang lagi
// berjalan berhenti paksa saat itu juga, antre kosong, watcher
// ditahan sampai perintah manual berikutnya. Profil tetap
// terbuka, setting makro tidak berubah.
app.post('/api/macro-global/force-stop', (req, res) => {
  const r = forceStopAllMacros();
  res.json({ ok: true, ...r });
});

app.post('/api/macro-global/sync', (req, res) => {
  const body = req.body || {};
  let kinds = Array.isArray(body.kinds) ? body.kinds.filter((k) => ['auto-play', 'follow-like', 'shuffle', 'penjaga'].includes(k)) : [];
  if (!kinds.length && body.kind === 'all') kinds = ['auto-play', 'follow-like', 'shuffle', 'penjaga'];
  else if (!kinds.length && ['auto-play', 'follow-like', 'shuffle', 'penjaga'].includes(body.kind)) kinds = [body.kind];
  if (!kinds.length) return res.status(400).json({ error: 'Ceklis minimal satu perintah.' });
  kinds = [...new Set(kinds)];
  const scopeAll = body.scope === 'all' || body.ids == null;
  const idSet = scopeAll ? null : new Set((Array.isArray(body.ids) ? body.ids : []).map(String));
  if (idSet && !idSet.size) return res.status(400).json({ error: 'Cakupan kosong, tidak ada profil yang disinkron.' });
  const st = loadSettings();
  const global = st.macroGlobal ? normMacroGlobal(st.macroGlobal) : ensureMacroGlobal();
  if (!global) return res.status(400).json({ error: 'Makro Global belum ada, simpan dulu lewat 🎵 Makro Global.' });
  saveSettings({ macroGlobal: global, macroGlobalUnified: true });
  const fields = macroFieldsOf(global);
  const pickOf = {
    'auto-play': ['macroAutoOn', 'macroNonPause'],
    'follow-like': ['macroAutoOn', 'macroSearchTitle', 'macroSongTitle', 'macroLikeSongs'],
    shuffle: ['macroAutoOn', 'macroShuffleLoop'],
    penjaga: ['macroAutoOn', 'macroPenjaga', 'macroSongTitle', 'macroLikeSongs'],
  };
  const onOf = {
    'auto-play': !!fields.macroAutoOn && !!fields.macroNonPause,
    'follow-like': !!fields.macroAutoOn && !!fields.macroSearchTitle,
    shuffle: !!fields.macroAutoOn && fields.macroShuffleLoop !== false,
    penjaga: !!fields.macroAutoOn && fields.macroPenjaga !== false,
  };
  const offKinds = kinds.filter((k) => !onOf[k]);
  const runKinds = kinds.filter((k) => onOf[k]);
  const list = load();
  const scoped = idSet ? list.filter((p) => idSet.has(String(p.id))) : list;
  if (!scoped.length) return res.status(400).json({ error: 'Profil cakupan tidak ditemukan.' });
  let reset = 0, skippedStopped = 0;
  const targets = [];
  for (const prof of scoped) {
    for (const k of kinds) for (const f of pickOf[k]) prof[f] = fields[f];
    if (runKinds.includes('follow-like') && prof.macroDone) { delete prof.macroDone; reset++; }
    if (running.has(prof.id)) targets.push(prof);
    else if (runKinds.some((k) => k !== 'follow-like')) skippedStopped++;
  }
  save(list);
  // Semua 4 perintah = makro penuh sekali antre; sebagian = antre
  // per perintah (tidak hilang, status antrian per profil terlihat).
  // Nomor urut Sinkron per profil berjalan: label 1/N..N/N di
  // Status tiap profil + ringkasan menu global (sedang: nama).
  const syncRunId = Date.now();
  const liveTargets = targets.filter((p) => macroSettings(p).autoOn);
  const syncIndex = new Map(liveTargets.map((p, i) => [p.id, i + 1]));
  const syncOf = (p) => ({
    runId: syncRunId, index: syncIndex.get(p.id) || 0, total: liveTargets.length,
    kindsTotal: runKinds.length === 4 ? 1 : Math.max(1, runKinds.length),
  });
  let live = 0;
  if (runKinds.length === 4) live = queueMacroAfterSave(targets, syncOf);
  else for (const k of runKinds) live = Math.max(live, queueMacroRescan(targets, k, syncOf));
  res.json({
    ok: true, kinds, kind: kinds.length === 1 ? kinds[0] : 'all',
    commandOn: runKinds.length > 0, offKinds, global,
    counts: macroGlobalCounts(list), total: scoped.length,
    live, skippedOff: offKinds.length ? scoped.length : 0, skippedStopped, reset,
    syncRunId, syncTargets: liveTargets.map((p, i) => ({ id: p.id, name: p.name, index: i + 1 })),
  });
});

app.post('/api/profiles/resolution', (req, res) => {
  const ids = new Set(req.body.ids || []), list = load();
  const follow = !!req.body.followScreen, w = Math.round(Number(req.body.width)), h = Math.round(Number(req.body.height));
  if (!follow && !(w > 0 && h > 0)) return res.status(400).json({ error: 'Isi lebar dan tinggi' });
  let updated = 0;
  for (const p of list) {
    if (!ids.has(p.id)) continue;
    p.followScreen = follow;
    if (!follow) { p.width = w; p.height = h; }
    p.winWidth = p.winHeight = ''; // ukuran jendela custom akan menimpa resolusi, jadi dikosongkan
    updated++;
  }
  save(list);
  res.json({ updated });
});

app.post('/api/profiles/window', (req, res) => {
  const ids = new Set(req.body.ids || []), list = load();
  const rawW = req.body.winWidth, rawH = req.body.winHeight;
  const [W, H] = normWinSize(rawW, rawH);
  const bothEmpty = (rawW === '' || rawW == null) && (rawH === '' || rawH == null);
  if (!bothEmpty && !W) return res.status(400).json({ error: 'Isi lebar (200-7680) dan tinggi (100-4320) jendela, atau kosongkan keduanya' });
  let updated = 0;
  for (const p of list) {
    if (!ids.has(p.id)) continue;
    p.winWidth = W; p.winHeight = H;
    if (W) p.followScreen = false;
    updated++;
  }
  save(list);
  res.json({ updated });
});

app.post('/api/profiles/zoom', async (req, res) => {
  const ids = new Set(idsOf(req)), list = load();
  const raw = req.body && req.body.zoom;
  const num = Number(raw);
  if (raw !== '' && raw != null && !(num >= 25 && num <= 200)) {
    return res.status(400).json({ error: 'Zoom harus antara 25% sampai 200%' });
  }
  const zoom = normZoom(raw);
  let updated = 0, live = 0;
  const liveCtx = [];
  for (const p of list) {
    if (!ids.has(p.id)) continue;
    p.zoom = zoom;
    updated++;
    if (running.has(p.id)) {
      const ctx = running.get(p.id);
      ctx.zoom = zoom;
      live++;
      liveCtx.push(ctx);
    }
  }
  save(list);
  // Profil berjalan langsung berubah (zoom asli, terverifikasi).
  const results = await Promise.all(liveCtx.map((ctx) =>
    applyZoomToContext(ctx, zoom || 100, { force: true }).catch(() => ({ ok: false }))));
  res.json({ updated, live, zoom: zoom || 100, zoomApplied: results.filter((r) => r.ok).length });
});

app.post('/api/profiles/proxy', (req, res) => {
  const list = load(), ids = idsOf(req);
  // Duplikat proxy yang sama (host:port+username) hanya dipakai sekali.
  const pxSeen = new Set();
  const px = (Array.isArray(req.body.proxies) ? req.body.proxies : []).filter((p) => {
    try {
      const n = normalizeProxyFields(p || {});
      const k = poolKey(n.host, n.port, n.proxyUsername || '');
      if (pxSeen.has(k)) return false;
      pxSeen.add(k); return true;
    } catch (e) { return true; }
  });
  if (!req.body.direct && !px.length) return res.status(400).json({ error: 'Isi minimal satu proxy' });
  const countryChanges = [], geoChanges = [];
  const applyTo = (i, p) => {
    const norm = normalizeProxyFields(p);
    list[i] = { ...list[i], proxyServer: norm.proxyServer, proxyUsername: norm.proxyUsername, proxyPassword: norm.proxyPassword, proxyProtocol: norm.proxyProtocol };
    if (norm.proxyServer) {
      // Pasang proxy = mode Proxy eksplisit + wajib proxy ON.
      list[i].connectionMode = 'proxy'; list[i].hadProxy = true; list[i].requireProxy = true;
    } else if (req.body.direct && req.body.confirmDirect === true && req.body.requireProxy === false) {
      // Direct massal hanya sah dengan konfirmasi eksplisit user.
      list[i].connectionMode = 'direct'; list[i].requireProxy = false;
    } else {
      // Proxy dikosongkan tanpa konfirmasi Direct: mode belum dipilih,
      // Start/Cek IP menunggu pilihan user (bukan direct diam-diam).
      list[i].connectionMode = ''; list[i].requireProxy = true;
    }
    // Label negara + GPS + timezone profil mengikuti IP proxy yang
    // diterapkan (dinormalisasi, UK/English -> GB; koordinat kota dari
    // hasil cek, atau ibu kota sebagai perkiraan bila hanya negara yang
    // diketahui). Lokasi proxy tak diketahui -> label/GPS lama tetap.
    // Bahasa & nama profil tidak diubah. Profil berjalan: berlaku saat
    // Start berikutnya (tidak di-restart paksa).
    const from = normCountry(list[i].country);
    const geo = applyProxyGeo(list[i], p);
    if (geo && from !== geo.country) countryChanges.push({ name: list[i].name, from: from || '?', to: geo.country });
    if (geo) geoChanges.push({ name: list[i].name, city: geo.city, country: geo.country, timezone: geo.timezone, locale: geo.locale, approx: geo.approx, running: running.has(list[i].id) });
    delete list[i].lastCheck;
    if (!norm.proxyServer) delete list[i].proxyGeo;
  };
  try {
    if (req.body.direct) {
      if (req.body.requireProxy === false && req.body.confirmDirect !== true) {
        return res.status(400).json({ error: 'Mode Direct (IP asli terbaca) harus dikonfirmasi eksplisit dulu.' });
      }
      let n = 0;
      for (const id of ids) {
        const i = list.findIndex((x) => x.id === id);
        if (i < 0) continue;
        applyTo(i, { proxyServer: '', proxyUsername: '', proxyPassword: '', proxyProtocol: 'http' }); n++;
      }
      save(list);
      return res.json({ updated: n, skipped: [], summary: [] });
    }
    // Pembagian sesuai negara, otomatis merata (proxy-assign.js): proxy
    // yang diceklis dibagi semerata mungkin ke profil terpilih, tanpa opsi
    // jumlah profil per proxy. matchCountry bawaan ON: profil hanya dapat
    // proxy negara yang sama; negara tanpa proxy -> dilewati + dilaporkan.
    const profs = [];
    for (const id of ids) {
      const p = list.find((x) => x.id === id);
      if (!p) continue;
      profs.push({
        id: p.id, name: p.name,
        country: normCountry(p.country || (p.lastCheck && p.lastCheck.ok && p.lastCheck.country) || (p.lastGeo && p.lastGeo.country) || ''),
      });
    }
    const result = assignProxies(profs, px.map((p) => ({
      country: normCountry(p && p.country), type: (p && (p.type || p.ipType)) || '',
    })), { matchCountry: req.body.matchCountry !== false });
    for (const a of result.assignments) {
      const i = list.findIndex((x) => x.id === a.profileId);
      if (i >= 0) applyTo(i, px[a.proxyIndex]);
    }
    if (result.assignments.length) save(list);
    // Proxy yang diterapkan ikut sinkron ke daftar tersimpan (dedupe
    // host:port+username; yang sudah ada diperbarui, bukan duplikat).
    for (const a of result.assignments) {
      const p = px[a.proxyIndex];
      const i = list.findIndex((x) => x.id === a.profileId);
      if (i >= 0) syncPoolFromProfile(list[i], {
        ipType: (p && (p.type || p.ipType)) || '', country: p && p.country,
        city: p && p.city, lat: p && p.lat, lon: p && p.lon, timezone: p && p.timezone,
        ms: p && p.ms, protocol: list[i].proxyProtocol, ok: true,
      });
    }
    res.json({ updated: result.assignments.length, skipped: result.skipped, summary: result.summary, countryChanges, geoChanges });
  } catch (e) { return res.status(400).json({ error: e.message }); }
});

// Normalisasi negara menyeluruh: varian nama/typo -> kode ISO 2 huruf,
// supaya negara yang sama tidak berceceran jadi grup/pill terpisah
// (mis. "sweeden" + "SE" + "Swedia" semua jadi SE). Negara tak dikenal
// dibiarkan apa adanya. Berlaku saat load/save/restore/pindah negara,
// jadi data lama ikut menyatu otomatis tanpa pindah manual.
const COUNTRY_ALIASES = {
  sweeden: 'SE', sweden: 'SE', swedia: 'SE', sverige: 'SE', swedish: 'SE', svenska: 'SE',
  germany: 'DE', jerman: 'DE', deutschland: 'DE', german: 'DE', deutsch: 'DE',
  france: 'FR', prancis: 'FR', perancis: 'FR', french: 'FR', francais: 'FR', 'français': 'FR',
  singapore: 'SG', singapura: 'SG', singaporean: 'SG',
  indonesia: 'ID', indo: 'ID', indonesian: 'ID', 'bahasa indonesia': 'ID',
  uk: 'GB', inggris: 'GB', england: 'GB', 'great britain': 'GB', britain: 'GB', 'united kingdom': 'GB', english: 'GB', british: 'GB',
  netherlands: 'NL', belanda: 'NL', holland: 'NL', dutch: 'NL',
  japan: 'JP', jepang: 'JP', korea: 'KR', 'south korea': 'KR', 'korea selatan': 'KR',
  malaysia: 'MY', australia: 'AU', canada: 'CA', kanada: 'CA',
  switzerland: 'CH', swiss: 'CH', italy: 'IT', italia: 'IT',
  spain: 'ES', spanyol: 'ES', poland: 'PL', polandia: 'PL',
  norway: 'NO', norwegia: 'NO', finland: 'FI', finlandia: 'FI',
  'new zealand': 'NZ', 'selandia baru': 'NZ',
  america: 'US', 'united states': 'US', 'amerika serikat': 'US', usa: 'US',
  thailand: 'TH', vietnam: 'VN', philippines: 'PH', filipina: 'PH',
  india: 'IN', brazil: 'BR', brasil: 'BR', russia: 'RU', rusia: 'RU',
  turkey: 'TR', turki: 'TR', austria: 'AT', belgium: 'BE', belgia: 'BE',
  denmark: 'DK', ireland: 'IE', irlandia: 'IE', portugal: 'PT',
  czech: 'CZ', 'czech republic': 'CZ', ceko: 'CZ', hungary: 'HU', hongaria: 'HU',
  romania: 'RO', rumania: 'RO', greece: 'GR', yunani: 'GR',
  china: 'CN', taiwan: 'TW', 'hong kong': 'HK', hongkong: 'HK',
  'united arab emirates': 'AE', uae: 'AE', emirat: 'AE',
  'saudi arabia': 'SA', 'arab saudi': 'SA', ukraine: 'UA', ukraina: 'UA',
  'united states of america': 'US', espana: 'ES', turkiye: 'TR',
  deu: 'DE', fra: 'FR', gbr: 'GB', sgp: 'SG', swe: 'SE', idn: 'ID',
  nld: 'NL', jpn: 'JP', kor: 'KR', mys: 'MY', aus: 'AU', can: 'CA',
  che: 'CH', ita: 'IT', esp: 'ES', pol: 'PL', nor: 'NO', fin: 'FI',
  nzl: 'NZ', usa3: 'US', tha: 'TH', vnm: 'VN', phl: 'PH', ind: 'IN',
  bra: 'BR', rus: 'RU', tur: 'TR', aut: 'AT', bel: 'BE', dnk: 'DK',
  irl: 'IE', prt: 'PT', cze: 'CZ', hun: 'HU', rou: 'RO', grc: 'GR',
  chn: 'CN', twn: 'TW', hkg: 'HK', are: 'AE', sau: 'SA', ukr: 'UA',
};
const normCountry = (v) => {
  const s = String(v || '').trim();
  if (!s) return '';
  // Kode bahasa-negara (en-GB, en_gb, de-DE) -> negaranya. "en" saja
  // ambigu (bisa negara mana pun) jadi tidak dipetakan ke GB.
  const loc = s.match(/^[a-z]{2,3}[-_]([a-z]{2})$/i);
  if (loc) return COUNTRY_ALIASES[loc[1].toLowerCase()] || loc[1].toUpperCase();
  if (/^[a-z]{2}$/i.test(s)) return COUNTRY_ALIASES[s.toLowerCase()] || s.toUpperCase();
  const key = s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  return COUNTRY_ALIASES[key] || COUNTRY_ALIASES[s.toLowerCase()] || s;
};
// Samakan country (+ lastCheck/lastGeo) semua profil ke kode ISO.
const normalizeCountries = (list) => {
  if (!Array.isArray(list)) return list;
  for (const p of list) {
    if (!p || typeof p !== 'object') continue;
    if ('country' in p) p.country = normCountry(p.country);
    if (p.lastCheck && p.lastCheck.country) p.lastCheck.country = normCountry(p.lastCheck.country);
    if (p.lastGeo && p.lastGeo.country) p.lastGeo.country = normCountry(p.lastGeo.country);
    if (p.proxyGeo && p.proxyGeo.country) p.proxyGeo.country = normCountry(p.proxyGeo.country);
  }
  return scrubDirectChecks(list);
};

app.post('/api/profiles/country', (req, res) => {
  const ids = new Set(idsOf(req)), list = load();
  const country = normCountry(req.body && req.body.country);
  // Kembalikan ID yang berhasil dipindah supaya dashboard bisa melepas
  // ceklisnya; ID yang tidak ketemu (gagal) tetap terceklis.
  const updatedIds = [];
  for (const p of list) {
    if (!ids.has(p.id)) continue;
    p.country = country;
    updatedIds.push(p.id);
  }
  save(list);
  res.json({ updated: updatedIds.length, updatedIds });
});

const normStartUrl = (raw) => {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return s;
  return 'https://' + s;
};
const normStartUrls = (raw) => String(raw || '').split(/\r?\n/).map(normStartUrl).filter(Boolean).join('\n');

app.post('/api/profiles/url', async (req, res) => {
  const list = load(), ids = idsOf(req);
  const clear = !!(req.body && req.body.clear);
  const allTabs = !!(req.body && req.body.allTabs);
  const urls = Array.isArray(req.body && req.body.urls) ? req.body.urls.map(normStartUrl).filter(Boolean) : [];
  if (!clear && !urls.length) return res.status(400).json({ error: 'Isi minimal satu URL' });
  let n = 0, navigated = 0;
  for (const id of ids) {
    const i = list.findIndex((x) => x.id === id);
    if (i < 0) continue;
    const profUrls = clear ? [] : (allTabs ? urls : [urls[n % urls.length]]);
    list[i].startUrl = profUrls.join('\n');
    delete list[i].lastUrls;
    if (running.has(id)) {
      const ctx = running.get(id);
      if (clear) {
        ctx.skipSaveUrls = true;
      } else {
        ctx.skipSaveUrls = false;
        ctx.lastUrls = [...profUrls];
        navigated++;
        (async () => {
          try {
            const pages = ctx.pages();
            for (let idx = 0; idx < profUrls.length; idx++) {
              const pg = pages[idx] || (await ctx.newPage());
              pg.goto(profUrls[idx], { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => console.error('bulk goto', profUrls[idx], e && e.message));
            }
          } catch (e) { console.error('bulk goto', e && e.message); }
        })();
      }
    }
    n++;
  }
  save(list);
  res.json({ updated: n, navigated });
});

app.post('/api/profiles', (req, res) => {
  const list = load();
  const p = {
    id: crypto.randomUUID(),
    seed: 1000001 + Math.floor(Math.random() * 2000000000),
    createdAt: new Date().toISOString(),
    width: 1366, height: 768, browser: '',
    canvasNoise: true, autoGeo: true, webrtcMode: 'proxy', saveCookies: true,
    titlePrefix: false, // judul tab normal (ikon speaker Chrome penanda play)
    ...pick(req.body),
  };
  if ('country' in p) p.country = normCountry(p.country);
  if ('startUrl' in p) p.startUrl = normStartUrls(p.startUrl);
  if ('zoom' in p) p.zoom = normZoom(p.zoom);
  applyWinSize(p);
  p.browser = normBrowser(p.browser);
  p.browserLock = normBrowser(p.browserLock);
  if ('deviceMemory' in p) p.deviceMemory = normDeviceMemory(p.deviceMemory, p.os);
  if ('titlePrefix' in p) p.titlePrefix = !!p.titlePrefix;
  p.ramGuard = normRamGuardField(p.ramGuard);
  p.ramLimitMB = normRamLimitMB(p.ramLimitMB, 0);
  p.ramMode = normRamMode(p.ramMode, '');
  applyMacroFields(p, p); // normalisasi boolean makro + judul (bawaan OFF)
  // Profil baru mengikuti makro global, kecuali dinyatakan sendiri.
  if (!('macroFollowGlobal' in (req.body || {}))) p.macroFollowGlobal = true;
  applyTimerRandomFields(p, p); // range acak buka/tutup (menit, bawaan 0-0)
  p.requireProxy = p.requireProxy !== false; // wajib proxy bawaan ON
  if (p.proxyGeo) { const g = proxyGeoOf(p.proxyGeo); if (g) { p.proxyGeo = g; if (g.timezone) p.timezone = g.timezone; } else delete p.proxyGeo; }
  const poolErr = applyPoolChoice(p, req.body);
  if (poolErr) return res.status(400).json({ error: poolErr });
  try { Object.assign(p, normalizeProxyFields(p)); } catch (e) { return res.status(400).json({ error: e.message }); }
  delete p.ambiguous; delete p.host; delete p.port;
  // Profil baru bawaan mode Proxy; Direct hanya dengan konfirmasi.
  if (!('connectionMode' in (req.body || {})) && !p.proxyServer) p.connectionMode = 'proxy';
  const modeErr = normalizeConnectionMode(p, req.body, null);
  if (modeErr) return res.status(400).json({ error: modeErr });
  if (!p.name) p.name = `Profile ${list.length + 1}`;
  list.push(p);
  save(list);
  // Proxy manual profil baru ikut masuk daftar tersimpan (sinkron).
  const poolSync = syncPoolFromProfile(p, req.body && req.body.proxyCheck);
  res.status(201).json({ ...withStatus(p), poolSync });
});

app.put('/api/profiles/:id', async (req, res) => {
  const list = load();
  const i = list.findIndex((p) => p.id === req.params.id);
  if (i < 0) return res.status(404).json({ error: 'Not found' });
  const patch = pick(req.body);
  if ('country' in patch) patch.country = normCountry(patch.country);
  if ('startUrl' in patch) patch.startUrl = normStartUrls(patch.startUrl);
  if ('zoom' in patch) patch.zoom = normZoom(patch.zoom);
  if ('winWidth' in patch || 'winHeight' in patch) {
    const mw = 'winWidth' in patch ? patch.winWidth : list[i].winWidth;
    const mh = 'winHeight' in patch ? patch.winHeight : list[i].winHeight;
    const [W, H] = normWinSize(mw, mh);
    const bothEmpty = (mw === '' || mw == null) && (mh === '' || mh == null);
    if (!bothEmpty && !W) return res.status(400).json({ error: 'Isi lebar (200-7680) dan tinggi (100-4320) jendela, atau kosongkan keduanya' });
    patch.winWidth = W; patch.winHeight = H;
    if (W) patch.followScreen = false;
  }
  if ('browser' in patch) patch.browser = normBrowser(patch.browser);
  if ('browserLock' in patch) patch.browserLock = normBrowser(patch.browserLock);
  if ('deviceMemory' in patch) patch.deviceMemory = normDeviceMemory(patch.deviceMemory, patch.os || list[i].os);
  if ('titlePrefix' in patch) patch.titlePrefix = !!patch.titlePrefix;
  if ('requireProxy' in patch) patch.requireProxy = patch.requireProxy !== false;
  if ('ramGuard' in patch) patch.ramGuard = normRamGuardField(patch.ramGuard);
  if ('ramLimitMB' in patch) patch.ramLimitMB = normRamLimitMB(patch.ramLimitMB, 0);
  if ('ramMode' in patch) patch.ramMode = normRamMode(patch.ramMode, '');
  applyMacroFields(patch, patch);
  if (['randomMin','randomMax','randomOpenMin','randomOpenMax','randomCloseMin','randomCloseMax'].some((k) => k in patch)) applyTimerRandomFields(patch, { ...list[i], ...patch });
  if (patch.proxyPassword === '••••••') patch.proxyPassword = list[i].proxyPassword || '';
  if ('proxyServer' in patch || 'proxyUsername' in patch || 'proxyPassword' in patch || 'proxyProtocol' in patch) {
    try {
      const norm = normalizeProxyFields({ ...list[i], ...patch });
      patch.proxyServer = norm.proxyServer; patch.proxyUsername = norm.proxyUsername;
      patch.proxyPassword = norm.proxyPassword; patch.proxyProtocol = norm.proxyProtocol;
    } catch (e) { return res.status(400).json({ error: e.message }); }
  }
  // Selama terkunci, pilihan browser tidak bisa diganti lewat Edit Profil;
  // buka kunci dulu lewat tombol kunci / endpoint browser-lock.
  if (lockedBrowser(list[i]) && !('browserLock' in patch && !patch.browserLock)) delete patch.browser;
  if ('startUrl' in patch && patch.startUrl !== (list[i].startUrl || '')) {
    delete list[i].lastUrls;
    if (running.has(req.params.id)) running.get(req.params.id).skipSaveUrls = true;
  }
  if ('proxyGeo' in patch) { const g = proxyGeoOf(patch.proxyGeo); if (g) { patch.proxyGeo = g; if (g.timezone) patch.timezone = g.timezone; } else delete patch.proxyGeo; }
  // Pilihan dari daftar proxy tersimpan menang atas field manual:
  // kredensial + geo diambil server-side dari pool.
  const poolErr = applyPoolChoice(patch, req.body);
  if (poolErr) return res.status(400).json({ error: poolErr });
  {
    const merged = { ...list[i], ...patch };
    const modeErr = normalizeConnectionMode(merged, req.body, list[i]);
    if (modeErr) return res.status(400).json({ error: modeErr });
    patch.connectionMode = merged.connectionMode;
    patch.requireProxy = merged.requireProxy;
    if (merged.hadProxy) patch.hadProxy = true;
  }
  list[i] = { ...list[i], ...patch };
  if ('proxyServer' in patch && !String(patch.proxyServer || '').trim()) {
    delete list[i].lastCheck; delete list[i].proxyGeo;
  }
  if ('zoom' in patch && running.has(req.params.id)) {
    const ctx = running.get(req.params.id);
    ctx.zoom = list[i].zoom;
    await applyZoomToContext(ctx, ctx.zoom || 100, { force: true }).catch(() => {});
  }
  save(list);
  // Timer dari Edit Profil langsung berlaku (dulu hanya tersimpan,
  // timer berjalan tidak berubah sampai Stop-Start).
  if (['timerOn', 'onMinutes', 'offMinutes', 'loopCount', 'randomMin', 'randomMax'].some((k) => k in patch)) {
    applyTimerRandomFields(list[i], list[i]); applyTimerSettings(list[i]);
  }
  // Simpan Edit Profil yang memuat field makro = perintah eksplisit:
  // profil berjalan langsung menjalankannya sekarang, walau nilainya
  // sama dengan sebelumnya (idempoten, lagu jalan tidak di-toggle).
  // PUT tanpa field makro (mis. kunci browser) tidak memicu makro.
  const macroFieldsSent = ['macroAutoOn','macroNonPause','macroSearchTitle','macroShuffleLoop','macroPenjaga','macroSongTitle','macroLikeSongs','macroFollowGlobal']
    .some((k) => k in patch);
  if (macroFieldsSent) queueMacroAfterSave([list[i]]);
  // Proxy hasil edit sinkron ke daftar tersimpan: entri yang sama
  // diperbarui (dedupe host:port+username), bukan duplikat. Direct/
  // kosong tidak menghapus entri pool.
  const poolSync = ('proxyServer' in patch || (req.body && req.body.proxyPoolId))
    ? syncPoolFromProfile(list[i], req.body && req.body.proxyCheck)
    : null;
  res.json({ ...withStatus(list[i]), poolSync });
});

app.delete('/api/profiles/:id', async (req, res) => {
  const { id } = req.params;
  if (!load().some((p) => p.id === id)) return res.status(404).end();
  timers.delete(id); pendingActions.delete(id); ramState.delete(id); resetTimerLoopDone(id);
  { const ms = macroState.get(id); if (ms && ms.timer) clearTimeout(ms.timer); macroState.delete(id); }
  if (running.has(id)) await running.get(id).close().catch(() => {});
  save(load().filter((p) => p.id !== id));
  fs.rmSync(path.join(PROFILES_DIR, id), { recursive: true, force: true });
  fs.rmSync(cookieFile(id), { force: true });
  res.status(204).end();
});

function findChromeExecutable() { return findBrowserExecutable('chrome'); }
function findEdgeExecutable() { return findBrowserExecutable('edge'); }

// Tentukan executable/channel untuk Start. Chrome & Edge memakai channel Playwright
// seperti perilaku lama (kunci cookie & Widevine konsisten dengan Login Manual;
// Chrome+ekstensi tetap Chromium bawaan Playwright). Brave/Opera/Opera GX/Vivaldi
// memakai executablePath hasil deteksi. Bila browser pilihan profil tidak terinstall:
// fallback default global -> Chrome terdeteksi -> Chromium bawaan Playwright.
function resolveLaunchExecutable(profile, extArgs) {
  const lockId = lockedBrowser(profile);
  if (lockId) {
    // Terkunci: hanya browser ini, tanpa fallback ke browser lain.
    const exe = findBrowserExecutable(lockId);
    if (!exe) throw lockedMissingError(lockId);
    if (lockId === 'edge') return { channel: 'msedge', browserId: 'edge', exe };
    if (lockId === 'chrome') return extArgs
      ? { browserId: 'chromium', exe: null } // Chrome+ekstensi: Chromium bawaan
      : { channel: 'chrome', browserId: 'chrome', exe };
    return { executablePath: exe, browserId: lockId, exe };
  }
  const wanted = effectiveBrowser(profile);
  const chain = [...new Set([wanted, loadSettings().defaultBrowser, 'chrome'])];
  for (const id of chain) {
    const exe = findBrowserExecutable(id);
    if (id === 'edge') { if (exe) return { channel: 'msedge', browserId: 'edge', exe }; continue; }
    if (id === 'chrome') {
      if (extArgs) return { browserId: 'chromium', exe: null };
      if (exe) return { channel: 'chrome', browserId: 'chrome', exe };
      continue;
    }
    if (exe) return { executablePath: exe, browserId: id, exe };
    console.warn(`Browser ${browserLabel(id)} tidak terinstall, mencoba fallback berikutnya.`);
  }
  return { browserId: 'chromium', exe: null }; // Chromium bawaan Playwright
}

// Kunci / buka kunci browser profil. { lock: true } mengunci ke browser
// efektif saat ini; { lock: false } membuka kunci (kembali ikut pilihan
// per profil / default global).
app.post('/api/profiles/:id/browser-lock', (req, res) => {
  const list = load();
  const i = list.findIndex((x) => x.id === req.params.id);
  if (i < 0) return res.status(404).json({ error: 'Not found' });
  if (req.body && req.body.lock) {
    const id = effectiveBrowser(list[i]);
    if (!findBrowserExecutable(id)) {
      return res.status(400).json({ error: `${browserLabel(id)} tidak terinstall di PC ini, jadi profil tidak bisa dikunci ke browser itu. Install dulu atau pilih browser lain.` });
    }
    list[i].browserLock = id;
  } else {
    list[i].browserLock = '';
  }
  save(list);
  res.json(withStatus(list[i]));
});

// ---------- Hapus History + cache per profil (v2) ----------
// Hanya history & cache di user-data-dir profil ini yang dihapus; cookies/
// login, bookmark, password, ekstensi, Local/Session Storage, IndexedDB,
// Preferences, Web Data, dan Favicons TIDAK disentuh (login tetap aman,
// ikon bookmark tetap ada). Pencarian rekursif terbatas dengan allowlist
// nama persis (struktur bisa root/Default/beda antar-browser), symlink
// tidak diikuti, dan semua target wajib di dalam folder profil terdaftar.
const CLEAR_HISTORY_FILES = new Set([
  'History', 'History-journal', 'Visited Links',
  'Top Sites', 'Top Sites-journal', 'Shortcuts', 'Shortcuts-journal',
]);
const CLEAR_CACHE_DIRS = new Set([
  'Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'DawnGraphiteCache',
  'DawnWebGPUCache', 'GrShaderCache', 'ShaderCache', 'CacheStorage',
  'ScriptCache', 'blob_storage', 'Media Cache',
]);
// Folder yang tidak perlu dimasuki saat mencari target (isinya dipertahankan).
// 'Service Worker' sengaja TIDAK di sini: CacheStorage/ScriptCache di
// dalamnya adalah target, file lain di dalamnya tidak disentuh.
const CLEAR_SKIP_DIRS = new Set([
  'Extensions', 'Local Extension Settings', 'Sync Extension Settings',
  'Local Storage', 'Session Storage', 'IndexedDB', 'WidevineCdm',
  'Network', 'File System', 'databases', 'shared_proto_db',
]);

function dirSizeNoFollow(p) {
  let total = 0;
  let st;
  try { st = fs.lstatSync(p); } catch (e) { return 0; }
  if (st.isSymbolicLink() || st.isFile()) return st.size || 0;
  if (!st.isDirectory()) return 0;
  let names = [];
  try { names = fs.readdirSync(p); } catch (e) { return 0; }
  for (const n of names) total += dirSizeNoFollow(path.join(p, n));
  return total;
}

function collectClearTargets(root, cacheOnly = false) {
  const targets = [];
  const walk = (dir, depth) => {
    if (depth > 5) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) continue; // jangan ikuti/hapus lewat symlink
      if (ent.isDirectory()) {
        if (CLEAR_CACHE_DIRS.has(ent.name)) { targets.push(full); continue; }
        if (CLEAR_SKIP_DIRS.has(ent.name)) continue;
        walk(full, depth + 1);
      } else if (!cacheOnly && ent.isFile() && CLEAR_HISTORY_FILES.has(ent.name)) {
        targets.push(full);
      }
    }
  };
  walk(root, 0);
  return targets;
}

app.post('/api/profiles/:id/clear-history', (req, res) => {
  const p = load().find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found' });
  if (running.has(p.id) || manualRunning.has(p.id)) {
    return res.status(409).json({ error: 'Profil ini sedang terbuka. Tutup profil dulu (Stop / tutup jendela Login Manual), lalu klik Hapus History lagi.' });
  }
  if (timers.has(p.id)) {
    return res.status(409).json({ error: 'Timer profil ini sedang aktif. Matikan timer / Stop profil dulu, lalu klik Hapus History lagi.' });
  }
  const r = clearProfileFiles(p, false);
  res.status(r.code).json(r.body);
});

// Dipakai endpoint Hapus History (cacheOnly=false) dan auto-restart RAM
// (cacheOnly=true: HANYA cache, history/cookies/login tidak disentuh).
function clearProfileFiles(p, cacheOnly) {
  const profilesRoot = path.resolve(PROFILES_DIR);
  const profileDir = path.resolve(profilesRoot, p.id);
  if (!profileDir.startsWith(profilesRoot + path.sep)) {
    return { code: 400, body: { error: 'Folder profil tidak valid.' } };
  }
  if (!fs.existsSync(profileDir)) {
    return { code: 200, body: { ok: true, removed: 0, freedBytes: 0, errors: [], note: 'Folder profil belum ada (profil belum pernah dibuka).' } };
  }
  // Tolak bila folder profil sendiri berupa symlink keluar dari PROFILES_DIR.
  try {
    const realRoot = fs.realpathSync(profilesRoot);
    const realDir = fs.realpathSync(profileDir);
    if (!realDir.startsWith(realRoot + path.sep)) {
      return { code: 400, body: { error: 'Folder profil menunjuk ke luar folder data; penghapusan dibatalkan demi keamanan.' } };
    }
  } catch (e) {
    return { code: 500, body: { error: 'Tidak bisa memeriksa folder profil: ' + String(e.message || e).split('\n')[0] } };
  }

  const targets = collectClearTargets(profileDir, cacheOnly)
    .filter((t) => path.resolve(t).startsWith(profileDir + path.sep));
  let removed = 0;
  let freedBytes = 0;
  const errors = [];
  for (const t of targets) {
    const size = dirSizeNoFollow(t);
    try {
      fs.rmSync(t, { recursive: true, force: false, maxRetries: 2, retryDelay: 200 });
      removed++;
      freedBytes += size;
    } catch (e) {
      const rel = path.relative(profileDir, t);
      const locked = ['EBUSY', 'EPERM', 'EACCES'].includes(e.code);
      errors.push({
        path: rel,
        error: locked
          ? `${rel} terkunci (mungkin browser profil ini masih terbuka di luar aplikasi). Tutup browser itu lalu coba lagi.`
          : `${rel}: ${String(e.message || e).split('\n')[0]}`,
      });
    }
  }
  return { code: 200, body: { ok: errors.length === 0, removed, freedBytes, errors } };
}

app.post('/api/profiles/:id/manual-login', async (req, res) => {
  const list = load();
  const idx = list.findIndex((x) => x.id === req.params.id);
  if (idx < 0) return res.status(404).json({ error: 'Not found' });
  const p = list[idx];
  if (proxyGuardBlocked(p)) { proxyBlockState.set(p.id, { at: Date.now(), reason: proxyGuardError(p).message }); return res.status(409).json({ error: proxyGuardError(p).message }); }
  if (running.has(p.id)) return res.status(409).json({ error: 'Stop profil dulu sebelum membuka Login Manual.' });
  if (manualRunning.has(p.id)) return res.status(409).json({ error: 'Jendela Login Manual untuk profil ini sudah terbuka.' });

  const reqBrowser = req.body && BROWSER_IDS.includes(req.body.browser) ? req.body.browser : null;
  const lockId = lockedBrowser(p);
  if (lockId && reqBrowser && reqBrowser !== lockId) {
    return res.status(409).json({ error: `Profil ini terkunci ke ${browserLabel(lockId)}. Login Manual hanya bisa memakai ${browserLabel(lockId)}; buka kunci dulu bila ingin ganti browser.` });
  }
  const loginBrowser = lockId || reqBrowser || effectiveBrowser(p);
  const exe = findBrowserExecutable(loginBrowser);
  if (!exe) {
    return res.status(404).json({ error: lockId
      ? lockedMissingError(lockId).message
      : `${browserLabel(loginBrowser)} tidak ditemukan di PC ini. Install dulu atau pilih browser lain.` });
  }
  // Login Manual otomatis mengunci profil ke browser yang dipakai login
  // (mis. login Google di Chrome -> profil terkunci Chrome, bukan Edge),
  // agar Start berikutnya selalu membuka browser yang sama.
  if (p.browser !== loginBrowser || p.browserLock !== loginBrowser) {
    p.browser = loginBrowser;
    p.browserLock = loginBrowser;
    save(list);
  }

  const profileDir = path.join(PROFILES_DIR, p.id);
  fs.mkdirSync(profileDir, { recursive: true });

  let proxyServer = null;
  let cleanup = async () => {};
  try {
    if (p.proxyServer) {
      const rp = await resolveProxy(p);
      cleanup = rp.cleanup;
      if (rp.proxy && rp.proxy.server) {
        if (rp.proxy.username || rp.proxy.password) {
          const u = new URL(rp.proxy.server);
          u.username = rp.proxy.username || '';
          u.password = rp.proxy.password || '';
          const localUrl = await ProxyChain.anonymizeProxy(u.toString());
          proxyServer = localUrl;
          const prevCleanup = cleanup;
          cleanup = async () => { await ProxyChain.closeAnonymizedProxy(localUrl, true).catch(() => {}); await prevCleanup(); };
        } else {
          proxyServer = rp.proxy.server;
        }
      }
    }
    // Konsisten dengan Start: UA dari browser+versi yang sama, bahasa dari
    // geo IP (proxy/direct) bila bisa, policy WebRTC & ukuran jendela profil.
    const osKey = p.os || osFromPlatform(p.platform) || HOST_OS;
    const isMobileOs = osKey === 'android' || osKey === 'ios';
    let manualLocale = p.locale || '';
    try {
      const rp2 = await resolveProxy(p);
      try {
        const geo = await detectGeo(rp2.proxy, !!p.proxyServer);
        manualLocale = COUNTRY_LOCALE[geo.country] || manualLocale || 'en-US';
      } finally { await rp2.cleanup(); }
    } catch (e) {
      if (p.proxyServer) {
        await cleanup().catch(() => {});
        return res.status(409).json({ error: `Login Manual diblokir: proxy profil "${p.name}" tidak bisa konek (mungkin mati/expired). Isi/perpanjang proxy dulu. Detail: ${String(e.message || e).split('\n')[0]}` });
      }
      /* direct geo gagal: pakai locale profil */
    }
    const manualUA = buildUA(loginBrowser, osKey, p.deviceModel, versionInfoFor(loginBrowser, exe)).userAgent;
    // Tanpa flag blink-features/automation apa pun: Login Manual bebas
    // infobar unsupported dan navigator.webdriver native false.
    const args = [
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      `--user-agent=${manualUA}`,
      '--disable-features=WebGPU',
      '--autoplay-policy=no-user-gesture-required', // konsisten dgn Start
    ];
    if (manualLocale) {
      args.push(`--lang=${manualLocale}`);
      args.push(`--accept-lang=${languagesFor(manualLocale).join(',')}`);
      syncProfileLanguagePrefs(profileDir, manualLocale);
    }
    if ((p.webrtcMode || 'proxy') !== 'real') args.push(...WEBRTC_FLAGS);
    const mw = Number(p.winWidth) || (isMobileOs ? 430 : Number(p.width) || 0);
    const mh = Number(p.winHeight) || (isMobileOs ? 920 : Number(p.height) || 0);
    if (mw > 0 && mh > 0) args.push(`--window-size=${mw},${mh}`);
    if (proxyServer) args.push(`--proxy-server=${proxyServer}`);
    // Ekstensi suntik dashboard ikut dimuat di Login Manual (sama seperti
    // Start, tanpa --disable-extensions-except) agar wallet dll. muncul
    // konsisten dan ekstensi pasang langsung tetap jalan.
    const manExt = extensionArgs(p, profileDir);
    if (manExt) args.push(...manExt);
    args.push('https://accounts.google.com');

    const proc = spawn(exe, args, { stdio: 'ignore', detached: false });
    // Spawn berhasil: baru hapus cache cookie JSON lama agar Start
    // berikutnya membaca cookie login baru dari browser. Bila proxy/
    // spawn gagal di atas, cookie tersimpan tidak hilang.
    try { fs.renameSync(cookieFile(p.id), cookieFile(p.id) + '.pre-manual'); } catch (e) {}
    resetAccountState(p.id);
    manualRunning.set(p.id, { proc, cleanup, startedAt: Date.now() });
    proc.on('exit', () => {
      manualRunning.delete(p.id);
      cleanup().catch(() => {});
    });
    proc.on('error', () => {
      manualRunning.delete(p.id);
      cleanup().catch(() => {});
    });
    res.json({ ok: true, manualLogin: true, browser: loginBrowser, browserLock: p.browserLock });
  } catch (e) {
    await cleanup().catch(() => {});
    res.status(500).json({ error: String(e.message || e).split('\n')[0] });
  }
});

async function doStartProfile(p, opts = {}) {
  if (manualRunning.has(p.id)) { const e = new Error('Tutup jendela Login Manual dulu sebelum klik Start.'); e.status = 409; throw e; }
  // Proxy dicek dulu: mati -> ganti otomatis dari pool negara sama;
  // tidak ada pengganti -> Start ditolak, tidak pernah Direct.
  const ensured = await ensureLiveProxy(p, opts.ensure || {});
  p = ensured.profile;
  const ctx = await launch(p, opts.launch || {});
  ctx.proxySwapped = !!ensured.swapped; ctx.proxySlow = !!ensured.slow;
  { const st = ramStateOf(p.id); st.overCount = 0; st.overSince = 0; st.cancelRestart = false; st.lastError = ''; st.peakBytes = null; st.peakAt = 0; st.stagedLightAt = 0; }
  if (!(opts.preserveTimer && timers.has(p.id))) startTimer(p);
  { const l0 = load(), j = l0.findIndex((x) => x.id === p.id); if (j >= 0 && l0[j].lastKill) { delete l0[j].lastKill; save(l0); } }
  if (ctx.geo) {
    const list = load();
    const i = list.findIndex((x) => x.id === p.id);
    if (i >= 0) { list[i].lastGeo = ctx.geo; if (list[i].proxyServer && !ctx.geo.direct) applyProxyGeo(list[i], ctx.geo); save(list); }
  }
  return { ...(ctx.geo || {}), proxySwapped: !!ctx.proxySwapped, proxySlow: !!ctx.proxySlow };
}
async function doStopProfile(id, opts = {}) {
  launchCancel.set(id, (launchCancel.get(id) || 0) + 1);
  timers.delete(id);
  pendingActions.delete(id);
  // Hanya Stop manual (satu profil / massal) yang mereset riwayat
  // looping. Stop oleh rotasi grup tidak: rotasi mengambil alih jadwal,
  // bukan user mematikan timer profil itu.
  if (opts.resetTimerLoop) resetTimerLoopDone(id);
  if (!opts.skipLastKillClean) { const l0 = load(), j = l0.findIndex((x) => x.id === id); if (j >= 0 && l0[j].lastKill) { delete l0[j].lastKill; save(l0); } }
  { const ms = macroState.get(id); if (ms) { if (ms.timer) clearTimeout(ms.timer); ms.timer = null; ms.queue = []; } }
  { const st = ramState.get(id); if (st) { st.cancelRestart = true; st.overCount = 0; st.overSince = 0; } }
  const ctx = running.get(id);
  if (ctx) {
    // Stop tidak boleh menggantung: simpan cookie/close dibatasi waktu,
    // profil tetap dianggap berhenti walau browser lambat menutup.
    // Jalur paksa (Stop massal diceklis / Stop Semua): batas jauh lebih
    // pendek, cookie tetap disimpan cepat dulu sebisa mungkin, lalu
    // browser dipaksa tutup. Profil macet tidak menahan profil lain
    // karena semua ditutup paralel (forceStopProfiles).
    const tCookie = opts.force ? 1500 : 5000;
    const tClose = opts.force ? 2500 : 8000;
    const tBrowser = opts.force ? 1500 : 3000;
    await withTimeout(saveCookiesNow(id), tCookie);
    await withTimeout(ctx.close(), tClose);
    if (running.get(id) === ctx) {
      try { await withTimeout(ctx.browser() && ctx.browser().close(), tBrowser); } catch (e) {}
    }
  }
  if (!ctx || running.get(id) === ctx) running.delete(id);
  const man = manualRunning.get(id);
  if (man) {
    try { man.proc.kill(); } catch (e) {}
    await withTimeout(man.cleanup().catch(() => {}), opts.force ? 1500 : 5000);
    if (manualRunning.get(id) === man) manualRunning.delete(id);
  }
}

// Profil dianggap aktif/terjadwal untuk Stop paksa bila browsernya
// jalan, Login Manual terbuka, timer nyala/jeda, ada jadwal Start/Stop
// massal pending, atau retry proxy mati terjadwal (lastKill).
const profileActiveOrScheduled = (p) => !!(p && (running.has(p.id) || launchingProfiles.has(p.id) || manualRunning.has(p.id)
  || timers.has(p.id) || pendingActions.has(p.id) || (p.lastKill && p.lastKill.autoRetry)));

// Stop PAKSA paralel: semua profil dalam daftar mulai ditutup
// bersamaan (bukan jeda acak, bukan berurutan satu-satu). Batas
// konkurensi tinggi agar RDP tidak dihantam tanpa batas, tapi 16
// profil contoh Noah semuanya mulai ditutup di gelombang yang sama.
// Hanya id yang diberikan yang disentuh; yang sudah berhenti dilewati.
const FORCE_STOP_PARALLEL = 32;
async function forceStopProfiles(ids) {
  const list = load();
  const byId = new Map(list.map((p) => [p.id, p]));
  const uniq = [...new Set((ids || []).filter((id) => byId.has(id)))];
  const todo = uniq.filter((id) => profileActiveOrScheduled(byId.get(id)));
  const skipped = uniq.length - todo.length;
  if (!todo.length) return { stopped: 0, skipped };
  // Bersihkan lastKill sekali untuk semua (batalkan retry proxy),
  // bukan load/save berulang per profil saat penutupan paralel.
  let dirty = false;
  for (const id of todo) { const p = byId.get(id); if (p.lastKill) { delete p.lastKill; dirty = true; } }
  if (dirty) save(list);
  let i = 0;
  async function worker() {
    while (i < todo.length) {
      const id = todo[i++];
      try { await doStopProfile(id, { resetTimerLoop: true, force: true, skipLastKillClean: true }); }
      catch (e) { console.error('Stop paksa', id, e.message); }
    }
  }
  await Promise.all(Array.from({ length: Math.min(FORCE_STOP_PARALLEL, todo.length) }, worker));
  return { stopped: todo.length, skipped };
}

// ---- Save Aktivitas: simpan DAFTAR profil yang sedang kebuka saja
// (mis. 49 profil acak negara). Setting TIDAK ikut disimpan, jadi
// Play Aktivitas selalu memakai setting TERBARU tiap profil (dibaca
// segar saat Play), tidak rollback ke setting saat Save.
app.get('/api/activity', (req, res) => {
  const a = loadSettings().activity;
  const list = load();
  const ids = a ? a.ids.filter((id) => list.some((p) => p.id === id)) : [];
  res.json({ savedAt: a ? a.savedAt : null, count: ids.length, running: ids.filter((id) => running.has(id)).length });
});
app.post('/api/activity/save', (req, res) => {
  const ids = [...running.keys()];
  if (!ids.length) return res.status(400).json({ error: 'Belum ada profil yang kebuka untuk disimpan.' });
  saveSettings({ activity: { ids, savedAt: new Date().toISOString() } });
  res.json({ saved: ids.length });
});
// Play Aktivitas (tombol yang 49, Noah 2026-12-24): TIDAK membuka
// massal sekaligus. Perjalanan satu profil dituntaskan dulu —
// buka profil, masuk Liked Songs, cek shuffle + loop menyala atau
// tidak lalu nyalakan dua-duanya, klik play sampai bunyi
// (progress terverifikasi) — baru pindah profil berikutnya,
// sampai tuntas semua profil tersimpan. Profil yang sedang
// running di-close dulu lalu diaktifkan kembali satu-satu pada
// gilirannya (Noah 2026-12-24), bukan dibiarkan jalan apa adanya.
// Profil gagal
// (belum login / play tidak bunyi / proxy mati) dicatat di Status
// lalu rantai lanjut profil berikutnya, tidak macet di satu profil.
// Jadwal Start massal pending ("Buka dalam ...") dan fase jeda
// timer profil tersimpan dibatalkan di awal agar tidak menahan.
// Ini hanya jalur Play Aktivitas — Start massal utama tetap jeda
// acak MENIT antar profil. Sesudah terbuka, timer ON masuk fase
// nyala normal (startTimer di doStartProfile).
// Batalkan Makro / Stop Semua menghentikan sisa rantai
// (activityPlayGen naik), profil berikutnya tidak dibuka lagi.
let activityPlayChain = Promise.resolve();
// Sesudah perjalanan satu profil beres, jendelanya langsung
// di-minimize (Noah 2026-12-24) baru lanjut profil berikutnya,
// supaya jendela tidak menumpuk di layar. Musik tetap jalan
// saat minimize; 👁 View bisa membawanya kembali ke depan.
async function minimizeProfileWindow(id) {
  const ctx = running.get(id);
  if (!ctx) return false;
  const pages = ctx.pages().filter((pg) => !pg.isClosed());
  if (!pages.length) return false;
  const page = pages.find((pg) => SPOTIFY_URL_RE.test(pg.url() || '')) || pages[0];
  try {
    const cdp = await ctx.newCDPSession(page);
    try {
      const { windowId } = await cdp.send('Browser.getWindowForTarget');
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
    } finally {
      await cdp.detach().catch(() => {});
    }
    return true;
  } catch (e) {
    console.error('Play Aktivitas minimize', id, e.message);
    return false;
  }
}
// Tunggu perjalanan makro satu profil benar-benar selesai (bukan
// cuma terjadwal): antre kosong + tidak busy + hasil tercatat.
// Batas 15 menit per profil agar satu profil macet tidak menahan
// rantai selamanya; tahap-tahap makro sendiri berbatas waktu.
async function waitActivityJourney(id, gen) {
  const deadline = Date.now() + 15 * 60 * 1000;
  while (Date.now() < deadline) {
    if (gen !== activityPlayGen) return 'cancelled';
    const st = macroState.get(id);
    const queued = !!(st && (st.queue || []).some((q) => q.key === 'activity:'));
    if (!st || (!st.busy && !queued)) return 'done';
    await new Promise((r) => setTimeout(r, 1000));
  }
  return 'timeout';
}
app.post('/api/activity/play', (req, res) => {
  const a = loadSettings().activity;
  if (!a || !a.ids.length) return res.status(400).json({ error: 'Belum ada aktivitas tersimpan. Buka profilnya lalu klik Save Aktivitas.' });
  const list = load();
  const byId = new Map(list.map((p) => [p.id, p]));
  const ids = [...new Set(a.ids)].filter((id) => byId.has(id));
  const alreadyRunning = ids.filter((id) => running.has(id) || manualRunning.has(id) || launchingProfiles.has(id)).length;
  const blocked = [];
  const todo = [];
  for (const id of ids) {
    if (manualRunning.has(id)) continue; // Login Manual terbuka: jangan diganggu
    const prof = byId.get(id);
    // Wajib proxy dicek untuk semua, termasuk yang sedang running:
    // profil running berproxy kosong tidak boleh di-close lalu
    // gagal dibuka lagi (dan tidak pernah fallback Direct).
    if (proxyGuardBlocked(prof)) {
      blocked.push({ id, name: prof.name, reason: 'proxy kosong' });
      proxyBlockState.set(id, { at: Date.now(), reason: proxyGuardError(prof).message });
      continue;
    }
    todo.push(id);
  }
  // Batalkan SEKARANG juga jadwal jeda acak profil tersimpan, jangan
  // menunggu giliran rantai: pending Start massal ("Buka dalam")
  // dan fase jeda timer ("Nyala lagi") tidak boleh menahan Play.
  for (const id of todo) {
    pendingActions.delete(id);
    const t = timers.get(id);
    if (t && t.phase === 'off') timers.delete(id);
  }
  if (todo.length) {
    clearMacroForceStop(); // Play Aktivitas manual = makro jalan lagi
    const gen = activityPlayGen;
    // Klik Play berulang diantrekan sesudah rantai berjalan, bukan
    // dibuang: profil yang belum tuntas tetap dituntaskan.
    activityPlayChain = activityPlayChain.then(async () => {
      for (let i = 0; i < todo.length; i++) {
        if (gen !== activityPlayGen) break; // Batalkan Makro / Stop Semua
        const id = todo[i];
        pendingActions.delete(id);
        try {
          // Dibaca segar dari data agar setting TERBARU yang masuk.
          let prof = load().find((x) => x.id === id);
          if (!prof || manualRunning.has(id)) continue;
          // Profil yang sedang running: close dulu, lalu aktifkan
          // kembali pada gilirannya. Cookie disimpan doStopProfile,
          // hitungan looping timer tidak direset (bukan Stop manual).
          if (running.has(id) || launchingProfiles.has(id)) {
            macroPlayNote(id, 'queued',
              `Play Aktivitas ${i + 1}/${todo.length}: profil running di-close dulu, lalu diaktifkan kembali…`, '');
            const launchDeadline = Date.now() + 60 * 1000;
            while (launchingProfiles.has(id) && Date.now() < launchDeadline
              && gen === activityPlayGen) {
              await new Promise((r) => setTimeout(r, 500));
            }
            if (gen !== activityPlayGen) break;
            await doStopProfile(id);
            if (gen !== activityPlayGen) break;
            prof = load().find((x) => x.id === id) || prof;
          }
          if (!running.has(id)) {
            // Makro awal Start dimatikan untuk jalur ini: perjalanan
            // Play Aktivitas di bawah yang menjalankan urutannya,
            // bukan makro start yang jalan sendiri di belakang.
            await doStartProfile(prof, { launch: { skipMacroSchedule: true } });
            prof = load().find((x) => x.id === id) || prof;
          }
          if (gen !== activityPlayGen) break;
          if (!running.has(id)) continue;
          if (!macroSettings(prof).autoOn) {
            macroPlayNote(id, 'retrying',
              `Play Aktivitas ${i + 1}/${todo.length}: profil kebuka, makro OFF jadi perjalanan Liked Songs/shuffle/play dilewati.`, '');
            await minimizeProfileWindow(id);
            continue;
          }
          macroPlayNote(id, 'queued',
            `Play Aktivitas ${i + 1}/${todo.length}: antre perjalanan (Penjaga deteksi -> Liked Songs -> shuffle+loop ON -> play)…`,
            macroStateOf(id).lastError || '');
          scheduleSpotifyMacro(id, 'activity', 300,
            { activityIndex: i + 1, activityTotal: todo.length });
          // Tuntaskan profil ini dulu, baru profil berikutnya.
          const waited = await waitActivityJourney(id, gen);
          if (waited === 'cancelled') break;
          // Perintah profil ini beres: minimize dulu, baru
          // profil berikutnya dibuka/dituntaskan.
          await minimizeProfileWindow(id);
          if (waited === 'timeout') {
            console.error('Play Aktivitas', id, 'perjalanan melewati 15 menit, lanjut profil berikutnya');
          }
        } catch (e) {
          console.error('Play Aktivitas', id, e.message);
          // Gagal buka (mis. proxy mati tanpa pengganti): timer ON
          // tetap hidup di fase jeda agar dicoba lagi sesuai siklus,
          // bukan mati diam-diam. Tidak ada fallback Direct.
          const prof = load().find((x) => x.id === id);
          if (prof && prof.timerOn && !running.has(id) && !timers.has(id)) applyTimerSettings(prof);
          if (prof) {
            macroPlayNote(id, 'failed', `Play Aktivitas ${i + 1}/${todo.length}: gagal dibuka, lanjut profil berikutnya.`,
              String(e.message || e).split('\n')[0]);
          }
        }
      }
    }).catch((e) => console.error('Play Aktivitas', e));
  }
  res.json({ scheduled: todo.length, alreadyRunning, blocked, total: ids.length });
});

// Start massal ber-jeda acak: tiap profil menunggu jeda acak sendiri
// lalu dibuka berurutan sesuai waktu jatuh temponya, jadi tidak
// serentak (natural). Aksi pending tampil di Status dan batal bila
// user klik Start/Stop manual profil itu, menghapus profil, atau
// Stop paksa.
// Stop massal = STOP PAKSA profil yang diceklis: sekali klik semua
// terpilih langsung ditutup paralel saat itu juga, tanpa jeda acak,
// tanpa berurutan satu-satu, tanpa dialog tambahan. Profil yang
// tidak diceklis tidak disentuh.
app.post('/api/profiles/bulk-action', async (req, res) => {
  const action = req.body && req.body.action;
  if (action !== 'start' && action !== 'stop') return res.status(400).json({ error: 'Aksi tidak dikenal' });
  if (action === 'start') clearMacroForceStop(); // Start manual = makro jalan lagi
  if (action === 'stop') {
    const r = await forceStopProfiles(idsOf(req));
    return res.json({ stopped: r.stopped, skipped: r.skipped, scheduled: [], blocked: [] });
  }
  const list = load();
  const scheduled = [];
  const blocked = [];
  let skipped = 0;
  // Pre-check proxy mati/expired untuk Start massal profil wajib
  // proxy: paralel terbatas (5 sekaligus), timeout 8 dtk/profil,
  // agar mass start tidak lambat berurutan. Yang gagal tidak
  // dijadwalkan; launch() tetap mengecek ulang sebelum browser
  // dibuka, jadi tidak ada fallback Direct di jalur mana pun.
  const deadProxy = new Map(); // id -> alasan
  if (action === 'start') {
    const cand = idsOf(req).map((id) => list.find((x) => x.id === id))
      .filter((prof) => prof && !running.has(prof.id) && !manualRunning.has(prof.id) && prof.proxyServer);
    let ci = 0;
    async function preWorker() {
      while (ci < cand.length) {
        const prof = cand[ci++];
        try {
          await ensureLiveProxy(prof); // mati -> ganti otomatis pool negara sama
        } catch (e) {
          deadProxy.set(prof.id, String(e.message || e).split('\n')[0]);
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(5, cand.length || 1) }, preWorker));
  }
  for (const id of idsOf(req)) {
    const prof = list.find((x) => x.id === id);
    if (!prof) { skipped++; continue; }
    if (action === 'start' && (running.has(id) || manualRunning.has(id))) {
      const pend = pendingActions.get(id);
      if (pend && pend.action === 'stop') pendingActions.delete(id);
      skipped++; continue;
    }
    if (action === 'start' && proxyGuardBlocked(prof)) { skipped++; blocked.push({ id, name: prof.name, reason: 'proxy kosong' }); proxyBlockState.set(id, { at: Date.now(), reason: proxyGuardError(prof).message }); continue; }
    if (action === 'start' && deadProxy.has(id)) {
      skipped++;
      blocked.push({ id, name: prof.name, reason: 'proxy mati, tidak ada pengganti negara sama di pool' });
      proxyBlockState.set(id, { at: Date.now(), reason: deadProxy.get(id) });
      continue;
    }
    // Start massal utama SELALU bergantian dengan jeda acak antar
    // profil, jangan serentak semua: pakai Random timer profil bila
    // disetting, bila Random masih 0-0/belum disetting pakai jeda
    // acak bawaan 0,5–2,5 menit per profil. Angka settingan timer
    // profil tidak diubah, ini hanya jadwal buka Start massal ini.
    // Status "Buka dalam ..." tetap tampil sebagai bukti jedanya.
    let delayMin = randomDelayMinutes(prof);
    if (!(delayMin >= 0.5)) delayMin = Math.round((0.5 + Math.random() * 2) * 100) / 100;
    const entry = { action, delayMin, until: Date.now() + delayMin * 60000, token: crypto.randomUUID() };
    pendingActions.set(id, entry);
    scheduled.push({ id, name: prof.name, delayMin, until: entry.until, token: entry.token });
  }
  scheduled.sort((a, b) => a.until - b.until);
  (async () => {
    for (const item of scheduled) {
      const wait = item.until - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      const cur = pendingActions.get(item.id);
      if (!cur || cur.token !== item.token) continue; // dibatalkan manual / diganti aksi lain
      pendingActions.delete(item.id);
      try {
        const prof = load().find((x) => x.id === item.id);
        if (prof && !running.has(item.id)) await doStartProfile(prof);
      } catch (e) { console.error('Aksi massal', action, item.name, e.message); }
    }
  })().catch((e) => console.error('Aksi massal', e));
  res.json({ scheduled: scheduled.map(({ token, ...rest }) => rest), skipped, blocked });
});

// ■ Stop Semua: sekali klik paksa tutup SEMUA profil yang berjalan /
// terjadwal (browser jalan, Login Manual, timer nyala/jeda, jadwal
// Start massal pending, retry proxy) bersamaan, tanpa menceklis
// satu-satu dan tanpa jeda acak. Rotasi negara dibatalkan dulu agar
// tidak menyalakan grup berikutnya. Yang sudah berhenti tidak error.
app.post('/api/profiles/stop-all', async (req, res) => {
  activityPlayGen++; // sisa rantai Play Aktivitas tidak membuka lagi
  if (rotationCtl && rotationCtl.cancel) rotationCtl.cancel();
  const ids = load().filter(profileActiveOrScheduled).map((p) => p.id);
  const r = await forceStopProfiles(ids);
  res.json({ stopped: r.stopped, skipped: r.skipped });
});

app.post('/api/profiles/:id/start', async (req, res) => {
  const p = load().find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found' });
  clearMacroForceStop(); // Start manual = makro jalan lagi
  pendingActions.delete(p.id); // Start manual: langsung, batalkan jeda massal
  try {
    const geo = await doStartProfile(p);
    res.json({ running: true, geo });
  } catch (e) {
    const msg = String(e.message || e);
    if (/existing browser session|ProcessSingleton|SingletonLock|already in use/i.test(msg)) {
      return res.status(409).json({
        error: 'Profil ini masih terbuka di jendela Chromium lain (kemungkinan sisa dari sesi/server sebelumnya). ' +
          'Tutup jendela browser profil tersebut, atau akhiri proses "chrome.exe" milik Playwright lewat Task Manager (Ctrl+Shift+Esc), lalu klik Start lagi.',
      });
    }
    res.status(e.status || 500).json({ error: msg.split('\n')[0] });
  }
});

app.post('/api/profiles/:id/stop', async (req, res) => {
  pendingActions.delete(req.params.id); // Stop manual: langsung, batalkan jeda massal
  await doStopProfile(req.params.id, { resetTimerLoop: true }); // Stop manual
  res.json({ running: false });
});

// 👁 View: bawa jendela Chrome profil yang berjalan ke depan (restore
// bila minimize, fokus, tab Spotify aktif) supaya tidak bingung ikon
// Chrome mana di taskbar; badge nama profil besar tampil sementara.
// Judul tab dibiarkan normal agar ikon speaker Chrome terlihat.
// POST = ikut gerbang password dashboard.
app.post('/api/profiles/:id/view', async (req, res) => {
  const p = load().find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found' });
  const ctx = running.get(p.id);
  if (!ctx) return res.status(409).json({ error: `Profil "${p.name}" tidak berjalan, tidak ada jendela untuk ditampilkan.` });
  const pages = ctx.pages().filter((pg) => !pg.isClosed());
  if (!pages.length) return res.status(409).json({ error: `Profil "${p.name}" berjalan tapi tidak ada tab terbuka.` });
  const page = pages.find((pg) => SPOTIFY_URL_RE.test(pg.url() || '')) || pages[0];
  try {
    // Restore jendela minimize lewat CDP (bringToFront saja kadang
    // tidak meng-unminimize di Windows).
    try {
      const cdp = await ctx.newCDPSession(page);
      const { windowId } = await cdp.send('Browser.getWindowForTarget');
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
      await cdp.detach().catch(() => {});
    } catch (e) { /* browser non-Chromium: lanjut bringToFront */ }
    await page.bringToFront();
    // Badge nama profil besar sementara (4 detik, tidak menghalangi
    // klik, tidak mengganggu Spotify) agar jelas jendela siapa ini.
    await page.evaluate((name) => {
      try {
        document.getElementById('__pmProfileBadge')?.remove();
        let h = 0; for (const c of String(name)) h = (h * 31 + c.charCodeAt(0)) % 360;
        const el = document.createElement('div');
        el.id = '__pmProfileBadge';
        el.textContent = '👤 ' + name;
        el.style.cssText = 'position:fixed;top:18px;left:50%;transform:translateX(-50%);z-index:2147483647;'
          + 'pointer-events:none;padding:14px 28px;border-radius:999px;color:#fff;'
          + 'font:700 30px system-ui,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.45);'
          + 'background:hsl(' + h + ',65%,38%)';
        document.documentElement.appendChild(el);
        setTimeout(() => el.remove(), 4000);
      } catch (e) {}
    }, p.name || '').catch(() => {});
    res.json({ ok: true, name: p.name });
  } catch (e) {
    res.status(500).json({ error: 'Gagal menampilkan jendela profil: ' + String(e.message || e).split('\n')[0] });
  }
});

// --- Cookies: export / import / hapus ---
const profileExists = (id) => load().some((p) => p.id === id);

app.get('/api/profiles/:id/cookies', async (req, res) => {
  const { id } = req.params;
  if (!profileExists(id)) return res.status(404).json({ error: 'Not found' });
  const ctx = running.get(id);
  const cookies = ctx ? await ctx.cookies() : readCookies(id);
  res.setHeader('Content-Disposition', `attachment; filename="cookies-${id.slice(0, 8)}.json"`);
  res.json(cookies);
});

// Cookie diganti/dihapus = akun bisa berganti: state selesai makro
// dan badge login akun lama tidak boleh terbawa.
function resetAccountState(id) {
  const list = load(); const i = list.findIndex((x) => x.id === id);
  if (i >= 0) {
    delete list[i].macroDone;
    delete list[i].spotifyLogin; delete list[i].ytLogin; delete list[i].ytmLogin;
    save(list);
  }
  const st = macroState.get(id);
  if (st) { st.loginSeen = null; st.loginStableSince = 0; st.loginAttempts = 0; }
}
app.post('/api/profiles/:id/cookies', async (req, res) => {
  const { id } = req.params;
  if (!profileExists(id)) return res.status(404).json({ error: 'Not found' });
  try {
    const incoming = normalizeCookies(req.body);
    const nowSec = Date.now() / 1000;
    const active = incoming.filter((c) => !(c.expires > 0 && c.expires < nowSec));
    const expired = incoming.length - active.length;
    const ctx = running.get(id);
    let skipped = 0, firstError = null;
    if (ctx) {
      const r = await addCookiesSafe(ctx, active);
      skipped = r.failed;
      firstError = r.firstError;
      await saveCookiesNow(id);
    } else {
      const map = new Map(readCookies(id).map((c) => [cookieKey(c), c]));
      active.forEach((c) => map.set(cookieKey(c), c));
      writeCookies(id, [...map.values()]);
    }
    resetAccountState(id);
    if (ctx) queueMacroAfterSave(load().filter((p) => p.id === id));
    res.json({
      imported: active.length - skipped,
      expired,
      skipped,
      firstError,
      total: ctx ? (await ctx.cookies()).length : readCookies(id).length,
    });
  } catch (e) {
    res.status(400).json({ error: String(e.message || e).split('\n')[0] });
  }
});

app.delete('/api/profiles/:id/cookies', async (req, res) => {
  const { id } = req.params;
  if (!load().some((p) => p.id === id)) return res.status(404).end();
  const ctx = running.get(id);
  if (ctx) { await ctx.clearCookies().catch(() => {}); ctx.preserveCookies = []; }
  fs.rmSync(cookieFile(id), { force: true });
  resetAccountState(id);
  res.status(204).end();
});

// Salin (suntikkan) cookies dari satu profil ke profil lain. Jika profil tujuan sedang berjalan,
// cookie langsung disuntikkan ke browser-nya tanpa perlu restart.
app.post('/api/profiles/:id/cookies/copy', async (req, res) => {
  const { id } = req.params;
  const targets = Array.isArray(req.body && req.body.to) ? req.body.to : [];
  if (!profileExists(id)) return res.status(404).json({ error: 'Profil sumber tidak ditemukan' });
  if (!targets.length) return res.status(400).json({ error: 'Pilih profil tujuan' });
  await saveCookiesNow(id);
  const src = running.get(id) ? await running.get(id).cookies() : readCookies(id);
  if (!src.length) return res.status(400).json({ error: 'Profil sumber belum punya cookies' });
  const done = [];
  for (const t of targets) {
    if (t === id || !profileExists(t)) continue;
    const ctx = running.get(t);
    if (ctx) { await addCookiesSafe(ctx, src); await saveCookiesNow(t); }
    else {
      const map = new Map(readCookies(t).map((c) => [cookieKey(c), c]));
      src.forEach((c) => map.set(cookieKey(c), c));
      writeCookies(t, [...map.values()]);
    }
    resetAccountState(t);
    done.push(t);
  }
  res.json({ copied: src.length, targets: done.length });
});

// --- Cek IP / negara per profil ---
// WAJIB lewat proxy profil. Profil proxy kosong / mode belum dipilih
// TIDAK di-scan direct sama sekali (IP asli tidak asal masuk): hasil =
// diblokir dengan alasan, negara/GPS tidak diubah, hasil direct lama
// dibersihkan. Scan direct hanya untuk mode Direct eksplisit pilihan
// user, dan hasilnya pun tidak menimpa label negara/GPS profil.
app.post('/api/profiles/:id/check', async (req, res) => {
  const p = load().find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found' });
  const mode = connectionModeOf(p);
  if (!p.proxyServer && mode !== 'direct') {
    const list0 = load(), i0 = list0.findIndex((x) => x.id === p.id);
    if (i0 >= 0 && list0[i0].lastCheck && list0[i0].lastCheck.direct) { delete list0[i0].lastCheck; save(list0); }
    return res.json({
      ok: false, blocked: true, direct: false, mode,
      error: mode === 'proxy'
        ? 'Cek IP diblokir: mode Proxy tapi proxy kosong. Isi proxy dulu; scan direct tidak dijalankan agar IP asli tidak terbaca.'
        : 'Cek IP diblokir: mode koneksi belum dipilih. Pilih Proxy (aman) atau Direct (IP asli terbaca) di Edit Profil dulu.',
      at: new Date().toISOString(),
    });
  }
  let result;
  try { result = await checkProxy(p, true, true, mode === 'direct'); }
  catch (e) { result = { ok: false, error: String(e.message || e).split('\n')[0] }; }
  result.at = new Date().toISOString();
  result.direct = !p.proxyServer;
  result.mode = mode;
  const mismatch = ipCountryMismatch(p, result);
  if (mismatch) {
    result.mismatch = mismatch;
    result.warning = `IP terbaca ${mismatch.seen}, proxy seharusnya ${mismatch.expected}`;
  }
  const list = load();
  const i = list.findIndex((x) => x.id === p.id);
  if (i >= 0) {
    // Simpan urutan user/pass & protokol yang terbukti berhasil.
    const oldUser = list[i].proxyUsername || '';
    if (result.ok && result.swapped) { const t = list[i].proxyUsername; list[i].proxyUsername = list[i].proxyPassword; list[i].proxyPassword = t; }
    if (result.ok && result.protocol) list[i].proxyProtocol = result.protocol;
    if (result.ok && result.country && list[i].proxyServer && !result.mismatch) applyProxyGeo(list[i], result);
    list[i].lastCheck = result; save(list);
    if (result.ok && result.swapped && oldUser && oldUser !== list[i].proxyUsername) {
      // Entri pool urutan lama diperbarui, bukan duplikat urutan baru.
      const pool = loadPool();
      let n; try { n = normalizeProxyFields(list[i]); } catch (e) { n = null; }
      if (n) {
        const entry = pool.find((x) => poolKey(x.host, x.port, decryptValue(x.username || '')) === poolKey(n.host, n.port, oldUser));
        if (entry) { entry.username = encryptValue(list[i].proxyUsername || ''); entry.password = encryptValue(list[i].proxyPassword || ''); savePool(pool); }
      }
    }
    // Hasil cek ikut sinkron ke daftar proxy tersimpan.
    if (list[i].proxyServer && !result.mismatch) syncPoolFromProfile(list[i], result);
  }
  res.json(result);
});


// ---------- Restore mode lengkapi (gabung, tidak menimpa) ----------
// Profil restore lama/format lain bisa tidak membawa fingerprint
// (tampil "? core · ? GB") atau memakai nama field lain. Alias
// dinormalisasi, field yang kosong/belum ter-setting dilengkapi dari
// generator fingerprint wajar; field yang sudah ter-setting TIDAK
// pernah ditimpa restore.
function normalizeFingerprintAliases(prof) {
  const alias = (dst, srcs) => {
    if (prof[dst] !== undefined && prof[dst] !== null && prof[dst] !== '') return;
    for (const k of srcs) if (prof[k] !== undefined && prof[k] !== null && prof[k] !== '') { prof[dst] = prof[k]; return; }
  };
  alias('hardwareConcurrency', ['cores', 'cpuCores', 'cpu', 'hardware_concurrency']);
  alias('deviceMemory', ['memory', 'ramGB', 'deviceMemoryGB', 'ram', 'memoryGB']);
  alias('width', ['screenWidth', 'screenW', 'resWidth']);
  alias('height', ['screenHeight', 'screenH', 'resHeight']);
  alias('webglVendor', ['gpuVendor', 'glVendor']);
  alias('webglRenderer', ['gpuRenderer', 'gpu', 'glRenderer']);
  alias('userAgent', ['ua', 'user_agent']);
  alias('seed', ['fingerprintSeed', 'fpSeed']);
  if (typeof prof.hardwareConcurrency === 'string') prof.hardwareConcurrency = parseInt(prof.hardwareConcurrency, 10) || undefined;
  if (typeof prof.deviceMemory === 'string') prof.deviceMemory = parseFloat(prof.deviceMemory) || undefined;
  if (typeof prof.width === 'string') prof.width = parseInt(prof.width, 10) || undefined;
  if (typeof prof.height === 'string') prof.height = parseInt(prof.height, 10) || undefined;
  return prof;
}
const fpNumOk = (v, min, max) => Number.isFinite(Number(v)) && Number(v) >= min && Number(v) <= max;
// Lengkapi fingerprint yang belum ter-setting. Mengembalikan true bila
// ada field yang dilengkapi. Nilai yang sudah ada tidak disentuh.
function ensureFingerprint(prof) {
  normalizeFingerprintAliases(prof);
  let filled = false;
  const osKey = OS_PRESETS[prof.os] ? prof.os : HOST_OS;
  const needGen = !fpNumOk(prof.hardwareConcurrency, 1, 64)
    || !(Number(prof.deviceMemory) > 0)
    || !fpNumOk(prof.width, 200, 10000) || !fpNumOk(prof.height, 200, 10000)
    || !String(prof.webglRenderer || '').trim()
    || !String(prof.userAgent || '').trim()
    || !(Number(prof.seed) > 0);
  if (!needGen) {
    const mem = normDeviceMemory(prof.deviceMemory, osKey);
    if (mem && mem !== prof.deviceMemory) { prof.deviceMemory = mem; filled = true; }
    return filled;
  }
  const gen = randomFingerprint(osKey, prof.browser);
  const fill = (k, ok) => { if (!ok && gen[k] !== undefined && gen[k] !== null) { prof[k] = gen[k]; filled = true; } };
  if (!prof.os) { prof.os = gen.os; filled = true; }
  fill('hardwareConcurrency', fpNumOk(prof.hardwareConcurrency, 1, 64));
  // iOS memang tanpa deviceMemory; tampilkan angka wajar agar tidak "?"
  if (!(Number(prof.deviceMemory) > 0)) { prof.deviceMemory = gen.deviceMemory || 4; filled = true; }
  else { const mem = normDeviceMemory(prof.deviceMemory, osKey); if (mem) prof.deviceMemory = mem; }
  fill('width', fpNumOk(prof.width, 200, 10000));
  fill('height', fpNumOk(prof.height, 200, 10000));
  fill('webglVendor', !!String(prof.webglVendor || '').trim());
  fill('webglRenderer', !!String(prof.webglRenderer || '').trim());
  fill('userAgent', !!String(prof.userAgent || '').trim());
  fill('platform', !!String(prof.platform || '').trim());
  fill('seed', Number(prof.seed) > 0);
  fill('deviceScaleFactor', Number(prof.deviceScaleFactor) > 0);
  if (!Array.isArray(prof.fonts) || !prof.fonts.length) { prof.fonts = gen.fonts; filled = true; }
  if (prof.canvasNoise === undefined) { prof.canvasNoise = true; filled = true; }
  return filled;
}
const isUnsetVal = (v) => v === undefined || v === null || v === '' || v === 0
  || (Array.isArray(v) && !v.length);
// Gabung profil restore ke profil lama: hanya field lama yang
// kosong/belum ter-setting yang dilengkapi. Mengembalikan daftar
// field yang dilengkapi.
function mergeRestoreProfile(existing, incoming) {
  const filledFields = [];
  const fill = (k) => {
    if (isUnsetVal(existing[k]) && !isUnsetVal(incoming[k])) { existing[k] = incoming[k]; filledFields.push(k); }
  };
  // Proxy satu grup: hanya bila profil lama belum berproxy.
  if (!String(existing.proxyServer || '').trim() && String(incoming.proxyServer || '').trim()) {
    for (const k of ['proxyServer', 'proxyUsername', 'proxyPassword', 'proxyProtocol', 'proxyGeo']) fill(k);
    existing.connectionMode = 'proxy'; existing.hadProxy = true; existing.requireProxy = true;
    if (!filledFields.includes('proxyServer')) filledFields.push('proxyServer');
  } else if (!existing.connectionMode && incoming.connectionMode) {
    existing.connectionMode = incoming.connectionMode; filledFields.push('connectionMode');
  }
  for (const k of ['country', 'notes', 'startUrl', 'browser', 'os', 'locale', 'timezone',
    'userAgent', 'platform', 'webglVendor', 'webglRenderer', 'deviceModel', 'zoom',
    'winWidth', 'winHeight', 'ramLimitMB', 'ramMode', 'proxyGeo']) fill(k);
  for (const k of ['hardwareConcurrency', 'deviceMemory', 'width', 'height', 'seed', 'deviceScaleFactor']) {
    if (!(Number(existing[k]) > 0) && Number(incoming[k]) > 0) { existing[k] = incoming[k]; filledFields.push(k); }
  }
  if ((!Array.isArray(existing.fonts) || !existing.fonts.length) && Array.isArray(incoming.fonts) && incoming.fonts.length) {
    existing.fonts = incoming.fonts; filledFields.push('fonts');
  }
  // Timer satu grup: hanya bila timer lama belum ter-setting.
  const timerSet = (p) => !!(p.timerOn || Number(p.onMinutes) > 0 || Number(p.offMinutes) > 0);
  if (!timerSet(existing) && timerSet(incoming)) {
    for (const k of ['timerOn', 'onMinutes', 'offMinutes', 'loopCount',
      'randomMin', 'randomMax', 'randomOpenMin', 'randomOpenMax', 'randomCloseMin', 'randomCloseMax']) {
      if (incoming[k] !== undefined) { existing[k] = incoming[k]; }
    }
    filledFields.push('timer');
  }
  // Makro satu grup: hanya bila makro lama masih bawaan/kosong.
  const macroSet = (p) => !!(p.macroAutoOn || p.macroNonPause || p.macroSearchTitle
    || p.macroAutoPlayRam || String(p.macroSongTitle || '').trim() || String(p.macroLikeSongs || '').trim());
  if (!macroSet(existing) && macroSet(incoming)) {
    for (const k of ['macroAutoOn', 'macroNonPause', 'macroSearchTitle',
      'macroShuffleLoop', 'macroPenjaga', 'macroSongTitle', 'macroLikeSongs']) {
      if (incoming[k] !== undefined) existing[k] = incoming[k];
    }
    // Backup lama: Auto play habis clean RAM -> Auto Play.
    if (incoming.macroAutoPlayRam) existing.macroNonPause = true;
    delete existing.macroAutoPlayRam; delete existing.macroSongsPerArtist;
    if (existing.macroFollowGlobal === undefined && incoming.macroFollowGlobal !== undefined) {
      existing.macroFollowGlobal = incoming.macroFollowGlobal;
    }
    filledFields.push('makro');
  }
  applyWinSize(existing);
  // Fingerprint yang masih "?" dilengkapi generator wajar.
  if (ensureFingerprint(existing) && !filledFields.includes('fingerprint')) filledFields.push('fingerprint');
  return filledFields;
}

// --- Backup / Restore semua profil + cookies (untuk pindah ke RDP / komputer lain) ---
// ?country=SG: backup HANYA profil negara itu (cookies, data ekstensi,
// dan proxy tersimpan yang dipakai profil-profil itu saja; settings
// global tidak ikut supaya restore per negara tidak mengubah pengaturan
// aplikasi). Format file sama, restore-nya pun tidak menimpa profil lama.
// ?country=__none__: profil tanpa negara. Tanpa parameter: semua negara.
const backupProfileCountry = (p) => normCountry(p.country
  || (p.lastCheck && p.lastCheck.ok && !p.lastCheck.direct && p.lastCheck.country)
  || (p.lastGeo && !p.lastGeo.direct && p.lastGeo.country) || '');
app.get('/api/backup', async (req, res) => {
  const rawCountry = String(req.query.country || '').trim();
  const wantNone = rawCountry === '__none__';
  const wantCountry = rawCountry && !wantNone ? normCountry(rawCountry) : '';
  if (rawCountry && !wantNone && !/^[A-Z]{2}$/.test(wantCountry)) {
    return res.status(400).json({ error: 'Kode negara backup tidak dikenal.' });
  }
  const all = load();
  const profiles = !rawCountry ? all
    : all.filter((p) => (wantNone ? !backupProfileCountry(p) : backupProfileCountry(p) === wantCountry));
  if (rawCountry && !profiles.length) {
    return res.status(404).json({ error: `Tidak ada profil ${wantNone ? 'tanpa negara' : wantCountry} untuk di-backup.` });
  }
  const ids = new Set(profiles.map((p) => p.id));
  for (const id of running.keys()) if (ids.has(id)) await saveCookiesNow(id);
  const cookies = {};
  for (const p of profiles) { const c = readCookies(p.id); if (c.length) cookies[p.id] = c; }
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  const scopeTag = wantNone ? 'TANPA-NEGARA-' : (wantCountry ? `${wantCountry}-` : '');
  res.setHeader('Content-Disposition', `attachment; filename="profile-manager-backup-${scopeTag}${stamp}.json"`);
  ensureMacroGlobal(); // makro global ikut ter-backup lewat settings (backup semua negara)
  let proxyPool = loadPool().map((x) => ({ ...x, username: decryptValue(x.username || ''), password: decryptValue(x.password || '') }));
  if (rawCountry) {
    // Hanya proxy yang benar-benar dipakai profil negara ini.
    const used = new Set(profiles.filter((p) => p.proxyServer)
      .map((p) => `${String(p.proxyServer).replace(/^[a-z0-9+.-]+:\/\//i, '').toLowerCase()}|${p.proxyUsername || ''}`));
    proxyPool = proxyPool.filter((x) => used.has(`${String(x.host).toLowerCase()}:${x.port}|${x.username || ''}`));
  }
  const out = { app: 'profile-manager', version: 1, exportedAt: new Date().toISOString(), profiles, cookies, proxyPool };
  if (rawCountry) { out.scope = 'country'; out.country = wantNone ? '' : wantCountry; }
  else out.settings = { ...loadSettings(), macroGlobal: ensureMacroGlobal() };
  // ?ext=1: sertakan folder ekstensi dashboard + storage ekstensi per
  // profil (akun/wallet/2FA). File backup jadi SANGAT sensitif.
  if (req.query.ext === '1' && extensionArgs.collectExtBackup) {
    out.extData = extensionArgs.collectExtBackup(profiles);
  }
  res.json(out);
});

app.post('/api/backup', express.json({ limit: '200mb' }), async (req, res) => {
  const b = req.body || {};
  if (b.app !== 'profile-manager' || !Array.isArray(b.profiles)) {
    return res.status(400).json({ error: 'Bukan file backup Profile Manager' });
  }
  const list = load();
  let added = 0, updated = 0, completed = 0, skipped = 0, skippedExisting = 0;
  const addedIds = new Set();
  // Restore mode LENGKAPI (gabung): profil yang cocok dengan profil
  // lama (ID sama, atau nama+negara sama) tidak ditimpa — field yang
  // sudah ter-setting (proxy, fingerprint/seed, timer, makro, negara,
  // GPS, cookie) dipertahankan persis; hanya field kosong/"?" yang
  // dilengkapi dari file restore / generator fingerprint unik.
  const usedSeeds = new Set(list.map((x) => Number(x.seed)).filter((n) => n > 0));
  const uniqueSeed = () => {
    let seed;
    do { seed = 1000001 + Math.floor(Math.random() * 2000000000); } while (usedSeeds.has(seed));
    usedSeeds.add(seed);
    return seed;
  };
  // Seed hasil lengkapan/generator wajib unik antar profil; seed lama
  // yang sudah ter-setting tidak pernah diganti.
  const ensureUniqueSeed = (prof, seedWasSet) => {
    const seed = Number(prof.seed);
    if (seedWasSet && seed > 0) { usedSeeds.add(seed); return; }
    if (!(seed > 0) || usedSeeds.has(seed)) prof.seed = uniqueSeed();
    else usedSeeds.add(seed);
  };
  const nameKey = (x) => String((x && x.name) || '').trim().toLowerCase();
  for (const raw of b.profiles) {
    if (!raw || typeof raw.id !== 'string' || !/^[\w-]{1,64}$/.test(raw.id)) { skipped++; continue; }
    const { running: _r, cookieCount: _c, ...prof } = raw;
    normalizeFingerprintAliases(prof);
    prof.browser = normBrowser(prof.browser);
    prof.browserLock = normBrowser(prof.browserLock);
    applyTimerRandomFields(prof, prof);
    applyMacroFields(prof, prof);
    prof.requireProxy = prof.requireProxy !== false;
    prof.country = normCountry(prof.country);
    if ('zoom' in prof) prof.zoom = normZoom(prof.zoom);
    applyWinSize(prof);
    if ('startUrl' in prof) prof.startUrl = normStartUrls(prof.startUrl);
    prof.ramGuard = normRamGuardField(prof.ramGuard);
    prof.ramLimitMB = normRamLimitMB(prof.ramLimitMB, 0);
    prof.ramMode = normRamMode(prof.ramMode, '');
    try { Object.assign(prof, normalizeProxyFields(prof)); } catch (e) { skipped++; continue; }
    delete prof.ambiguous; delete prof.host; delete prof.port;
    if (prof.proxyGeo) { const g = proxyGeoOf(prof.proxyGeo); if (g) { prof.proxyGeo = g; prof.country = g.country; } else delete prof.proxyGeo; }
    normalizeConnectionMode(prof, { confirmDirect: prof.connectionMode === 'direct' }, null);
    if (prof.lastCheck && prof.lastCheck.direct && prof.connectionMode !== 'direct') delete prof.lastCheck;
    const ck = b.cookies && b.cookies[prof.id];
    const existing = list.find((x) => x.id === prof.id)
      || list.find((x) => nameKey(x) && nameKey(x) === nameKey(prof)
        && normCountry(x.country) === normCountry(prof.country));
    if (existing) {
      const seedWasSet = Number(existing.seed) > 0;
      const filledFields = mergeRestoreProfile(existing, prof);
      // Restore yang melengkapi pengaturan timer = pengaturan timer
      // baru tersimpan untuk profil ini: riwayat looping mulai 0 lagi.
      if (filledFields.includes('timer')) resetTimerLoopDone(existing.id);
      ensureUniqueSeed(existing, seedWasSet);
      // Cookie lama tidak ditimpa; hanya dilengkapi bila kosong.
      let cookieFilled = false;
      if (Array.isArray(ck) && ck.length && !running.has(existing.id)
        && !readCookies(existing.id).length) {
        try { writeCookies(existing.id, normalizeCookies(ck)); }
        catch (e) { writeCookies(existing.id, ck); }
        cookieFilled = true;
      }
      if (filledFields.length || cookieFilled) { completed++; updated++; }
      else { skipped++; skippedExisting++; }
      continue;
    }
    // Profil baru: fingerprint "?" dilengkapi unik per profil.
    ensureFingerprint(prof);
    // Profil baru dengan seed sama persis dengan profil lain diganti
    // seed unik, agar identitas antar profil tidak kembar.
    ensureUniqueSeed(prof, false);
    if (prof.macroFollowGlobal === undefined) prof.macroFollowGlobal = true;
    list.push(prof); added++; addedIds.add(prof.id);
    if (!Array.isArray(ck) || !ck.length) {
      fs.rmSync(cookieFile(prof.id), { force: true });
    } else {
      try { writeCookies(prof.id, normalizeCookies(ck)); }
      catch (e) { writeCookies(prof.id, ck); }
    }
  }
  save(list);
  let extRestored = null;
  if (b.extData && extensionArgs.restoreExtBackup) {
    const allowed = new Set([...addedIds].filter((id) => !running.has(id)));
    extRestored = extensionArgs.restoreExtBackup(b.extData, allowed);
  }
  if (b.settings) {
    const patch = {};
    if (normBrowser(b.settings.defaultBrowser)) patch.defaultBrowser = b.settings.defaultBrowser;
    if (b.settings.autoRefresh) patch.autoRefresh = normAutoRefresh(b.settings.autoRefresh);
    if (normMacroGlobal(b.settings.macroGlobal)) { patch.macroGlobal = normMacroGlobal(b.settings.macroGlobal); patch.macroGlobalUnified = true; }
    if (b.settings.ramGuard) patch.ramGuard = normRamGuardSettings(b.settings.ramGuard);
    if (normActivity(b.settings.activity)) patch.activity = normActivity(b.settings.activity);
    if (normTimerGlobal(b.settings.timerGlobal)) patch.timerGlobal = normTimerGlobal(b.settings.timerGlobal);
    if (Object.keys(patch).length) saveSettings(patch);
    // Makro global dari backup setara semua setting: terapkan ke
    // semua profil agar sub menu Makro langsung terisi sama.
    if (patch.macroGlobal) applyMacroGlobalToAll(patch.macroGlobal);
  }
  // Daftar proxy tersimpan ikut restore; backup lama tanpa pool:
  // sinkronkan dari proxy profil agar daftar tidak kosong.
  if (Array.isArray(b.proxyPool)) {
    const pool = loadPool();
    for (const x of b.proxyPool) {
      if (!x || !x.host || !x.port) continue;
      upsertPoolEntry(pool, { host: x.host, port: x.port, proxyUsername: x.username || '', proxyPassword: x.password || '', proxyProtocol: x.protocol || '' },
        { type: x.type, country: x.country, city: x.city, lat: x.lat, lon: x.lon, timezone: x.timezone, ms: x.ms, protocol: x.protocol });
    }
    savePool(pool);
  } else {
    for (const p of list) if (p.proxyServer) syncPoolFromProfile(p, null);
  }
  res.json({ added, updated, completed, skipped, skippedExisting, total: list.length, extRestored });
});

// ---------- Jendela aplikasi (bukan tab Chrome biasa) + shutdown otomatis ----------
let uiCtx = null, closing = false;
async function shutdown() {
  if (closing) return; closing = true;
  for (const id of [...running.keys()]) { await saveCookiesNow(id); await running.get(id).close().catch(() => {}); }
  process.exit(0);
}
async function openUi(ownsServer) {
  if (process.env.NO_UI === '1') return;
  try {
    uiCtx = await chromium.launchPersistentContext(path.join(DATA_DIR, 'ui-window'), {
      headless: false, viewport: null, acceptDownloads: true,
      ignoreDefaultArgs: ['--enable-automation'],
      args: [`--app=http://127.0.0.1:${PORT}`, '--window-size=1320,860'],
    });
    // Playwright menyimpan unduhan di folder sementara lalu menghapusnya saat ditutup.
    // Tangkap semua unduhan di jendela aplikasi (Backup / Export cookies) dan simpan langsung ke folder Downloads.
    const dlDir = path.join(os.homedir(), 'Downloads');
    const bindDownload = (pg) => pg.on('download', async (dl) => {
      try {
        fs.mkdirSync(dlDir, { recursive: true });
        const name = dl.suggestedFilename() || `profile-manager-${Date.now()}.json`;
        await dl.saveAs(path.join(dlDir, name));
      } catch (e) { console.error('Gagal menyimpan unduhan:', e.message); }
    });
    uiCtx.pages().forEach(bindDownload);
    uiCtx.on('page', bindDownload);
    // Jendela aplikasi ditutup -> server (dan semua profil) ikut berhenti.
    uiCtx.on('close', () => (ownsServer ? shutdown() : process.exit(0)));
  } catch (e) {
    console.error('Gagal membuka jendela aplikasi:', e.message);
    if (ownsServer) console.error(`Buka manual: http://127.0.0.1:${PORT}`);
  }
}


// ---------- Monitor RAM per profil + auto-restart bersih (v2) ----------
// RAM diukur dari pohon proses browser profil itu: proses yang command
// line-nya memuat folder profil (--user-data-dir=.../data/profiles/<id>)
// beserta semua turunannya (renderer/GPU/utility/ekstensi).
//
// Metrik Windows: Private Working Set per proses
// (Win32_PerfFormattedData_PerfProc_Process.WorkingSetPrivate, dipetakan
// lewat IDProcess) — metrik yang sama dengan kolom Memory Task Manager
// per grup proses. WorkingSetSize mentah TIDAK dijumlah lagi: shared
// pages antar-proses Chromium terhitung berulang sehingga angka lama
// membengkak jauh di atas Task Manager. Linux/macOS: RSS dari ps
// (shared pages ikut terhitung, jadi angkanya cenderung lebih besar).
//
// Agar bergerak seperti Task Manager tanpa membebani CPU RDP: sampel
// ringan tiap 2,5 detik (Windows: satu PowerShell berisi satu query
// perf-counter untuk semua profil; pohon proses/command line hanya
// di-discovery ulang tiap 15 detik atau saat daftar profil berjalan
// berubah). RAM guard tidak ikut jadi sensitif: aksi hanya bila RAM
// di atas batas terus-menerus ±30 detik. PID hanya disimpan internal
// untuk kill paksa bila close timeout; tidak dikirim ke UI.
const RAM_CHECK_MS = 2500;
const RAM_DISCOVERY_MS = 15000;
const RAM_OVER_MS = 30000; // di atas batas terus-menerus sebelum aksi guard
const RAM_RESTART_COOLDOWN_MS = 10 * 60000;
const RAM_MAX_RESTARTS_PER_HOUR = 3;
const RAM_LIGHT_COOLDOWN_MS = 3 * 60000; // refresh tab jauh lebih ringan dari restart penuh
const RAM_MAX_ACTIONS_PER_HOUR = 6;
let ramMeasureBusy = false;

function execFileP(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true },
      (err, stdout) => resolve(err ? null : String(stdout || '')));
  });
}

const RAM_BROWSER_EXES = ['chrome.exe', 'msedge.exe', 'brave.exe', 'opera.exe', 'vivaldi.exe', 'chromium.exe'];
// Cache pohon proses per profil hasil discovery (PID saja); sampel cepat
// di antaranya hanya membaca Private Working Set PID-PID itu.
let ramTreeCache = { at: 0, idsKey: '', trees: new Map() }; // id -> { pids:[], rootPids:[] }
const ramPidBytes = new Map(); // pid -> bytes terakhir diketahui (proses hilang sesaat di tengah query)
const ramPidMiss = new Map(); // pid -> berapa sampel berturut-turut tidak muncul di perf-counter

// Satu PowerShell untuk semua profil. discovery=true sekalian mengambil
// command line (Win32_Process) untuk memetakan pohon proses per profil;
// discovery=false hanya query perf Private Working Set (ringan).
// -> { procs: [{pid,ppid,ws,cmd}]|null, priv: Map pid->bytes } | null
async function queryWindowsRam(discovery) {
  const bases = RAM_BROWSER_EXES.map((n) => n.replace(/\.exe$/, ''));
  const perfFilter = bases.map((b) => `Name='${b}' OR Name LIKE '${b}#%'`).join(' OR ');
  const parts = [
    `$priv = @(Get-CimInstance Win32_PerfFormattedData_PerfProc_Process -Filter "${perfFilter}" -ErrorAction SilentlyContinue | Select-Object IDProcess,WorkingSetPrivate)`,
  ];
  if (discovery) {
    const filter = RAM_BROWSER_EXES.map((n) => `Name='${n}'`).join(' OR ');
    parts.push(`$procs = @(Get-CimInstance Win32_Process -Filter "${filter}" -ErrorAction SilentlyContinue | Select-Object ProcessId,ParentProcessId,WorkingSetSize,CommandLine)`);
    parts.push(`[pscustomobject]@{ procs = $procs; priv = $priv } | ConvertTo-Json -Compress -Depth 3`);
  } else {
    parts.push(`[pscustomobject]@{ priv = $priv } | ConvertTo-Json -Compress -Depth 3`);
  }
  const out = await execFileP('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', parts.join('; ')], 15000);
  if (!out) return null;
  try {
    const j = JSON.parse(out);
    const priv = new Map();
    for (const r of [].concat(j.priv || [])) {
      const pid = Number(r && r.IDProcess), bytes = Number(r && r.WorkingSetPrivate);
      if (pid > 0 && Number.isFinite(bytes) && bytes >= 0) priv.set(pid, bytes);
    }
    const procs = discovery ? [].concat(j.procs || []).filter(Boolean).map((r) => ({
      pid: Number(r.ProcessId), ppid: Number(r.ParentProcessId),
      ws: Number(r.WorkingSetSize) || 0, cmd: String(r.CommandLine || ''),
    })).filter((r) => r.pid > 0) : null;
    return { procs, priv };
  } catch (e) { return null; }
}

async function listBrowserProcessesPs() {
  const out = await execFileP('ps', ['-axo', 'pid=,ppid=,rss=,args='], 10000);
  if (!out) return null;
  const rows = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), ws: Number(m[3]) * 1024, cmd: m[4] });
  }
  return rows;
}

// Pohon proses per profil dari daftar proses: akar = proses yang command
// line-nya memuat folder profil itu persis (batas path dicek agar id
// profil lain yang berawalan sama tidak ikut, dan browser pribadi user
// di luar profil tidak terhitung), lalu seluruh turunannya sekali saja
// (seen-set: proses yang cocok dua kriteria tidak dobel hitung).
function buildRamTrees(procs, ids) {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const children = new Map();
  for (const p of procs) {
    if (!children.has(p.ppid)) children.set(p.ppid, []);
    children.get(p.ppid).push(p.pid);
  }
  const norm = (x) => String(x || '').replace(/\//g, '\\').toLowerCase();
  const trees = new Map();
  for (const id of ids) {
    const needle = norm(path.join(PROFILES_DIR, id));
    const matches = (cmd) => {
      const c = norm(cmd);
      let i = c.indexOf(needle);
      while (i >= 0) {
        const after = c[i + needle.length];
        if (after === undefined || !/[a-z0-9_-]/.test(after)) return true;
        i = c.indexOf(needle, i + 1);
      }
      return false;
    };
    const roots = procs.filter((p) => matches(p.cmd)).map((p) => p.pid);
    if (!roots.length) continue;
    const rootSet = new Set(roots);
    const topRoots = roots.filter((pid) => !rootSet.has(byPid.get(pid)?.ppid));
    const seen = new Set();
    const stack = [...topRoots];
    while (stack.length) {
      const pid = stack.pop();
      if (seen.has(pid)) continue;
      seen.add(pid);
      for (const c of children.get(pid) || []) stack.push(c);
    }
    trees.set(id, { pids: [...seen], rootPids: topRoots });
  }
  return trees;
}

// -> Map id -> { bytes, rootPids, metric } untuk id yang diminta
async function measureProfileRam(ids) {
  const result = new Map();
  if (process.platform !== 'win32') {
    const procs = await listBrowserProcessesPs();
    if (!procs) return result;
    const wsByPid = new Map(procs.map((p) => [p.pid, p.ws]));
    for (const [id, tree] of buildRamTrees(procs, ids)) {
      let bytes = 0;
      for (const pid of tree.pids) bytes += wsByPid.get(pid) || 0;
      result.set(id, { bytes, rootPids: tree.rootPids, metric: 'rss' });
    }
    return result;
  }
  const idsKey = [...ids].sort().join(',');
  const needDiscovery = ramTreeCache.idsKey !== idsKey
    || Date.now() - ramTreeCache.at > RAM_DISCOVERY_MS
    || ids.some((id) => !ramTreeCache.trees.has(id));
  const q = await queryWindowsRam(needDiscovery);
  if (!q) return result;
  if (needDiscovery) {
    if (!q.procs) return result;
    ramTreeCache = { at: Date.now(), idsKey, trees: buildRamTrees(q.procs, ids) };
    // Fallback per PID bila perf-counter tidak memberi angka (proses
    // hilang di tengah query / kelas perf tidak tersedia): WorkingSetSize
    // proses itu saja, bukan jumlah mentah seluruh pohon.
    for (const p of q.procs) if (!q.priv.has(p.pid) && !ramPidBytes.has(p.pid)) ramPidBytes.set(p.pid, p.ws);
  }
  for (const [pid, bytes] of q.priv) { ramPidBytes.set(pid, bytes); ramPidMiss.delete(pid); }
  // PID pohon yang tidak muncul lagi di perf-counter: prosesnya kemungkinan
  // sudah mati (tab ditutup). Beri toleransi 1 sampel hilang di tengah
  // query, setelah 2x berturut-turut (~5 detik) berhenti dihitung agar
  // angka cepat turun seperti Task Manager, tidak menunggu discovery.
  for (const tree of ramTreeCache.trees.values()) for (const pid of tree.pids) {
    if (q.priv.has(pid)) continue;
    const miss = (ramPidMiss.get(pid) || 0) + 1;
    ramPidMiss.set(pid, miss);
    if (miss >= 2) ramPidBytes.delete(pid);
  }
  // Buang ingatan PID yang sudah tidak ada di pohon mana pun.
  const alive = new Set();
  for (const tree of ramTreeCache.trees.values()) for (const pid of tree.pids) alive.add(pid);
  for (const pid of [...ramPidBytes.keys()]) if (!alive.has(pid) && !q.priv.has(pid)) { ramPidBytes.delete(pid); ramPidMiss.delete(pid); }
  for (const id of ids) {
    const tree = ramTreeCache.trees.get(id);
    if (!tree) continue;
    let bytes = 0, usedPriv = false;
    for (const pid of tree.pids) {
      if (q.priv.has(pid)) usedPriv = true;
      bytes += ramPidBytes.get(pid) || 0;
    }
    result.set(id, { bytes, rootPids: tree.rootPids, metric: usedPriv ? 'private-working-set' : 'working-set' });
  }
  return result;
}

async function killProcessTrees(pids) {
  for (const pid of pids || []) {
    if (!pid || pid === process.pid) continue;
    if (process.platform === 'win32') {
      await execFileP('taskkill.exe', ['/PID', String(pid), '/T', '/F'], 10000);
    } else {
      try { process.kill(pid, 'SIGKILL'); } catch (e) {}
    }
  }
}

async function restartProfileForRam(id, bytesAtTrigger) {
  const st = ramStateOf(id);
  const p0 = load().find((x) => x.id === id);
  if (!p0 || st.restarting) return;
  st.restarting = true;
  st.cancelRestart = false;
  st.overCount = 0; st.overSince = 0;
  st.lastRestartAt = Date.now();
  st.lastActionAt = st.lastRestartAt; st.lastActionKind = 'full'; st.lastActionBytes = bytesAtTrigger;
  st.actionTimes = [...(st.actionTimes || []).filter((t) => Date.now() - t < 3600000), st.lastRestartAt];
  st.stagedLightAt = 0;
  st.restartTimes = [...st.restartTimes.filter((t) => Date.now() - t < 3600000), st.lastRestartAt];
  st.lastError = '';
  const mb = Math.round(bytesAtTrigger / 1048576);
  console.log(`[ram-guard] RAM profil "${p0.name}" ${mb} MB melewati batas; restart bersih (simpan tab & cookies, bersihkan cache saja, Start lagi).`);
  try {
    const ctx = running.get(id);
    if (ctx) {
      // Simpan URL tab terbuka agar launch() memulihkannya berurutan.
      try {
        const urls = [...new Set(ctx.pages().map((pg) => pg.url())
          .filter((u) => /^https?:\/\//i.test(String(u || ''))))].slice(0, 20);
        if (urls.length) {
          ctx.lastUrls = urls;
          const list = load(), i = list.findIndex((x) => x.id === id);
          if (i >= 0) { list[i].lastUrls = urls; save(list); }
        }
      } catch (e) {}
      await saveCookiesNow(id).catch(() => {});
      const closed = await Promise.race([
        ctx.close().then(() => true).catch(() => true),
        new Promise((r) => setTimeout(() => r(false), 15000)),
      ]);
      if (!closed) {
        console.error(`[ram-guard] tutup profil "${p0.name}" timeout; mengakhiri pohon prosesnya.`);
        await killProcessTrees(st.rootPids);
        await new Promise((r) => setTimeout(r, 1000));
      }
      running.delete(id);
    }
    if (st.cancelRestart) { console.log(`[ram-guard] restart profil "${p0.name}" dibatalkan user (Stop).`); return; }
    // Bersihkan CACHE saja; history/cookies/login tetap utuh.
    await new Promise((r) => setTimeout(r, 500));
    const p1 = load().find((x) => x.id === id);
    if (!p1) return;
    let cleared = clearProfileFiles(p1, true);
    if (cleared.body && cleared.body.errors && cleared.body.errors.length) {
      await new Promise((r) => setTimeout(r, 1500));
      cleared = clearProfileFiles(p1, true); // file mungkin baru lepas kuncinya
    }
    if (cleared.body && cleared.body.errors && cleared.body.errors.length) {
      console.error(`[ram-guard] sebagian cache "${p0.name}" gagal dibersihkan: ${cleared.body.errors.map((e) => e.path).join(', ')}`);
    }
    if (st.cancelRestart) return;
    const fresh = load().find((x) => x.id === id);
    if (!fresh) return;
    killState.delete(id);
    await launch(fresh, { macroReason: 'ram-restart' }); // browser terkunci/fingerprint/proxy sama; tab dipulihkan launch(); Auto Play memastikan play habis clean RAM
    st.bytes = null;
    console.log(`[ram-guard] profil "${p0.name}" sudah Start lagi setelah restart RAM.`);
  } catch (e) {
    st.lastError = `Restart RAM gagal: ${String(e.message || e).split('\n')[0]}`;
    console.error(`[ram-guard] ${st.lastError} (profil "${p0.name}" berhenti; tidak dicoba ulang otomatis).`);
    running.delete(id);
  } finally {
    st.restarting = false;
  }
}


// Mode Ringan: refresh tab saja, profil/browser TIDAK ditutup dan timer
// tidak disentuh sama sekali. Tab streaming/media didahulukan; tab dengan
// dialog terbuka / form terisi dilewati agar pekerjaan user tidak hilang.
async function refreshTabsForRam(id, bytesAtTrigger, mode) {
  const st = ramStateOf(id);
  const p0 = load().find((x) => x.id === id);
  const ctx = running.get(id);
  if (!p0 || !ctx || st.acting || st.restarting) return;
  st.acting = true;
  st.overCount = 0; st.overSince = 0;
  st.lastActionAt = Date.now();
  st.lastActionKind = 'light';
  st.lastActionMode = mode;
  st.lastActionBytes = bytesAtTrigger;
  st.actionTimes = [...(st.actionTimes || []).filter((t) => Date.now() - t < 3600000), st.lastActionAt];
  if (mode === 'staged') st.stagedLightAt = st.lastActionAt;
  try {
    const pages = ctx.pages().filter((pg) => /^https?:\/\//i.test(pg.url() || ''));
    const mediaRe = /(spotify|youtube|youtu\.be|netflix|twitch|soundcloud|music\.|deezer|tidal|primevideo|disneyplus|hulu)/i;
    const scored = [];
    for (const pg of pages) {
      let info = { visible: false, busy: false };
      try {
        info = await pg.evaluate(() => {
          const dlg = !!document.querySelector('dialog[open]');
          const dirty = [...document.querySelectorAll('input,textarea,[contenteditable="true"]')].some((el) => {
            if (el.tagName === 'INPUT' && !['text','search','email','url','tel','number'].includes(el.type)) return false;
            const v = el.isContentEditable ? el.textContent : el.value;
            return v != null && String(v).trim() !== '' && el.dataset && el.dataset.ramGuardOk !== '1';
          });
          return { visible: document.visibilityState === 'visible', busy: dlg || dirty };
        });
      } catch (e) { info = { visible: false, busy: true }; }
      scored.push({ pg, media: mediaRe.test(pg.url() || ''), ...info });
    }
    let targets = scored.filter((x) => x.media && !x.busy);
    if (!targets.length) targets = scored.filter((x) => x.visible && !x.busy).slice(-1);
    if (!targets.length) targets = scored.filter((x) => !x.busy).slice(-1);
    if (!targets.length) {
      st.lastError = 'RAM di atas batas, tapi semua tab sedang ada form/dialog; refresh tab dilewati.';
      console.log(`[ram-guard] profil "${p0.name}": ${st.lastError}`);
      return;
    }
    st.lastError = '';
    console.log(`[ram-guard] RAM profil "${p0.name}" ${Math.round(bytesAtTrigger / 1048576)} MB melewati batas; mode ${mode}: refresh ${targets.length} tab (profil tidak ditutup).`);
    for (const t of targets) {
      await t.pg.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    }
    // Habis clean RAM (refresh tab): tab Spotify yang di-refresh biasanya
    // berhenti di keadaan pause. Auto Play menekannya lagi bila ON.
    if (targets.some((t) => SPOTIFY_URL_RE.test(t.pg.url() || ''))) {
      scheduleSpotifyMacro(id, 'ram-refresh', 3000);
    }
  } catch (e) {
    st.lastError = `Refresh tab RAM gagal: ${String(e.message || e).split('\n')[0]}`;
    console.error(`[ram-guard] profil "${p0.name}": ${st.lastError}`);
  } finally {
    st.acting = false;
  }
}

async function ramTick() {
  if (ramMeasureBusy) return;
  const ids = [...running.keys()];
  if (!ids.length) return;
  ramMeasureBusy = true;
  try {
    const measured = await measureProfileRam(ids);
    const profiles = load();
    for (const id of ids) {
      const st = ramStateOf(id);
      const m = measured.get(id);
      if (m) {
        st.bytes = m.bytes; st.at = Date.now(); st.rootPids = m.rootPids; st.metric = m.metric || '';
        if (st.peakBytes == null || m.bytes > st.peakBytes) { st.peakBytes = m.bytes; st.peakAt = st.at; }
      }
      else if (Date.now() - st.at > RAM_CHECK_MS * 4) st.bytes = null;
      const p = profiles.find((x) => x.id === id);
      if (!p || !m || st.restarting || st.acting || manualRunning.has(id)) continue;
      const guard = effectiveRamGuard(p);
      if (!guard.enabled) { st.overCount = 0; st.overSince = 0; continue; }
      if (m.bytes <= guard.limitMB * 1048576) { st.overCount = 0; st.overSince = 0; st.stagedLightAt = 0; continue; }
      const now = Date.now();
      if (!st.overSince) st.overSince = now;
      st.overCount++;
      const recent = st.restartTimes.filter((t) => now - t < 3600000).length;
      // Sampel kini tiap 2,5 detik, tapi aksi guard tetap tidak sensitif
      // lonjakan sesaat: harus di atas batas terus-menerus ±30 detik.
      if (now - st.overSince < RAM_OVER_MS) continue;
      // Koordinasi timer looping: restart RAM hanya di dalam periode NYALA
      // yang sama. Fase jeda/off = profil memang harus mati, jangan
      // dihidupkan di luar jadwal. Timer yang sebentar lagi mematikan
      // profil juga dilewati (biar timer yang menutup, bukan restart RAM).
      // State timer (fase, sisa waktu, hitungan loop) tidak pernah diubah
      // restart RAM; timerTick juga jeda selama restarting.
      const tm = timers.get(id);
      if (tm?.busy) continue; // timer sedang transisi nyala/jeda
      if (tm && tm.phase === 'off') { st.overCount = 0; st.overSince = 0; continue; }
      if (tm && tm.phase === 'on' && tm.until - now < 2 * 60000) continue;
      const recentActions = (st.actionTimes || []).filter((t) => now - t < 3600000).length;
      if (recentActions >= RAM_MAX_ACTIONS_PER_HOUR) {
        if (!st.lastError) {
          st.lastError = `RAM masih di atas batas, tapi aksi RAM guard sudah ${recentActions}× dalam 1 jam; dihentikan sementara agar tidak loop.`;
          console.error(`[ram-guard] profil "${p.name}": ${st.lastError}`);
        }
        continue;
      }
      // Pilihan mode: light = refresh tab saja; full = restart bersih;
      // staged = refresh tab dulu, bila cek berikutnya RAM masih di atas
      // batas (terus-menerus ±30 detik lagi) baru restart penuh.
      const stagedReadyForFull = guard.mode === 'staged' && st.stagedLightAt && now - st.stagedLightAt < 10 * 60000;
      if (guard.mode === 'light' || (guard.mode === 'staged' && !stagedReadyForFull)) {
        if (st.lastActionKind === 'light' && now - st.lastActionAt < RAM_LIGHT_COOLDOWN_MS) continue;
        refreshTabsForRam(id, m.bytes, guard.mode).catch((e) => console.error('[ram-guard]', e.message));
        continue;
      }
      if (now - st.lastRestartAt < RAM_RESTART_COOLDOWN_MS) continue;
      if (recent >= RAM_MAX_RESTARTS_PER_HOUR) {
        if (!st.lastError) {
          st.lastError = `RAM masih di atas batas, tapi restart otomatis sudah ${recent}× dalam 1 jam; dihentikan sementara agar tidak loop.`;
          console.error(`[ram-guard] profil "${p.name}": ${st.lastError}`);
        }
        continue;
      }
      st.lastActionMode = guard.mode;
      restartProfileForRam(id, m.bytes).catch((e) => console.error('[ram-guard]', e.message));
    }
  } finally {
    ramMeasureBusy = false;
  }
}

// ---------- Kill switch proxy ----------
// Profil berjalan berproxy dicek berkala lewat proxy-nya sendiri.
// Proxy LAMBAT tapi hidup (ms tinggi) TIDAK dihentikan, hanya ditandai
// "proxy lambat". Vonis mati hanya setelah gagal TEGAS berulang
// (407/refused/negara salah/direct: 3x) atau timeout berulang banyak
// (6x, timeout cek diperpanjang untuk proxy lambat). Sesudah vonis:
// tutup profil, ganti otomatis ke proxy hidup pool negara sama, lalu
// Start lagi (timer/makro lanjut). Tanpa pengganti: tetap berhenti,
// notif header, dicoba lagi tiap 5 menit. Tidak pernah Direct.
const KILL_INTERVAL = 30000, KILL_FIRM_FAILS = 3, KILL_SOFT_FAILS = 6, KILL_TIMEOUT = 45000;
const killState = new Map(); // id -> { firm, soft, busy }
const isFirmProxyError = (err) => /407|username\/password salah|ECONNREFUSED|IP terbaca|direct padahal/i.test(String(err || ''));
async function killSwitchTick() {
  for (const id of [...running.keys()]) {
    const p = load().find((x) => x.id === id);
    if (!p || !p.proxyServer || p.killSwitch === false) { killState.delete(id); continue; }
    const st = killState.get(id) || { firm: 0, soft: 0, busy: false };
    killState.set(id, st);
    if (st.busy) continue;
    st.busy = true;
    const ctxAtCheck = running.get(id);
    (async () => {
      let err = null, kres = null;
      try {
        kres = await Promise.race([checkProxy(p, false, false, false, 20000), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout cek proxy')), KILL_TIMEOUT))]);
        const mm = ipCountryMismatch(p, kres);
        if (mm) err = `IP terbaca ${mm.seen}, proxy seharusnya ${mm.expected} — profil dihentikan agar IP tidak bocor`;
        else if (kres && kres.direct) err = 'IP terbaca direct padahal profil berproxy — profil dihentikan';
      } catch (e) { err = String(e.message || e).split('\n')[0]; }
      st.busy = false;
      if (running.get(id) !== ctxAtCheck) { st.firm = 0; st.soft = 0; return; }
      const cur = load().find((x) => x.id === id);
      if (!cur || `${cur.proxyServer || ''}|${cur.proxyUsername || ''}` !== (ctxAtCheck && ctxAtCheck.proxyKey)) { st.firm = 0; st.soft = 0; return; }
      if (!err) {
        st.firm = 0; st.soft = 0;
        if (kres && kres.ms > PROXY_SLOW_MS) proxyHealthState.set(id, { slow: true, ms: kres.ms, at: Date.now() });
        else proxyHealthState.delete(id);
        return;
      }
      if (isFirmProxyError(err)) { st.firm++; st.soft = 0; } else st.soft++;
      if ((st.firm < KILL_FIRM_FAILS && st.soft < KILL_SOFT_FAILS) || !running.has(id)) return;
      console.error(`[kill-switch] proxy mati tegas, profil "${p.name}": ${err} — coba ganti proxy otomatis`);
      const ctx = running.get(id);
      const timerSnap = timers.get(id) ? { ...timers.get(id) } : null;
      try { await saveCookiesNow(id); } catch (e) {}
      running.delete(id); killState.delete(id); proxyHealthState.delete(id);
      await ctx.close().catch(() => {});
      try {
        const ensured = await ensureLiveProxy(load().find((x) => x.id === id) || p,
          { skipCurrentCheck: true, reason: err, autoRetry: !timerSnap });
        if (timerSnap) timers.set(id, timerSnap);
        await doStartProfile(ensured.profile, { preserveTimer: !!timerSnap, ensure: { alreadyVerified: true } });
        console.error(`[kill-switch] profil "${p.name}" jalan lagi dengan proxy pengganti negara sama`);
      } catch (e) {
        // Tanpa pengganti: berhenti + notif; timer dicoba lagi 5 menit,
        // tanpa timer auto-retry 5 menit (Stop manual membatalkannya).
        if (timerSnap) timers.set(id, { ...timerSnap, phase: 'off', busy: false, until: Date.now() + 5 * 60000 });
        console.error(`[kill-switch] profil "${p.name}" berhenti, belum ada pengganti: ${String(e.message || e).split('\n')[0]}`);
      }
    })();
  }
}
// Profil berhenti karena proxy mati tanpa pengganti (tanpa timer):
// coba lagi tiap 5 menit — proxy lama mungkin hidup lagi atau pool
// sudah ditambah user. Stop manual menghapus lastKill = batal.
let proxyRetryBusy = false;
async function proxyRetryTick() {
  if (proxyRetryBusy) return; proxyRetryBusy = true;
  try {
    for (const p of load()) {
      if (!p.lastKill || !p.lastKill.autoRetry || running.has(p.id) || manualRunning.has(p.id)) continue;
      if (p.lastKill.nextRetryAt && Date.now() < p.lastKill.nextRetryAt) continue;
      try { await doStartProfile(p, { ensure: { autoRetry: true } }); }
      catch (e) { /* ensureLiveProxy sudah menjadwalkan retry berikut */ }
    }
  } finally { proxyRetryBusy = false; }
}

if (require.main === module) {
  try { migrateSavedMacroGlobal(); } catch (e) { console.error('Migrasi makro global gagal:', e.message); }
  setInterval(() => killSwitchTick().catch(() => {}), KILL_INTERVAL);
  setInterval(() => proxyRetryTick().catch(() => {}), 60000);
  setInterval(() => ramTick().catch((e) => console.error('[ram-guard]', e.message)), RAM_CHECK_MS);
  const server = app.listen(PORT, '127.0.0.1');
  server.once('listening', () => {
    console.log(`Profile Manager: http://127.0.0.1:${PORT} (headless=${HEADLESS})`);
    updateVersions().catch(() => {}); // versi browser otomatis diperbarui saat start (diam-diam jika offline)
    openUi(true);
    // Habis update dari dashboard: buka lagi profil yang tadi berjalan,
    // satu per satu berjeda supaya tidak berat bersamaan.
    try {
      const ids = JSON.parse(fs.readFileSync(RESTART_PROFILES_FILE, 'utf8'));
      fs.rmSync(RESTART_PROFILES_FILE, { force: true });
      if (Array.isArray(ids) && ids.length) {
        (async () => {
          for (const id of ids) {
            const p = load().find((x) => x.id === id);
            if (!p || running.has(id)) continue;
            try { await doStartProfile(p); } catch (e) { console.error('[update] gagal membuka lagi profil', p.name, e.message); }
            await new Promise((r) => setTimeout(r, 1500));
          }
        })();
      }
    } catch (e) {}
  });
  server.once('error', (e) => { if (e.code === 'EADDRINUSE') openUi(false); else { console.error(e); process.exit(1); } });
}
module.exports = { macroStage, scheduleSpotifyMacro, macroStateOf, cancelAllMacros, forceStopAllMacros, clearMacroForceStop, macroForceStopActive, macroSleep, macroCancelRequested, MACRO_MAX_PARALLEL, launch, checkProxy, connectionModeOf, proxyGuardBlocked, ipCountryMismatch, scrubDirectChecks, normalizeConnectionMode, classifySpotifyPlayBlock, observeSpotifyPlayState, noteMacroPlayClick, parseShuffleState, parseRepeatState, saveCookiesNow, running, splitLikedSongs, likedRowMatchesSong, trackInLikeList, observeContextGuard, classifyPlaybackContext, normZoom, snapZoom, ZOOM_STEPS, applyZoomToPage, applyZoomToContext, spotifyPageState, pullBackToLikedSongs, dismissOfferBanner, waitOutSpotifyAd, macroSettings, macroQueueInfo, macroCommandLabel, macroFieldsOf, macroSettingsRaw, macroScanSignature, effectiveMacroFields, normMacroGlobal, upsertPoolEntry, dedupePool, replacementCandidates, isFirmProxyError };

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);