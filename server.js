// ---------- Penangkap error terakhir (v94) ----------
// Promise yang lolos tanpa catch atau exception di jalur jarang tidak boleh
// mematikan server diam-diam: catat dengan jejak waktu dan stack, server
// tetap jalan. Error fatal yang berulang tetap tercatat satu per satu
// (tidak ditelan), tapi dibatasi lajunya supaya log tidak banjir.
let lastGlobalErrorAt = 0;
let suppressedGlobalErrors = 0;
function logGlobalError(kind, err) {
  const now = Date.now();
  if (now - lastGlobalErrorAt < 1000) { suppressedGlobalErrors++; return; }
  lastGlobalErrorAt = now;
  const extra = suppressedGlobalErrors ? ` (+${suppressedGlobalErrors} error serupa dalam 1 detik terakhir)` : '';
  suppressedGlobalErrors = 0;
  console.error(`[${new Date(now).toISOString()}] ${kind}${extra}:`, (err && err.stack) || err);
}
process.on('unhandledRejection', (reason) => logGlobalError('unhandledRejection', reason));
process.on('uncaughtException', (err) => logGlobalError('uncaughtException', err));

const express = require('express');
const { chromium, request } = require('playwright');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const net = require('net');
const { spawn, spawnSync, execFile } = require('child_process');
const ProxyChain = require('proxy-chain');
const { assignProxies } = require('./proxy-assign');
const { decideUpdate } = require('./update-check');
const ytMusic = require('./ytmusic');
const antibot = require('./antibot'); // v132 anti-bot
const geoConsensus = require('./geo'); // v133 konsensus geo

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
    return normalizeCountries(mapSecrets(JSON.parse(fs.readFileSync(DB_FILE, 'utf8')), decryptValue)).map((p) => stripMacroFields(p));
  } catch (e) {
    // profiles.json rusak: pulihkan dari backup rotasi terbaru yang masih valid.
    console.error('profiles.json rusak, mencoba backup terakhir:', e.message);
    try {
      const files = fs.readdirSync(BACKUP_DIR).filter((f) => /^profiles-.*\.json$/.test(f)).sort().reverse();
      for (const f of files) {
        try { return normalizeCountries(mapSecrets(JSON.parse(fs.readFileSync(path.join(BACKUP_DIR, f), 'utf8')), decryptValue)).map((p) => stripMacroFields(p)); } catch (e2) {}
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
  for (const p of list || []) {
    if (!p || typeof p !== 'object') continue;
    // Makro dihapus (v87): field makro lama dibersihkan dari data tersimpan.
    for (const k of ['macroFollowGlobal','macroAutoOn','macroNonPause','macroSearchTitle','macroShuffleLoop','macroPenjaga','macroSongTitle','macroLikeSongs','macroDone','macroAutoPlayRam','macroSongsPerArtist']) delete p[k];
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
const manualLaunching = new Set(); // id yang Login Manual-nya sedang disiapkan (belum spawn)
const timers = new Map(); // id -> { phase: 'on'|'off', until, busy, randomDelayMin }
// Jadwal Start massal ber-jeda acak PERSISTEN di data/pending-actions.json
// (v95): server restart/update tidak menghilangkan jadwal yang belum jatuh
// tempo; dipulihkan saat startup (restorePendingActions). Map ini menyimpan
// dirinya sendiri setiap set/delete/clear, jadi semua jalur pembatalan
// (Start/Stop manual, hapus profil, Stop paksa, Play Aktivitas) ikut
// terhapus dari file tanpa perlu diubah satu-satu.
const PENDING_ACTIONS_FILE = path.join(DATA_DIR, 'pending-actions.json');
function savePendingActions() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    writeFileAtomic(PENDING_ACTIONS_FILE, JSON.stringify([...pendingActions.entries()]
      .map(([id, e]) => ({ id, action: e.action, until: e.until, delayMin: e.delayMin, token: e.token })), null, 2));
  } catch (e) { console.error('Simpan jadwal Start massal gagal:', e.message); }
}
class PendingActionsMap extends Map {
  set(k, v) { super.set(k, v); savePendingActions(); return this; }
  delete(k) { const had = super.delete(k); if (had) savePendingActions(); return had; }
  clear() { if (this.size) { super.clear(); savePendingActions(); } }
}
const pendingActions = new PendingActionsMap(); // id -> { action: 'start'|'stop', until, delayMin, token }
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
// v133: mismatch tegas (hard) hanya bila semua sumber geo sepakat
// negara lain dan belum di-override Noah. Beda bacaan antar sumber
// (mis. LT vs DE) hanya peringatan, Start/kill-switch tidak memblokir.
const ipCountryMismatch = (p, result) => {
  const mm = geoConsensus.geoMismatch(p, result);
  return mm && mm.hard ? mm : null;
};
const geoWarningOf = (p, result) => geoConsensus.geoMismatch(p, result);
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
  'browser', 'browserLock', 'os', 'fonts', 'titlePrefix', 'videoInputs', 'audioInputs', 'audioOutputs', 'killSwitch', 'requireProxy', 'followScreen', 'winWidth', 'winHeight', 'zoom', 'timerOn', 'onMinutes', 'offMinutes', 'loopCount', 'randomMin', 'randomMax', 'randomOpenMin', 'randomOpenMax', 'randomCloseMin', 'randomCloseMax', 'deviceScaleFactor', 'deviceModel', 'ramGuard', 'ramLimitMB', 'ramMode', 'proxyGeo', 'musicPlatform', 'ytMusicList', 'extSpotify', 'extYtMusic', 'musicAutoUrl',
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
  } catch (e) { /* badge saja */ }
}
const noteSpotifyLogin = (id, loggedIn) => noteLoginStatus(id, 'spotifyLogin', loggedIn);
const noteSpotifyLoginFromState = (id, state) => {
  if (!state || typeof state.loggedIn !== 'boolean') return;
  const st = badgeStateOf(id);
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
  const st = badgeStateOf(id);
  st.loginOutHits = 0; st.loginOutSince = 0;
  noteSpotifyLogin(id, false);
};
function stripMacroFields(target) {
  for (const k of ['macroFollowGlobal','macroAutoOn','macroNonPause','macroSearchTitle','macroShuffleLoop','macroPenjaga','macroSongTitle','macroLikeSongs','macroDone','macroAutoPlayRam','macroSongsPerArtist']) delete target[k];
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
// State badge login/play runtime saja (baca saja, tidak disimpan).
const badgeState = new Map();
const badgeStateOf = (id) => {
  let st = badgeState.get(id);
  if (!st) { st = { loginOutHits: 0, loginOutSince: 0, lastLoginCheckAt: 0, lastYtCheckAt: 0, lastSpotifyCheckAt: 0, playing: null, playObs: null }; badgeState.set(id, st); }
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
// Play ulang paused (v100): bawaan OFF. ON = tiap 15 menit profil
// aktif yang Spotify-nya paused diklik Play sekali; yang playing
// tidak disentuh (label tombol menentukan klik). Bukan makro lama.
const normPlayRetry = (v) => ({ enabled: !!(v && v.enabled === true) });
// Spotify Lock (v107): ekstensi bawaan mengunci shuffle+repeat+play
// tetap ON + watchdog iklan stuck. Bawaan ON; OFF tersimpan.
const normSpotifyLock = (v) => ({ enabled: !(v && v.enabled === false) });
// Mode Ringan (v116): profil ringan seperti GoLogin. Bawaan ON;
// OFF = kembali persis pengaturan awal (flag launch + beban berkala
// server), tanpa menghapus/mengubah data, cookie, atau profil apa pun.
const normLightMode = (v) => ({ enabled: !(v && v.enabled === false) });
// Makro Follow Artis Spotify multi-artis (v101): daftar artis +
// judul lagu per artis ditentukan Noah. shuffle=false (bawaan) =
// urutan sesuai daftar; true = urutan artis/lagu diacak per profil.
const normSpotifyFollow = (v) => {
  const artists = [];
  for (const a of (v && Array.isArray(v.artists) ? v.artists : []).slice(0, 50)) {
    const name = String((a && a.name) || '').trim().slice(0, 120);
    if (!name) continue;
    const songs = [...new Set((Array.isArray(a.songs) ? a.songs : []).map((x) => String(x || '').trim().slice(0, 160)).filter(Boolean))].slice(0, 100);
    const ex = artists.find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (ex) ex.songs = [...new Set([...ex.songs, ...songs])].slice(0, 100);
    else artists.push({ name, songs });
  }
  return { artists, shuffle: !!(v && v.shuffle === true) };
};
const normActivity = (a) => {
  if (!a || !Array.isArray(a.ids)) return null;
  const ids = [...new Set(a.ids.filter((x) => typeof x === 'string' && /^[\w-]{1,64}$/.test(x)))].slice(0, 500);
  return ids.length ? { ids, savedAt: a.savedAt || null } : null;
};
function loadSettings() {
  try {
    const j = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    return { defaultBrowser: normBrowser(j.defaultBrowser) || 'chrome', autoRefresh: normAutoRefresh(j.autoRefresh), ramGuard: normRamGuardSettings(j.ramGuard), activity: normActivity(j.activity), timerGlobal: normTimerGlobal(j.timerGlobal), playRetry: normPlayRetry(j.playRetry), spotifyLock: normSpotifyLock(j.spotifyLock), spotifyFollow: normSpotifyFollow(j.spotifyFollow), lightMode: normLightMode(j.lightMode), ytMusic: ytMusic.normYtMusic(j.ytMusic) };
  } catch (e) {
    if (fs.existsSync(SETTINGS_FILE)) quarantineCorrupt(SETTINGS_FILE, e);
    return { defaultBrowser: 'chrome', autoRefresh: normAutoRefresh(null), ramGuard: normRamGuardSettings(null), activity: null, timerGlobal: null, playRetry: normPlayRetry(null), spotifyLock: normSpotifyLock(null), spotifyFollow: normSpotifyFollow(null), lightMode: normLightMode(null), ytMusic: ytMusic.normYtMusic(null) };
  }
}
// Simpan sebagian saja (merge): mengubah defaultBrowser tidak menghapus
// autoRefresh dan sebaliknya.
function saveSettings(st) {
  const cur = loadSettings();
  const next = {
    defaultBrowser: normBrowser(st && st.defaultBrowser) || cur.defaultBrowser,
    autoRefresh: st && st.autoRefresh ? normAutoRefresh(st.autoRefresh) : cur.autoRefresh,
    ramGuard: st && st.ramGuard ? normRamGuardSettings(st.ramGuard) : cur.ramGuard,
    activity: st && 'activity' in st ? normActivity(st.activity) : cur.activity,
    timerGlobal: st && 'timerGlobal' in st ? normTimerGlobal(st.timerGlobal) : cur.timerGlobal,
    playRetry: st && 'playRetry' in st ? normPlayRetry(st.playRetry) : cur.playRetry,
    spotifyLock: st && 'spotifyLock' in st ? normSpotifyLock(st.spotifyLock) : cur.spotifyLock,
    spotifyFollow: st && 'spotifyFollow' in st ? normSpotifyFollow(st.spotifyFollow) : cur.spotifyFollow,
    lightMode: st && 'lightMode' in st ? normLightMode(st.lightMode) : cur.lightMode,
    ytMusic: st && 'ytMusic' in st ? ytMusic.normYtMusic(st.ytMusic) : cur.ytMusic,
  };
  if (!next.timerGlobal) delete next.timerGlobal;
  writeFileAtomic(SETTINGS_FILE, JSON.stringify(next, null, 2));
  return next;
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
// v113 (permintaan Noah): notif "Restore pages? Chrome didn't shut
// down correctly" jangan muncul lagi. Dialog itu UI Chrome, BUKAN
// halaman web, jadi ekstensi/content script tidak bisa mengklik
// tutupnya. Cara yang benar: cegah munculnya — tandai profil
// keluar bersih di Preferences sebelum launch (exit_type Normal +
// exited_cleanly) dan kirim flag penekan bubble crash-restore di
// argumen launch (Start maupun Login Manual).
function cleanCrashRestorePrefs(profileDir) {
  if (!profileDir) return;
  try {
    const prefFile = path.join(profileDir, 'Default', 'Preferences');
    let prefs = {};
    try { prefs = JSON.parse(fs.readFileSync(prefFile, 'utf8')); } catch (e) { prefs = {}; }
    if (!prefs || typeof prefs !== 'object') prefs = {};
    antibot.holdRestorePrefs(prefs); // v132: tab restore dibuka manual sesudah Client Hints siap
    fs.mkdirSync(path.dirname(prefFile), { recursive: true });
    fs.writeFileSync(prefFile, JSON.stringify(prefs));
  } catch (e) { /* gagal menulis Preferences tidak boleh menggagalkan Start */ }
}
const NO_RESTORE_BUBBLE_ARGS = ['--disable-session-crashed-bubble', '--hide-crash-restore-bubble'];
// Mode ringan banyak profil (v116, permintaan Noah: seperti GoLogin,
// TANPA menghilangkan fungsi dan TANPA jadi terdeteksi). Hanya flag
// yang tidak terlihat situs: tidak menyentuh UA, fingerprint, bahasa,
// WebGL/GPU, cookie, ekstensi, Widevine, sync, translate, cast,
// safe browsing, atau autofill. Yang dikurangi murni beban latar:
// mode background sesudah tutup, crash reporter, aplikasi bawaan,
// hang monitor, prompt repost, upload metrik, service autorun,
// ukuran cache disk/media per profil, dan batas proses renderer
// agar belasan tab tidak meledakkan RAM (tab sedikit tidak terpengaruh).
const LIGHT_PROFILE_ARGS = [
  '--disable-background-mode',
  '--disable-breakpad',
  '--disable-crash-reporter',
  '--disable-default-apps',
  '--disable-hang-monitor',
  '--disable-prompt-on-repost',
  '--metrics-recording-only',
  '--no-service-autorun',
  '--disk-cache-size=67108864',
  '--media-cache-size=67108864',
  '--renderer-process-limit=10',
  '--process-per-site',
  '--disable-domain-reliability',
  '--no-pings',
];
// Fitur latar berat yang dimatikan (v116): cache halaman belakang
// (RAM; tombol Back tetap jalan, halaman dimuat ulang), hints
// optimasi/prefetch, saran feed tab baru, dan hitung oklusi jendela
// Windows (CPU; jendela tertutup memang tidak di-background-kan).
const LIGHT_DISABLE_FEATURES = ['BackForwardCache', 'OptimizationHints', 'InterestFeedContentSuggestions', 'CalculateNativeWinOcclusion'];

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

function workerPatchScript(cfg) {
  const prelude = antibot.workerPrelude(cfg);
  return `;(() => { try {
    const OrigWorker = window.Worker;
    if (!OrigWorker || window.__pmWorkerPatch) return;
    window.__pmWorkerPatch = true;
    const prelude = ${'${JSON.stringify(prelude)}'};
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
  } catch (e) {} })();`;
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
  return '(' + fpMain.toString() + ')(' + JSON.stringify(cfg) + ');' + workerPatchScript(cfg);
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

// Ukur ms proxy realistis (v115): waktu koneksi TCP ke server proxy,
// seperti angka Check Proxy GoLogin (~250ms Indo->US) dan ping speedtest
// (~300ms). Cara lama menghitung total request HTTPS geo (ipapi + cek
// silang datacenter) lewat proxy, hasilnya ribuan ms dan tidak realistis.
// Dua percobaan, ambil tercepat; gagal = null (pemanggil pakai total lama).
function measureTcpMs(host, port) {
  const once = () => new Promise((resolve) => {
    const t0 = Date.now();
    const sock = net.connect({ host, port: Number(port) });
    const done = (v) => { try { sock.destroy(); } catch (e) {} resolve(v); };
    sock.setTimeout(5000, () => done(null));
    sock.once('connect', () => done(Date.now() - t0));
    sock.once('error', () => done(null));
  });
  return Promise.all([once(), once()]).then((r) => {
    const ok = r.filter((x) => x != null);
    return ok.length ? Math.min(...ok) : null;
  });
}

async function detectGeo(proxy, hasProxy, deep, timeoutMs, expectedCountry) {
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
      ['ipapi.co', async () => {
        const j = await getJson('https://ipapi.co/json/');
        if (!j || j.error || !j.ip) throw new Error((j && j.reason) || 'ipapi.co gagal');
        const isp = j.org || '';
        const ipType = DC_RE.test(`${j.org} ${j.asn}`) ? 'DC' : 'ISP';
        return { ip: j.ip, country: j.country_code, city: j.city, lat: j.latitude, lon: j.longitude, timezone: j.timezone, isp, ipType };
      }],
      ['ipwho.is', async () => {
        const j = await getJson('https://ipwho.is/');
        if (!j.success) throw new Error(j.message || 'ipwho.is gagal');
        const c = j.connection || {};
        const isp = c.isp || c.org || '';
        const ipType = DC_RE.test(`${c.isp} ${c.org} ${c.domain}`) ? 'DC' : 'ISP';
        return { ip: j.ip, country: j.country_code, city: j.city, lat: j.latitude, lon: j.longitude, timezone: j.timezone && j.timezone.id, isp, ipType };
      }],
      ['geojs', async () => {
        const j = await getJson('https://get.geojs.io/v1/ip/geo.json');
        if (!j || !j.ip || !j.country_code) throw new Error('geojs gagal');
        const isp = j.organization_name || j.organization || '';
        const ipType = DC_RE.test(`${isp} ${j.asn}`) ? 'DC' : 'ISP';
        return { ip: j.ip, country: j.country_code, city: j.city, lat: j.latitude != null ? Number(j.latitude) : null, lon: j.longitude != null ? Number(j.longitude) : null, timezone: j.timezone, isp, ipType };
      }],
    ];
    // v133: semua sumber ditanya paralel lewat proxy yang sama,
    // lalu konsensus mayoritas/negara proxy (geo.js).
    const settled = await Promise.all(sources.map(async ([name, fn]) => {
      try { return { source: name, ok: true, ...(await fn()) }; }
      catch (e) { return { source: name, ok: false, error: String(e.message || e).split('\n')[0] }; }
    }));
    const res = geoConsensus.decideGeo(settled, expectedCountry);
    if (!res) {
      const errs = settled.map((x) => x.error).filter(Boolean);
      const best = errs.find((m) => /407|username|ECONNREFUSED|timeout|Timeout/i.test(m)) || errs[0] || 'semua sumber geo gagal';
      throw new Error('Gagal mendeteksi lokasi IP' + (hasProxy ? ' (cek proxy)' : '') + ': ' + best);
    }
    if (res.geoWarning) console.warn(`[geo] ${res.geoWarning}`);
    // Cek silang data center (hanya cek manual, agar kuota gratis tidak habis oleh kill switch)
    if (deep && res.ipType !== 'DC') {
      try {
        const x = await getJson('https://api.ipapi.is/');
        if (x.ip === res.ip && x.is_datacenter) res.ipType = 'DC';
      } catch (e) {}
    }
    return res;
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
        const geo = await detectGeo(r.proxy, true, deep, timeoutMs, expectedProxyCountry(p));
        const tcpMs = await measureTcpMs(n.host, n.port);
        return { ok: true, ms: tcpMs != null ? tcpMs : Date.now() - t0, ...geo, protocol, swapped: ord.swapped, username: ord.user, host: n.host, port: n.port };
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
          detectGeo(r.proxy, true, true, undefined, expectedProxyCountry(p)),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout cek proxy')), 20000)),
        ]);
        const tcpMs = await measureTcpMs(n.host, n.port);
        return { ok: true, ms: tcpMs != null ? tcpMs : Date.now() - t0, protocol, swapped: ord.swapped, username: ord.user, ...geo };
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
    ip: chosen.ip, country: chosen.country, city: chosen.city, lat: chosen.lat, geoReadings: chosen.geoReadings, geoDisagreement: chosen.geoDisagreement, geoAllAgreeOther: chosen.geoAllAgreeOther, geoWarning: chosen.geoWarning,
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
    const all = [...current, ...preserved];
    // v116 ringan: jangan enkripsi + tulis file tiap simpan berkala
    // bila isi cookie persis sama seperti simpanan terakhir.
    const hash = crypto.createHash('sha256').update(JSON.stringify(all)).digest('hex');
    if (ctx._cookieHash === hash) return;
    writeCookies(id, all);
    ctx._cookieHash = hash;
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
  if (launchingProfiles.has(profile.id) || manualRunning.has(profile.id) || manualLaunching.has(profile.id)) {
    const e = new Error('Profil ini sedang dibuka (Start/Login Manual sedang berjalan), tunggu sampai selesai.');
    e.status = 409; throw e;
  }
  launchingProfiles.add(profile.id);
  try { return await launchInner(profile, opts); }
  finally { launchingProfiles.delete(profile.id); }
}
async function launchInner(profile, opts = {}) {
  const cancelToken = launchCancel.get(profile.id) || 0;
  assertProxyAllowed(profile); // wajib proxy + proxy kosong -> jangan buka browser sama sekali
  if (running.has(profile.id)) { const e = new Error('Profile sudah berjalan'); e.status = 409; throw e; }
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
  // v113 (permintaan Noah): profil terbuka langsung masuk Liked
  // Songs sebagai tab pertama bila Kunci Shuffle+Loop+Play ON.
  // v123 (permintaan Noah 31 Des 2026): langsung Liked Songs
  // kadang blank/"something wrong", jadi tab pertama mendarat di
  // beranda https://open.spotify.com/ dulu, lalu ekstensi
  // meneruskan ke Liked Songs sesudah beranda termuat. Tab lain
  // dari riwayat/URL awal tetap dibuka sesudahnya (duplikat
  // beranda/Liked Songs dibuang). Lock OFF = perilaku lama.
  const SPOTIFY_HOME_URL = 'https://open.spotify.com/';
  const LIKED_SONGS_URL = 'https://open.spotify.com/collection/tracks';
  // v124 (perintah Noah): tiap profil memilih platform musik.
  // Profil YT Music mendarat di music.youtube.com TANPA akun,
  // ekstensi YT Music Lock membangun antrean daftarnya (Manda/Han);
  // tab Spotify lama tidak dibuka lagi. Profil Spotify perilaku
  // lama persis (beranda -> Liked Songs).
  const musicPlatform = ytMusic.normMusicPlatform(profile.musicPlatform);
  // v131: Kunci global ON saja tidak boleh memasukkan URL ke profil
  // bersih. Gerbangnya penetapan platform/ekstensi ON eksplisit per
  // profil (profil lama tanpa field tetap perilaku lama).
  const ytOnAtStart = musicPlatform === 'ytmusic' && ytMusic.musicAutoUrlAllowed(profile, 'ytmusic') && loadSettings().ytMusic.enabled;
  const lockOnAtStart = musicPlatform === 'spotify' && ytMusic.musicAutoUrlAllowed(profile, 'spotify') && loadSettings().spotifyLock.enabled;
  const baseUrls = savedUrls.length ? savedUrls : startUrls;
  const restoreUrls = ytOnAtStart
    ? ['https://music.youtube.com/', ...baseUrls.filter((u) => {
        const t = u.replace(/\/+$/, '');
        return !/^https:\/\/(open\.spotify\.com|music\.youtube\.com)/i.test(t);
      })]
    : lockOnAtStart
    ? [SPOTIFY_HOME_URL, ...baseUrls.filter((u) => {
        const t = u.replace(/\/+$/, '');
        return t !== LIKED_SONGS_URL && t !== 'https://open.spotify.com';
      })]
    : baseUrls;
  let isSmallApp = false;
  try {
    let geo = null;
    // GPS, timezone & bahasa SELALU mengikuti IP (proxy, atau IP asli bila direct).
    // Sengaja gagal (bukan diam-diam fallback) agar tidak membuka profil dengan lokasi yang tidak cocok dengan IP.
    try {
      geo = await detectGeo(proxy, !!profile.proxyServer, false, undefined, expectedProxyCountry(profile));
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
      const err = new Error(`Start ditahan: semua sumber geo sepakat IP ${launchMismatch.seen}, proxy profil "${profile.name || ''}" seharusnya ${launchMismatch.expected}. Klik "Tetap pakai ${launchMismatch.seen}" di dashboard bila memang benar, atau cek/ganti proxy-nya.`);
      err.status = 409; err.code = 'IP_MISMATCH';
      proxyBlockState.set(profile.id, { at: Date.now(), reason: err.message });
      throw err;
    }
    if (geo.timezone) eff.timezone = geo.timezone;
    if (!eff.timezone && COUNTRY_CAPITAL_GEO[geo.country]) eff.timezone = COUNTRY_CAPITAL_GEO[geo.country][3];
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
    const osWarn = antibot.osMismatch(profile.os, HOST_OS);
    if (osWarn) console.warn(`[profil:${profile.name || profile.id}] ${osWarn.message}`);
    const isMobileOs = osKey === 'android' || osKey === 'ios';
    const extArgsEarly = extensionArgs(profile);
    const extDirsEarly = extensionArgs.injectDirs ? extensionArgs.injectDirs(profile) : [];
    const launchExe = resolveLaunchExecutable(profile);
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
    // v112: profil Chrome tetap memakai Chrome ASLI (channel chrome),
    // BUKAN Chromium bawaan Playwright ("Chrome for Testing", label
    // "test" di browser profil + profil tidak jalan normal). Sejak
    // v107 ekstensi bawaan selalu disuntik, dan kode lama memaksa
    // Chrome+ekstensi pindah ke Chromium bawaan itu — itulah sumber
    // label test terus-menerus di semua profil Chrome.
    // Chrome asli >=137 mengabaikan --load-extension, jadi ekstensi
    // dimuat sesudah browser jalan lewat CDP Extensions.loadUnpacked
    // (perlu --enable-unsafe-extension-debugging). --load-extension
    // tetap dikirim + fitur penonaktifnya dimatikan sebagai cadangan
    // untuk Chrome yang masih menghormatinya.
    const isRealChrome = launchExe.browserId === 'chrome';
    const lightOn = loadSettings().lightMode.enabled;
    const disableFeatures = lightOn ? ['WebGPU', ...LIGHT_DISABLE_FEATURES] : ['WebGPU'];
    if (isRealChrome && extDirsEarly.length) disableFeatures.push('DisableLoadExtensionCommandLineSwitch');
    const opts = {
      headless: HEADLESS,
      viewport: { width: Number(eff.width) || (isMobileOs ? 390 : 1366), height: Number(eff.height) || (isMobileOs ? 844 : 768) },
      args: [
        '--no-first-run',
        '--no-default-browser-check',
        ...NO_RESTORE_BUBBLE_ARGS,
        '--disable-search-engine-choice-screen',
        // JANGAN pakai --disable-blink-features=AutomationControlled: flag
        // blink-features ada di daftar bad-flags Chromium, memicu infobar
        // "unsupported command-line flag" di Chrome/Edge/Brave/Opera/Vivaldi.
        // navigator.webdriver tetap false karena --enable-automation
        // diabaikan (ignoreDefaultArgs di bawah) + patch init script
        // fingerprint (berlaku frame utama & iframe; worker native false
        // selama --enable-automation tidak dipakai).
        `--disable-features=${disableFeatures.join(',')}`, // WebGPU membocorkan GPU asli; matikan konsisten
        // Musik (Spotify Web) boleh bunyi tanpa klik manual pertama;
        // tanpa ini sebagian profil terbuka tapi play ditahan kebijakan
        // autoplay Chrome sampai ada interaksi user.
        '--autoplay-policy=no-user-gesture-required',
        ...(lightOn ? LIGHT_PROFILE_ARGS : []),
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
    if (isRealChrome && extDirsEarly.length) opts.args.push('--enable-unsafe-extension-debugging');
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
    cleanCrashRestorePrefs(profileDir);
    ctx = await chromium.launchPersistentContext(profileDir, opts);
    // Muat ekstensi suntik ke Chrome asli lewat CDP (v112, lihat
    // catatan isRealChrome di atas). Kegagalan satu ekstensi TIDAK
    // menggagalkan Start: profil tetap jalan, kegagalan dicatat di
    // log server agar kelihatan, bukan diam-diam.
    if (isRealChrome && extDirsEarly.length) {
      try {
        const cdp = await ctx.browser().newBrowserCDPSession();
        for (const dir of extDirsEarly) {
          try {
            const r = await cdp.send('Extensions.loadUnpacked', { path: dir });
            console.log(`[ekstensi:${profile.name || profile.id}] termuat ${path.basename(dir)} id=${(r && r.id) || '?'}`);
          } catch (e) {
            console.error(`[ekstensi:${profile.name || profile.id}] GAGAL muat ${dir}: ${String(e.message || e).split('\n')[0]}`);
          }
        }
        await cdp.detach().catch(() => {});
      } catch (e) {
        console.error(`[ekstensi:${profile.name || profile.id}] sesi CDP ekstensi gagal: ${String(e.message || e).split('\n')[0]}`);
      }
    }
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
  let syncTick = 0;
  const syncTimer = setInterval(() => { captureUrls(); syncTick++; if (ctx.saveCookies && (!loadSettings().lightMode.enabled || syncTick % 3 === 0)) saveCookiesNow(profile.id); }, 5000); // cookie berkala 15 detik (v116); navigasi/tutup tetap simpan langsung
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
    // Lock ON: tab pertama dipaksa ke Liked Songs walau sesi Chrome
    // memulihkan tab lain (kecuali sudah di Liked Songs).
    if (ytOnAtStart) {
      if (!/music\.youtube\.com/i.test(cur || '')) openUrl(firstPage, restoreUrls[0]);
    } else if (lockOnAtStart) {
      if (!/open\.spotify\.com\/collection\/tracks\b/i.test(cur || '')) openUrl(firstPage, restoreUrls[0]);
    } else if (!cur || cur === 'about:blank' || !isRestorableUrl(cur)) {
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
  // Play dijaga ekstensi Kunci Shuffle+Loop+Play (v107/v108):
  // profil Start langsung kebagian ekstensinya, tidak ada makro Play.
  return ctx;
}

// ---------- Badge login/play (baca saja) ----------
// Hanya membaca tab yang sudah terbuka; tidak mengklik, tidak membuka
// tab baru, tidak menjalankan perintah apa pun di halaman.
const SPOTIFY_URL_RE = /^https:\/\/open\.spotify\.com\//i;
async function badgeStage(promise, timeoutMs) {
  let timer;
  try {
    const value = await Promise.race([promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs); })]);
    return { ok: true, value };
  } catch (e) { return { ok: false, value: null, error: e }; }
  finally { clearTimeout(timer); }
}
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
const parsePlaybackSeconds = (text) => {
  const m = String(text || '').trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
  return m ? (Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3])) : null;
};
function observeSpotifyPlayState(st, state, now = Date.now()) {
  const s = state || {};
  const prev = st.playObs || null;
  const sameTrack = !prev || !prev.title || !s.currentTitle || prev.title === s.currentTitle;
  const freshPrev = prev && now - prev.at >= 300 && now - prev.at <= 20000 && sameTrack;
  const progressMoved = !!(freshPrev && prev.progress != null && s.progress != null && s.progress > prev.progress);
  const prevSec = parsePlaybackSeconds(prev ? prev.positionText : '');
  const curSec = parsePlaybackSeconds(s.positionText);
  // Lompatan posisi besar (restore/seek sesudah profil dibuka ulang)
  // bukan bukti bunyi; posisi lagu yang jalan naik seiring waktu.
  const positionMoved = !!(freshPrev && prevSec != null && curSec != null && curSec > prevSec
    && curSec - prevSec <= (now - prev.at) / 1000 + 2);
  // Bukti bunyi yang tegas hanya label Pause di tombol player, atau
  // progress/posisi bergerak TANPA label Play. mediaSession bisa
  // nyangkut 'playing' sesudah profil dibuka ulang padahal tombolnya
  // masih Play dan lagu diam — v92 percaya itu, klik Play dilewati,
  // tombol Play jadi tidak jalan. Label tombol yang menentukan.
  const evidencePlaying = !!s.pauseLabel
    || !!((progressMoved || positionMoved) && !s.playLabel);
  st.playObs = { at: now, progress: s.progress != null ? s.progress : null, positionText: s.positionText || '', title: s.currentTitle || '' };
  return { ...s, playing: evidencePlaying, evidencePlaying, progressMoved, positionMoved,
    verdict: evidencePlaying ? 'playing' : s.paused ? 'paused' : 'unknown' };
}
async function spotifyPageState(page) {
  try {
    const rawStage = await badgeStage(page.evaluate(() => {
      const visible = (el) => {
        if (!el) return false;
        const r = el.getClientRects && el.getClientRects();
        return !!(r && r.length) && getComputedStyle(el).visibility !== 'hidden';
      };
      // Tombol play/pause yang sebenarnya saja. Fallback generik
      // "tombol footer pertama" bisa menunjuk tombol lain dan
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
      const ms = (navigator.mediaSession && navigator.mediaSession.playbackState) || 'none';
      const metaTitle = (navigator.mediaSession && navigator.mediaSession.metadata
        && navigator.mediaSession.metadata.title) || '';
      const prog = document.querySelector('[data-testid="playback-progressbar"] [role="slider"], [data-testid="playback-progressbar"] input, footer [role="slider"][aria-valuenow]');
      const progress = prog ? Number(prog.getAttribute('aria-valuenow') || prog.value) : NaN;
      const posEl = document.querySelector('[data-testid="playback-position"]');
      // Label play/pause semua bahasa locale profil (DE/FR/SE/ES/ID/GB):
      // tombol berlabel Pause/Pausa/Pausar = lagu SEDANG jalan.
      const pauseLabel = /^(pause|jeda|pausa|pausar|pauze|pauzeren|anhalten|pausieren|mettre en pause|keskeyt|pauza|wstrzymaj|pozastavit|duraklat)\b/i.test(label);
      const playLabel = /^(play|putar|mainkan|wiedergabe|abspielen|lecture|lire|reproducir|spela|afspelen|riproduci|toista|odtwarzaj|přehrát|çal|tocar|reproduzir)\b/i.test(label);
      const playing = pauseLabel;
      const paused = playLabel || (!pauseLabel && ms === 'paused');
      const hasMain = !!document.querySelector('main, [data-testid="root"]');
      const hasContent = hasMain && document.body && document.body.innerText.trim().length > 40;
      const nowBar = document.querySelector('[data-testid="now-playing-bar"], footer');
      const nowText = nowBar ? String(nowBar.innerText || '') : '';
      const adEl = document.querySelector('[data-testid="ad-countdown"], [data-testid*="advertisement" i], [aria-label="Advertisement" i], [aria-label="Iklan" i]');
      const adPlaying = !!(visible(adEl)
        || /^(advertisement|iklan|sponsored|disponsori)$/i.test(String(metaTitle || '').trim())
        || /(^|\n)\s*(advertisement|iklan)\s*(\n|·|$)/i.test(nowText));
      const durEl = document.querySelector('[data-testid="playback-duration"]');
      return {
        adPlaying, playing, paused, pauseLabel, playLabel, mediaState: ms, hasPlayer: !!btn,
        currentTitle: cur ? String(cur.textContent || '').trim() : String(metaTitle || '').trim(),
        progress: Number.isFinite(progress) ? progress : null,
        positionText: posEl ? String(posEl.textContent || '').trim() : '',
        onAccountsPage: /accounts\.spotify\.com|\/login\b/i.test(location.href),
        hasLoginButton: !!loginBtn, hasUserWidget: !!userWidget, hasProfileLink,
        pageReady: document.readyState !== 'loading' && hasContent,
      };
    }), 15000);
    if (!rawStage.ok) throw new Error('cek halaman Spotify timeout');
    const raw = rawStage.value;
    const loggedIn = classifySpotifyLogin(raw);
    return { ...raw, loggedIn, loggedOut: loggedIn === false };
  } catch (e) {
    return { playing: false, paused: false, mediaState: 'none', hasPlayer: false, currentTitle: '', progress: null, positionText: '', loggedOut: false, loggedIn: null, onAccountsPage: /accounts\.spotify\.com/i.test(page.url() || ''), hasLoginButton: false, hasUserWidget: false, hasProfileLink: false, pageReady: false, adPlaying: false };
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
    const stg = await badgeStage(page.evaluate(() => {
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
    const stg = await badgeStage(page.evaluate(() => {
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
let badgeTickBusy = false;
async function badgeTick() {
  if (badgeTickBusy || !running.size) return;
  badgeTickBusy = true;
  try {
    const ids = [...running.keys()];
    let idx = 0;
    const worker = async () => {
      while (idx < ids.length) {
        const id = ids[idx++];
        const ctx = running.get(id);
        if (!ctx) continue;
        const st = badgeStateOf(id);
        await checkYoutubeBadges(id, ctx, st);
        const page = ctx.pages().find((pg) => SPOTIFY_URL_RE.test(pg.url() || ''));
        if (!page || page.isClosed()) {
          notePlayState(id, 'spotify', null);
          if (ctx.pages().some((pg) => /accounts\.spotify\.com/i.test(pg.url() || ''))) noteSpotifyLogin(id, false);
          continue;
        }
        if (Date.now() - (st.lastSpotifyCheckAt || 0) < 10000) continue;
        st.lastSpotifyCheckAt = Date.now();
        const state = observeSpotifyPlayState(st, await spotifyPageState(page));
        st.playing = state.playing;
        notePlayState(id, 'spotify', state.adPlaying ? 'ad' : state.evidencePlaying ? 'playing' : state.paused ? 'paused' : 'unknown');
        noteSpotifyLoginFromState(id, state);
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, ids.length) }, worker));
  } finally { badgeTickBusy = false; }
}
setInterval(() => badgeTick().catch((e) => console.error('[badge]', e.message)), 5000);

// ---------- Helper Spotify (Play ulang paused + Follow Artis) ----------
// Makro Play dihapus (v108, perintah Noah): menjaga Play/shuffle/
// looping sekarang tugas ekstensi Kunci Shuffle+Loop+Play. Helper
// di bawah tetap dipakai Play ulang paused dan Follow Artis.
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
// Proxy ms besar: MENUNGGU elemen/halaman siap, bukan jeda tetap.
const MACRO_STEP_TIMEOUT_MS = 20000; // tunggu Play Button visible/enabled
const MACRO_LOAD_TIMEOUT_MS = 15000; // tunggu halaman/DOM siap
// Tunggu loading halaman mereda: DOMContentLoaded + DOM utama ter-render
// (readyState bukan loading), lalu networkidle singkat best-effort.
// Mengembalikan true bila DOM siap sebelum timeout.
async function waitSpotifyPageSettled(page, timeoutMs) {
  const until = Date.now() + timeoutMs;
  const left = () => Math.max(1, until - Date.now()); // timeout 0 Playwright = tanpa batas
  await page.waitForLoadState('domcontentloaded', { timeout: left() }).catch(() => {});
  const domReady = await page.waitForFunction(
    () => document.readyState !== 'loading'
      && !!document.querySelector('main, [data-testid="root"]')
      && !!(document.body && document.body.innerText.trim().length > 40),
    null, { timeout: left(), polling: 500 },
  ).then(() => true).catch(() => false);
  if (domReady) await page.waitForLoadState('networkidle', { timeout: 2500 }).catch(() => {});
  return domReady;
}
// Tunggu Play Button (Liked Songs hijau / player bawah) muncul, visible,
// dan enabled — bukan langsung query sekali lalu menyerah saat proxy
// lambat membuat tombolnya belum ter-render.
async function waitSpotifyPlayButton(page, timeoutMs) {
  return page.waitForFunction(() => {
    const visible = (el) => {
      if (!el) return false;
      const r = el.getClientRects && el.getClientRects();
      return !!(r && r.length) && getComputedStyle(el).visibility !== 'hidden'
        && !el.disabled && el.getAttribute('aria-disabled') !== 'true';
    };
    if (visible(document.querySelector('button[data-testid="play-button"][aria-label="Play Liked Songs"]'))) return true;
    if (visible(document.querySelector('button[data-testid="play-button"][aria-label="Pause Liked Songs"]'))) return true;
    if (visible(document.querySelector('[data-testid="control-button-playpause"]'))) return true;
    const ppRe = /^(pause|jeda|pausa|pausar|pauze|pauzeren|anhalten|pausieren|mettre en pause|keskeyt|pauza|wstrzymaj|pozastavit|duraklat|play|putar|mainkan|wiedergabe|abspielen|lecture|lire|reproducir|spela|afspelen|riproduci|toista|odtwarzaj|přehrát|çal|tocar|reproduzir)\b/i;
    return [...document.querySelectorAll('[data-testid="now-playing-bar"] button[aria-label], footer button[aria-label]')]
      .some((b) => visible(b) && ppRe.test(String(b.getAttribute('aria-label') || b.title || '').trim()));
  }, null, { timeout: timeoutMs, polling: 250 }).then(() => true).catch(() => false);
}
async function clickSpotifyPlayOnce(page, shouldAbort) {
  const ready = await waitSpotifyPlayButton(page, MACRO_STEP_TIMEOUT_MS);
  if (!ready) return { error: `timeout ${MACRO_STEP_TIMEOUT_MS / 1000} dtk menunggu Play Button visible/enabled`, step: 'menunggu Play Button' };
  if (shouldAbort && shouldAbort()) return { aborted: true };
  const stg = await badgeStage(page.evaluate(() => {
    const visible = (el) => {
      if (!el) return false;
      const r = el.getClientRects && el.getClientRects();
      return !!(r && r.length) && getComputedStyle(el).visibility !== 'hidden'
        && !el.disabled && el.getAttribute('aria-disabled') !== 'true';
    };
    const pauseRe = /^(pause|jeda|pausa|pausar|pauze|pauzeren|anhalten|pausieren|mettre en pause|keskeyt|pauza|wstrzymaj|pozastavit|duraklat)\b/i;
    const playRe = /^(play|putar|mainkan|wiedergabe|abspielen|lecture|lire|reproducir|spela|afspelen|riproduci|toista|odtwarzaj|přehrát|çal|tocar|reproduzir)\b/i;
    // 1) Tombol Play Liked Songs (hijau) bila halaman itu yang terbuka.
    const liked = document.querySelector('button[data-testid="play-button"][aria-label="Play Liked Songs"]');
    if (visible(liked)) { liked.click(); return { clicked: 'liked-songs' }; }
    const likedPause = document.querySelector('button[data-testid="play-button"][aria-label="Pause Liked Songs"]');
    if (visible(likedPause)) return { alreadyPlaying: true };
    // 2) Play Button player bawah.
    let btn = document.querySelector('[data-testid="control-button-playpause"]');
    if (!visible(btn)) {
      btn = [...document.querySelectorAll('[data-testid="now-playing-bar"] button[aria-label], footer button[aria-label]')]
        .find((b) => visible(b) && (pauseRe.test(String(b.getAttribute('aria-label') || '').trim())
          || playRe.test(String(b.getAttribute('aria-label') || '').trim()))) || null;
    }
    if (!btn) return { error: 'Play Button tidak ditemukan' };
    const label = String(btn.getAttribute('aria-label') || btn.title || '').trim();
    if (pauseRe.test(label)) return { alreadyPlaying: true };
    if (!playRe.test(label)) {
      // Label bahasa locale yang tidak dikenal: tombol
      // control-button-playpause tetap tombol Play/Pause yang
      // sebenarnya. Klik kecuali mediaSession bilang sedang jalan
      // (klik saat jalan malah pause).
      const ms = (navigator.mediaSession && navigator.mediaSession.playbackState) || 'none';
      if (btn.getAttribute('data-testid') !== 'control-button-playpause' || ms === 'playing') {
        return { error: 'Play Button tidak terbaca' };
      }
    }
    btn.click();
    return { clicked: 'player' };
  }), 10000);
  if (!stg.ok) return { error: 'klik Play Button timeout' };
  return stg.value || { error: 'Play Button tidak ditemukan' };
}
// ---------- Makro Follow Artis Spotify multi-artis (v101, anti-unlike v102, perbaikan like v103) ----------
// Perintah Noah: cari artis dulu, di-follow, lalu cari list judul
// lagu artis itu dan di-like. Judul ditentukan Noah per artis.
// Sudah Following / sudah ter-like dilewati. Menunggu elemen siap
// (proxy ms besar), jeda manusiawi antar
// aksi, log per langkah Bahasa Indonesia di status profil.
const spotifyFollowStatus = new Map(); // id -> {state,step,log[],at}
const spotifyFollowInFlight = new Set();
// Ekstensi Kunci Shuffle+Loop+Play jangan klik player bar / reload
// watchdog selama makro Follow Artis jalan: klik di luar menu "..."
// bisa menutup menu like, reload bisa memotong langkah makro.
// Tanda lewat sessionStorage (terbaca content script ekstensi),
// diperbarui tiap langkah, kedaluwarsa sendiri bila makro mati.
async function sfSetMacroBusy(page) {
  try { await page.evaluate(() => { try { sessionStorage.setItem('pmMacroBusyUntil', String(Date.now() + 180000)); } catch (e) {} }); } catch (e) {}
}
async function sfClearMacroBusy(page) {
  try { await page.evaluate(() => { try { sessionStorage.removeItem('pmMacroBusyUntil'); } catch (e) {} }); } catch (e) {}
}
const SPOTIFY_FOLLOW_STEP_MS = 25000;
function sfLog(id, msg) {
  const cur = spotifyFollowStatus.get(id) || { state: 'pending', step: '', log: [], at: Date.now() };
  cur.log = [...(cur.log || []), msg].slice(-60);
  cur.at = Date.now();
  spotifyFollowStatus.set(id, cur);
  let name = id;
  try { const p = load().find((x) => x.id === id); if (p && p.name) name = p.name; } catch (e) {}
  console.error(`[follow-artis] "${name}" ${msg}`);
}
function sfSet(id, state, step) {
  const cur = spotifyFollowStatus.get(id) || { log: [] };
  spotifyFollowStatus.set(id, { ...cur, state, step: step || '', at: Date.now() });
}
const sfSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sfHuman = () => sfSleep(1200 + Math.floor(Math.random() * 1800));
const sfShuffle = (arr) => { const a = [...arr]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
// --- Perlindungan anti-unlike/unfollow (v102) ---
// Laporan Noah: lagu yang sudah ter-like terkadang jadi unlike karena
// tombolnya terklik lagi. Aturannya sekarang: klik HANYA bila status
// jelas belum ter-like/belum follow dari beberapa sinyal sekaligus.
// Status tidak pasti = dilewati, tidak diklik. Sesudah klik, status
// diverifikasi; bila ternyata kembali belum ter-like/belum follow
// (unlike/unfollow tidak sengaja atau klik tidak terdaftar), diklik
// sekali lagi untuk mengembalikan.
// Fungsi in-page: action 'state' membaca status, action 'click'
// membaca ulang status di momen yang sama dan hanya mengklik bila
// jelas belum aktif. Mengembalikan 'aktif' | 'belum' | 'tidak-pasti'
// | 'tidak-ada'.
function sfLikeActionInPage({ title, action }) {
  const norm = (t) => String(t || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const rows = [...document.querySelectorAll('[data-testid="tracklist-row"], [role="row"]')];
  const row = rows.find((r) => {
    const link = r.querySelector('a[href*="/track/"]');
    return link && norm(link.textContent) === norm(title);
  }) || rows.find((r) => norm(r.textContent).includes(norm(title)) && r.querySelector('a[href*="/track/"]'));
  if (!row) return 'tidak-ada';
  row.scrollIntoView({ block: 'center' });
  const label = (b) => String(b.getAttribute('aria-label') || '').trim();
  const cands = [...row.querySelectorAll('button')].filter((b) =>
    b.getAttribute('data-testid') === 'add-button'
    || b.hasAttribute('aria-checked') || b.hasAttribute('aria-pressed')
    || /liked songs|your library|lagu yang disukai|pustaka|added|ditambahkan/i.test(label(b)));
  if (!cands.length) return 'tidak-ada';
  let aktif = 0, belum = 0;
  for (const b of cands) {
    const lab = label(b);
    const cls = String(b.className || '');
    let green = false;
    try {
      const els = [b, ...b.querySelectorAll('svg, svg path')];
      green = els.some((el) => {
        const cs = getComputedStyle(el);
        return /rgb\(\s*(30|29)\s*,\s*(215|185)\s*,\s*(96|84)\s*\)/.test(cs.color + ' ' + cs.fill + ' ' + cs.stroke);
      });
    } catch (e) {}
    if (b.getAttribute('aria-checked') === 'true' || b.getAttribute('aria-pressed') === 'true'
      || /remove from|hapus dari|^added$|^ditambahkan$|added to|ditambahkan ke/i.test(lab)
      || /(^|[-_ ])(active|checked|selected|added|liked)([-_ ]|$)/i.test(cls) || green) aktif++;
    if (b.getAttribute('aria-checked') === 'false' || b.getAttribute('aria-pressed') === 'false'
      || /^(add|save) to|^(tambahkan|simpan) ke/i.test(lab)) belum++;
  }
  // Sinyal bertentangan atau tidak ada sinyal jelas = tidak pasti.
  if (aktif && belum) return 'tidak-pasti';
  if (aktif) return 'aktif';
  if (!belum) return 'tidak-pasti';
  if (action === 'click') {
    const btn = cands.find((b) => !b.disabled);
    if (!btn) return 'tidak-pasti';
    btn.click();
    return 'diklik';
  }
  return 'belum';
}
// Cadangan menu "..." lagu (v103): bila tombol Like di baris tidak
// memberi sinyal status jelas, menu lagu memberi teks tegas
// "Save/Add to your Liked Songs" (belum) vs "Remove from your
// Liked Songs" (sudah). Hanya klik yang jelas belum.
function sfLikeMenuInPage({ title, action }) {
  const norm = (t) => String(t || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (action === 'open') {
    const rows = [...document.querySelectorAll('[data-testid="tracklist-row"], [role="row"]')];
    const row = rows.find((r) => { const l = r.querySelector('a[href*="/track/"]'); return l && norm(l.textContent) === norm(title); })
      || rows.find((r) => norm(r.textContent).includes(norm(title)) && r.querySelector('a[href*="/track/"]'));
    if (!row) return 'tidak-ada';
    row.scrollIntoView({ block: 'center' });
    row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    const more = [...row.querySelectorAll('button')].find((b) =>
      /more options|opsi lainnya|more/i.test(b.getAttribute('aria-label') || '')
      || b.getAttribute('data-testid') === 'more-button');
    if (!more) return 'tidak-ada';
    more.click();
    return 'dibuka';
  }
  const items = [...document.querySelectorAll('[role="menuitem"], [role="menu"] button, [data-testid="context-menu"] button')];
  const label = (b) => String(b.getAttribute('aria-label') || b.textContent || '').trim();
  const remove = items.find((b) => /remove from (your )?liked songs|hapus dari lagu yang disukai/i.test(label(b)));
  if (remove) return 'aktif';
  const add = items.find((b) => /(save|add) to (your )?liked songs|(simpan|tambahkan) ke lagu yang disukai/i.test(label(b)));
  if (!add) return items.length ? 'tidak-pasti' : 'tidak-ada';
  if (action === 'click') { add.click(); return 'diklik'; }
  return 'belum';
}
function sfFollowActionInPage({ action }) {
  const label = (b) => String(b.getAttribute('aria-label') || b.textContent || '').trim();
  const visible = (b) => { const r = b.getClientRects(); return r.length && !b.disabled; };
  const cands = [...document.querySelectorAll('main button, [data-testid="artist-page"] button, button')]
    .filter((b) => visible(b) && /^(follow|following|ikuti|mengikuti)$/i.test(label(b)));
  if (!cands.length) return 'tidak-ada';
  let aktif = 0, belum = 0;
  for (const b of cands) {
    const lab = label(b);
    if (/^(following|mengikuti)$/i.test(lab)
      || b.getAttribute('aria-pressed') === 'true' || b.getAttribute('aria-checked') === 'true') aktif++;
    if (/^(follow|ikuti)$/i.test(lab)
      && b.getAttribute('aria-pressed') !== 'true' && b.getAttribute('aria-checked') !== 'true') belum++;
  }
  if (aktif && belum) return 'tidak-pasti';
  if (aktif) return 'aktif';
  if (!belum) return 'tidak-pasti';
  if (action === 'click') { cands[0].click(); return 'diklik'; }
  return 'belum';
}
// Poll status in-page sampai jelas aktif/belum. 'tidak-pasti' diberi
// tenggang (status Spotify kadang telat tampil); lewat tenggang tetap
// tidak pasti = dilewati, tidak diklik.
async function sfPollState(page, fn, arg, timeoutMs, uncertainGraceMs) {
  const deadline = Date.now() + timeoutMs;
  let uncertainSince = 0;
  let last = 'tidak-ada';
  while (Date.now() < deadline) {
    last = await page.evaluate(fn, arg).catch(() => 'tidak-ada');
    if (last === 'aktif' || last === 'belum') return last;
    if (last === 'tidak-pasti') {
      if (!uncertainSince) uncertainSince = Date.now();
      if (Date.now() - uncertainSince >= uncertainGraceMs) return 'tidak-pasti';
    } else uncertainSince = 0;
    await sfSleep(500);
  }
  return last;
}
// Klik sekali (atomik: status dicek ulang di halaman saat klik),
// lalu verifikasi. Bila sesudah klik status jelas kembali 'belum'
// (unlike/unfollow tidak sengaja), klik sekali lagi untuk
// mengembalikan. Mengembalikan kode hasil untuk log.
async function sfClickAndVerify(page, fn, arg) {
  const first = await page.evaluate(fn, { ...arg, action: 'click' }).catch(() => 'tidak-ada');
  if (first !== 'diklik') return first === 'aktif' ? 'sudah' : first;
  await sfHuman();
  const after = await sfPollState(page, fn, { ...arg, action: 'state' }, 10000, 4000);
  if (after === 'aktif') return 'berhasil';
  if (after === 'tidak-pasti') return 'diklik-tidak-pasti';
  if (after === 'belum') {
    // Unlike/unfollow tidak sengaja atau klik pertama tidak
    // terdaftar: klik sekali lagi untuk mengembalikan, lalu cek.
    const again = await page.evaluate(fn, { ...arg, action: 'click' }).catch(() => 'tidak-ada');
    if (again !== 'diklik') return again === 'aktif' ? 'berhasil' : 'diklik-belum-terverifikasi';
    await sfHuman();
    const after2 = await sfPollState(page, fn, { ...arg, action: 'state' }, 10000, 4000);
    return after2 === 'aktif' ? 'berhasil-ulang' : 'diklik-belum-terverifikasi';
  }
  return 'diklik-belum-terverifikasi';
}
// Cari + buka halaman artis, klik Follow bila jelas belum follow.
// Sudah Following / status tidak pasti dilewati tanpa klik.
async function sfFollowArtist(page, artist) {
  await page.goto('https://open.spotify.com/search/' + encodeURIComponent(artist), { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  await sfSetMacroBusy(page);
  await waitSpotifyPageSettled(page, MACRO_LOAD_TIMEOUT_MS);
  const found = await page.waitForFunction((name) => {
    const norm = (t) => String(t || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const links = [...document.querySelectorAll('a[href*="/artist/"]')];
    const hit = links.find((a) => norm(a.textContent) === norm(name))
      || links.find((a) => norm(a.textContent).includes(norm(name)));
    if (hit) { hit.click(); return true; }
    return false;
  }, artist, { timeout: SPOTIFY_FOLLOW_STEP_MS, polling: 500 }).then(() => true).catch(() => false);
  if (!found) return 'tidak-ditemukan';
  await page.waitForURL(/\/artist\//, { timeout: SPOTIFY_FOLLOW_STEP_MS }).catch(() => {});
  await waitSpotifyPageSettled(page, MACRO_LOAD_TIMEOUT_MS);
  await sfHuman();
  const state = await sfPollState(page, sfFollowActionInPage, { action: 'state' }, SPOTIFY_FOLLOW_STEP_MS, 6000);
  if (state === 'aktif') return 'sudah';
  if (state === 'tidak-pasti') return 'tidak-pasti';
  if (state !== 'belum') return 'timeout';
  return sfClickAndVerify(page, sfFollowActionInPage, {});
}
// Cari judul lagu + nama artis, klik Like hanya bila jelas belum
// ter-like. Sudah ter-like / status tidak pasti dilewati tanpa klik
// supaya tidak jadi unlike.
async function sfLikeSong(page, artist, title) {
  // Halaman hasil lagu (/tracks) supaya baris lagu selalu tampil,
  // bukan kartu hasil teratas yang tidak punya tombol Like baris.
  await page.goto('https://open.spotify.com/search/' + encodeURIComponent(`${title} ${artist}`) + '/tracks', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  await sfSetMacroBusy(page);
  await waitSpotifyPageSettled(page, MACRO_LOAD_TIMEOUT_MS);
  const state = await sfPollState(page, sfLikeActionInPage, { title, action: 'state' }, SPOTIFY_FOLLOW_STEP_MS, 6000);
  if (state === 'aktif') return 'sudah';
  if (state === 'belum') return sfClickAndVerify(page, sfLikeActionInPage, { title });
  // Status baris tidak pasti / tombol tidak ketemu: coba menu "..."
  // lagu yang teksnya tegas, sebelum menyerah. Anti-unlike tetap:
  // menu "Remove" = sudah ter-like, tidak diklik.
  const opened = await page.evaluate(sfLikeMenuInPage, { title, action: 'open' }).catch(() => 'tidak-ada');
  if (opened === 'dibuka') {
    await sfSleep(900);
    const mState = await sfPollState(page, sfLikeMenuInPage, { title, action: 'state' }, 8000, 3000);
    if (mState === 'aktif') { await page.keyboard.press('Escape').catch(() => {}); return 'sudah-menu'; }
    if (mState === 'belum') {
      const clicked = await page.evaluate(sfLikeMenuInPage, { title, action: 'click' }).catch(() => 'tidak-ada');
      if (clicked === 'diklik') {
        await sfHuman();
        const after = await sfPollState(page, sfLikeActionInPage, { title, action: 'state' }, 10000, 4000);
        return after === 'aktif' ? 'berhasil-menu' : 'diklik-belum-terverifikasi';
      }
    }
    await page.keyboard.press('Escape').catch(() => {});
    return state === 'tidak-pasti' ? 'tidak-pasti' : 'tidak-ditemukan';
  }
  return state === 'tidak-pasti' ? 'tidak-pasti' : 'tidak-ditemukan';
}
async function runSpotifyFollow(id) {
  if (spotifyFollowInFlight.has(id)) return { id, skipped: 'sedang jalan' };
  const cfg = loadSettings().spotifyFollow;
  if (!cfg.artists.length) { sfSet(id, 'error', 'daftar artis kosong'); sfLog(id, 'daftar artis kosong, isi dulu di dialog Follow Artis'); return { id, error: 'daftar artis kosong' }; }
  const ctx = running.get(id);
  if (!ctx) { sfSet(id, 'error', 'profil belum Start'); sfLog(id, 'profil belum Start, makro tidak jalan'); return { id, error: 'profil belum Start' }; }
  spotifyFollowInFlight.add(id);
  spotifyFollowStatus.set(id, { state: 'pending', step: 'mulai', log: [], at: Date.now() });
  let page = null;
  try {
    page = ctx.pages().find((pg) => !pg.isClosed() && SPOTIFY_URL_RE.test(pg.url() || ''));
    if (!page) page = await ctx.newPage();
    await sfSetMacroBusy(page);
    const artists = cfg.shuffle ? sfShuffle(cfg.artists) : cfg.artists;
    let okCount = 0, failCount = 0;
    for (const a of artists) {
      if (!running.has(id)) { sfLog(id, 'profil tertutup di tengah makro, berhenti'); break; }
      sfSet(id, 'pending', `cari artis ${a.name}`);
      sfLog(id, `cari artis "${a.name}"…`);
      await sfSetMacroBusy(page);
      const fr = await sfFollowArtist(page, a.name).catch((e) => 'error:' + String(e.message || e).split('\n')[0]);
      if (fr === 'berhasil') { okCount++; sfLog(id, `artis "${a.name}" ditemukan, follow berhasil`); }
      else if (fr === 'sudah') { okCount++; sfLog(id, `artis "${a.name}" sudah di-follow, dilewati`); }
      else if (fr === 'tidak-pasti') { okCount++; sfLog(id, `status follow "${a.name}" tidak pasti, dilewati supaya tidak unfollow`); }
      else if (fr === 'berhasil-ulang') { okCount++; sfLog(id, `artis "${a.name}" sempat ter-unfollow/tidak terdaftar, diklik ulang dan follow berhasil`); }
      else if (fr === 'tidak-ditemukan') { failCount++; sfLog(id, `artis "${a.name}" tidak ditemukan di pencarian, lagu tetap dicari`); }
      else { failCount++; sfLog(id, `follow "${a.name}": ${fr} (timeout ${SPOTIFY_FOLLOW_STEP_MS / 1000} dtk menunggu elemen)`); }
      await sfHuman();
      const songs = cfg.shuffle ? sfShuffle(a.songs) : a.songs;
      for (const title of songs) {
        if (!running.has(id)) break;
        sfSet(id, 'pending', `cari lagu ${title}`);
        await sfSetMacroBusy(page);
        const lr = await sfLikeSong(page, a.name, title).catch((e) => 'error:' + String(e.message || e).split('\n')[0]);
        if (lr === 'berhasil') { okCount++; sfLog(id, `lagu "${title}" (${a.name}) ditemukan, like berhasil`); }
        else if (lr === 'sudah' || lr === 'sudah-menu') { okCount++; sfLog(id, `lagu "${title}" (${a.name}) sudah ter-like, dilewati`); }
        else if (lr === 'berhasil-menu') { okCount++; sfLog(id, `lagu "${title}" (${a.name}) ditemukan, like berhasil lewat menu lagu`); }
        else if (lr === 'tidak-pasti') { okCount++; sfLog(id, `lagu "${title}" (${a.name}) status like tidak pasti, dilewati supaya tidak unlike`); }
        else if (lr === 'berhasil-ulang') { okCount++; sfLog(id, `lagu "${title}" (${a.name}) sempat unlike/tidak terdaftar, diklik ulang dan like berhasil`); }
        else if (lr === 'tidak-ditemukan') { failCount++; sfLog(id, `lagu "${title}" (${a.name}) tidak ditemukan sesudah timeout ${SPOTIFY_FOLLOW_STEP_MS / 1000} dtk`); }
        else { failCount++; sfLog(id, `like "${title}" (${a.name}): ${lr}`); }
        await sfHuman();
      }
    }
    sfSet(id, failCount ? 'error' : 'ok', `selesai: ${okCount} berhasil, ${failCount} gagal`);
    sfLog(id, `selesai: ${okCount} berhasil, ${failCount} gagal`);
    return { id, okCount, failCount };
  } catch (e) {
    sfSet(id, 'error', String(e.message || e).split('\n')[0]);
    sfLog(id, 'gagal: ' + String(e.message || e).split('\n')[0]);
    return { id, error: String(e.message || e).split('\n')[0] };
  } finally { spotifyFollowInFlight.delete(id); if (page) await sfClearMacroBusy(page); }
}
async function runSpotifyFollowMany(ids) {
  const list = [...new Set((ids || []).filter((x) => typeof x === 'string'))].slice(0, 200);
  let idx = 0;
  const worker = async () => { while (idx < list.length) { const id = list[idx++]; await runSpotifyFollow(id).catch(() => {}); } };
  Promise.all(Array.from({ length: Math.min(3, list.length) }, worker)).catch(() => {});
  return list.length;
}

// ---------- Play ulang khusus paused (v100) ----------
// Tiap 15 menit (dan sekali saat di-ON-kan): profil aktif yang
// Spotify-nya terbaca paused diklik Play SEKALI. Yang playing tidak
// disentuh sama sekali: klik memakai clickSpotifyPlayOnce yang
// label tombolnya menentukan — masih Play berarti klik, Pause
// berarti jangan klik. Shuffle/looping tidak diubah. Profil yang
// terblokir wajib proxy dilewati (tidak pernah Direct). Makro
// Follow Artis yang lagi jalan tidak diganggu (klik Play bisa
// menutup menu like-nya).
const PLAY_RETRY_INTERVAL_MS = 15 * 60 * 1000;
let playRetryBusy = false;
async function playRetryTick() {
  if (playRetryBusy) return { checked: 0, clicked: 0, skipped: 0 };
  if (!loadSettings().playRetry.enabled) return { checked: 0, clicked: 0, skipped: 0 };
  playRetryBusy = true;
  let clicked = 0, skipped = 0;
  try {
    const profiles = load();
    const ids = [...running.keys()].filter((id) => {
      const rt = playRuntime.get(id);
      return rt && rt.spotify && rt.spotify.state === 'paused';
    });
    let idx = 0;
    const worker = async () => {
      while (idx < ids.length) {
        const id = ids[idx++];
        if (!loadSettings().playRetry.enabled) return;
        if (spotifyFollowInFlight.has(id)) { skipped++; continue; }
        const prof = profiles.find((x) => x.id === id);
        if (!prof || proxyGuardBlocked(prof)) { skipped++; continue; }
        const ctx = running.get(id);
        if (!ctx) { skipped++; continue; }
        const page = ctx.pages().find((pg) => !pg.isClosed() && SPOTIFY_URL_RE.test(pg.url() || ''));
        if (!page) { skipped++; continue; }
        try {
          const res = await clickSpotifyPlayOnce(page, () => !loadSettings().playRetry.enabled);
          if (res && res.clicked) {
            clicked++;
            await sleepMs(3000);
            const after = observeSpotifyPlayState(badgeStateOf(id), await spotifyPageState(page));
            notePlayState(id, 'spotify', after.adPlaying ? 'ad' : after.evidencePlaying ? 'playing' : after.paused ? 'paused' : 'unknown');
          } else skipped++;
        } catch (e) { skipped++; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, ids.length) }, worker));
    return { checked: ids.length, clicked, skipped };
  } finally { playRetryBusy = false; }
}
setInterval(() => playRetryTick().catch((e) => console.error('[play-ulang]', e.message)), PLAY_RETRY_INTERVAL_MS);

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
// Tolak Host asing (cegah DNS rebinding mencuri cookies/password lewat API lokal).
// Pengecualian: nama Tailscale Serve (*.ts.net) — hanya bisa dijangkau perangkat
// yang punya akses tailnet/share, tidak dari internet publik.
const TS_HOST_RE = /^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/i;
const hostAllowed = (host) =>
  [`127.0.0.1:${PORT}`, `localhost:${PORT}`].includes(host) || TS_HOST_RE.test(host || '');
const originAllowed = (origin) =>
  [`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`].includes(origin) ||
  /^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/i.test(origin || '');
app.use((req, res, next) => {
  if (!hostAllowed(req.headers.host)) return res.status(403).end();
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
    res.setHeader('Cache-Control', 'no-store');
    return next();
  }
  // v113: sinkron on/off ekstensi Spotify Lock. Endpoint ini hanya
  // membaca/menulis boolean enabled (tanpa data profil/akun), jadi
  // dikecualikan dari cookie sesi agar content script di
  // open.spotify.com bisa sinkron live; Origin-nya tetap dibatasi
  // persis https://open.spotify.com di handler-nya.
  if (req.path === '/ext-sync/spotify-lock' || req.path === '/ext-sync/yt-music') return next();
  if (req.path.startsWith('/api/') || req.path.startsWith('/extfiles/')) {
    const origin = req.headers.origin;
    if (origin && !originAllowed(origin)) {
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
  if (isUnlocked(req)) {
    // Sliding session (v95): isUnlocked menggeser kedaluwarsa server-side;
    // cookie browser juga diperpanjang dari aksi terakhir ini, jadi sesi
    // tidak putus 15 menit setelah unlock selama user masih aktif.
    const t = cookieValue(req, 'pm_unlock');
    if (t && lockEnabled()) {
      res.setHeader('Set-Cookie', `pm_unlock=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${UNLOCK_MS / 1000}`);
    }
    return next();
  }
  return res.status(401).json({ error: 'Dashboard terkunci. Masukkan password dashboard dulu.', code: 'LOCKED' });
});
const extensionArgs = require('./extensions')({
  app, load, save, DATA_DIR, PROFILES_DIR, chromeMajor,
  spotifyLockEnabled: () => loadSettings().spotifyLock.enabled,
  ytMusicConfig: (profile) => ({
    musicPlatform: ytMusic.normMusicPlatform(profile && profile.musicPlatform),
    ytList: ytMusic.normYtList(profile && profile.ytMusicList),
    ytMusic: loadSettings().ytMusic,
  }),
});
require('./chrome-import')({ app, load, save, PROFILES_DIR, normCountry: (v) => normCountry(v) });
const rotationCtl = require('./rotation')({ app, load, launch, running, timers, saveCookiesNow, DATA_DIR, normCountry: (v) => normCountry(v), startProfile: (p) => doStartProfile(p), stopProfile: (id) => doStopProfile(id) });
const SERVER_VERSION = 133;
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
// Play ulang khusus paused ON/OFF (bawaan OFF). ON langsung cek
// sekali, lalu tiap 15 menit; yang playing tidak disentuh.
app.get('/api/play-retry', (req, res) => res.json(loadSettings().playRetry));
app.post('/api/play-retry', (req, res) => {
  const enabled = req.body && req.body.enabled;
  if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'enabled harus true/false' });
  const saved = saveSettings({ playRetry: { enabled } });
  if (enabled) playRetryTick().catch((e) => console.error('[play-ulang]', e.message));
  res.json({ ...saved.playRetry });
});
// Spotify Lock ON/OFF (bawaan ON). v113: ekstensi bawaan SELALU
// disuntik saat profil Start dan keadaan on/off-nya sinkron live
// (ekstensi polling /ext-sync/spotify-lock tiap 5 detik + tombol
// on/off kecil di halaman Spotify), jadi mengubah toggle di
// dashboard ATAU di ekstensi langsung berlaku di semua profil
// yang jalan tanpa restart.
app.get('/api/spotify-lock', (req, res) => res.json(loadSettings().spotifyLock));
app.post('/api/spotify-lock', (req, res) => {
  const enabled = req.body && req.body.enabled;
  if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'enabled harus true/false' });
  const saved = saveSettings({ spotifyLock: { enabled } });
  res.json({ ...saved.spotifyLock, restartNeeded: 0 });
});
// Mode Ringan ON/OFF (v116, bawaan ON). OFF mengembalikan pengaturan
// awal persis untuk Start/Login Manual berikutnya dan beban berkala
// server; profil yang sedang jalan tidak diganggu, data/cookie utuh.
app.get('/api/light-mode', (req, res) => res.json(loadSettings().lightMode));
app.post('/api/light-mode', (req, res) => {
  const enabled = req.body && req.body.enabled;
  if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'enabled harus true/false' });
  const saved = saveSettings({ lightMode: { enabled } });
  res.json({ ...saved.lightMode, appliesOn: 'start-berikutnya' });
});
const extSyncCors = (req, res) => {
  const origin = req.headers.origin;
  if (origin && origin !== 'https://open.spotify.com' && origin !== 'https://music.youtube.com') return false;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    // Halaman publik (https) mengambil loopback: Chrome mewajibkan
    // izin Private Network Access pada preflight.
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.setHeader('Vary', 'Origin');
  }
  return true;
};
app.options('/ext-sync/spotify-lock', (req, res) => {
  if (!extSyncCors(req, res)) return res.status(403).end();
  res.status(204).end();
});
app.get('/ext-sync/spotify-lock', (req, res) => {
  if (!extSyncCors(req, res)) return res.status(403).json({ error: 'Origin ditolak' });
  res.json(loadSettings().spotifyLock);
});
app.post('/ext-sync/spotify-lock', (req, res) => {
  if (!extSyncCors(req, res) || req.headers.origin !== 'https://open.spotify.com') {
    return res.status(403).json({ error: 'Origin ditolak' });
  }
  const enabled = req.body && req.body.enabled;
  if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'enabled harus true/false' });
  const saved = saveSettings({ spotifyLock: { enabled } });
  res.json({ ...saved.spotifyLock });
});
// Makro Follow Artis Spotify multi-artis (v101): simpan daftar
// artis+judul, lalu jalankan ke profil terpilih yang sedang Start.
app.get('/api/spotify-follow', (req, res) => res.json(loadSettings().spotifyFollow));
app.post('/api/spotify-follow', (req, res) => {
  const saved = saveSettings({ spotifyFollow: req.body || {} });
  res.json(saved.spotifyFollow);
});
app.post('/api/spotify-follow/run', async (req, res) => {
  const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids : [];
  if (!ids.length) return res.status(400).json({ error: 'Pilih profil dulu (ceklis), lalu jalankan' });
  if (!loadSettings().spotifyFollow.artists.length) return res.status(400).json({ error: 'Daftar artis kosong, isi dan simpan dulu' });
  const uniq = [...new Set(ids.filter((x) => typeof x === 'string'))];
  const startedIds = uniq.filter((id) => running.has(id) && !spotifyFollowInFlight.has(id));
  const applied = await runSpotifyFollowMany(uniq);
  res.json({ applied, started: startedIds.length, notRunning: uniq.length - startedIds.length });
});
// YouTube Music (v124, perintah Noah): modul terpisah dari Spotify,
// tanpa akun. Dua daftar terpisah (Manda playlist artis, Han 4
// single pencarian), tiap profil memilih platform + daftarnya.
app.get('/api/yt-music', (req, res) => res.json(loadSettings().ytMusic));
app.post('/api/yt-music', (req, res) => {
  const saved = saveSettings({ ytMusic: req.body || {} });
  res.json(saved.ytMusic);
});
app.post('/api/profiles/music-platform', (req, res) => {
  const b = req.body || {};
  const platform = ytMusic.normMusicPlatform(b.platform);
  const list = ytMusic.normYtList(b.ytMusicList);
  const ids = new Set((Array.isArray(b.ids) ? b.ids : []).filter((x) => typeof x === 'string'));
  if (!ids.size) return res.status(400).json({ error: 'Pilih profil dulu (ceklis), lalu tetapkan platformnya' });
  const profiles = load();
  let updated = 0;
  for (const prof of profiles) {
    if (!ids.has(prof.id)) continue;
    prof.musicPlatform = platform;
    prof.ytMusicList = list;
    // Penetapan platform eksplisit oleh Noah: URL otomatis +
    // ekstensi platform itu ON, ekstensi platform lain OFF.
    prof.musicAutoUrl = true;
    prof.extSpotify = platform === 'spotify';
    prof.extYtMusic = platform === 'ytmusic';
    updated++;
  }
  if (!updated) return res.status(404).json({ error: 'Profil terpilih tidak ditemukan' });
  save(profiles);
  res.json({ updated, platform, ytMusicList: list, appliesOn: 'start-berikutnya' });
});
app.options('/ext-sync/yt-music', (req, res) => {
  if (!extSyncCors(req, res)) return res.status(403).end();
  res.status(204).end();
});
app.get('/ext-sync/yt-music', (req, res) => {
  if (!extSyncCors(req, res)) return res.status(403).json({ error: 'Origin ditolak' });
  res.json(loadSettings().ytMusic);
});
app.post('/ext-sync/yt-music', (req, res) => {
  if (!extSyncCors(req, res) || req.headers.origin !== 'https://music.youtube.com') {
    return res.status(403).json({ error: 'Origin ditolak' });
  }
  const enabled = req.body && req.body.enabled;
  if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'enabled harus true/false' });
  const saved = saveSettings({ ytMusic: { ...loadSettings().ytMusic, enabled } });
  res.json(saved.ytMusic);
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
  const allLines = (Array.isArray(req.body && req.body.lines) ? req.body.lines : []).map((l) => String(l || '').trim()).filter(Boolean);
  const lines = allLines.slice(0, 100);
  const skippedCount = allLines.length - lines.length; // >100: dilaporkan, tidak dipotong diam-diam
  const protocol = normProxyProtocol(req.body && req.body.protocol, 'auto');
  // Protokol per baris (switch tersimpan tiap proxy) mengalahkan protokol global.
  const protoList = Array.isArray(req.body && req.body.protocols) ? req.body.protocols : [];
  const protoAt = (i) => normProxyProtocol(protoList[i], '') || protocol;
  // Duplikat (host:port+username sama) hanya dicek sekali; hasil yang sama
  // dipetakan ke semua baris duplikatnya + ditandai duplicate.
  const uniq = [], slotOf = new Map();
  lines.forEach((line, i) => {
    let key = 'raw:' + line.toLowerCase();
    try { const q = parseProxyInput(line, protoAt(i)); key = poolKey(q.host, q.port, q.proxyUsername || ''); } catch (e) {}
    if (!slotOf.has(key)) { slotOf.set(key, uniq.length); uniq.push({ line, first: i }); }
  });
  const uniqResults = new Array(uniq.length);
  let idx = 0;
  async function worker() {
    while (idx < uniq.length) {
      const i = idx++;
      try {
        const parsed = parseProxyInput(uniq[i].line, protoAt(uniq[i].first));
        uniqResults[i] = await checkProxyBoth(parsed);
      } catch (e) {
        uniqResults[i] = { ok: false, error: String(e.message || e).split('\n')[0] };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, uniq.length || 1) }, worker));
  const results = lines.map((line, i) => {
    let key = 'raw:' + line.toLowerCase();
    try { const q = parseProxyInput(line, protoAt(i)); key = poolKey(q.host, q.port, q.proxyUsername || ''); } catch (e) {}
    const slot = slotOf.get(key);
    return { index: i, ...uniqResults[slot], ...(uniq[slot].first !== i ? { duplicate: true } : {}) };
  });
  try { updatePoolFromCheck(uniq.map((u) => u.line), uniq.map((u) => protoAt(u.first)), uniqResults); } catch (e) { console.error('[proxy-pool]', e.message); }
  res.json({ results, duplicates: lines.length - uniq.length, truncated: skippedCount > 0, skippedCount, totalLines: allLines.length, checkedLines: lines.length });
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
    for (const f of ['type', 'country', 'city', 'lat', 'lon', 'timezone', 'ms', 'protocol', 'protocolManual', 'health', 'lastError', 'username', 'password']) {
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
    protocol: x.protocol || 'auto', protocolManual: !!x.protocolManual, type: x.type || '', group: poolGroupOf(x),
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
  // Pilihan protokol manual user (switch HTTP/SOCKS5/Otomatis) tidak
  // ditimpa hasil cek otomatis; hanya switch eksplisit yang mengubahnya.
  if (proto && (inf.protocolManual || !entry.protocolManual)) entry.protocol = proto;
  if (inf.protocolManual) entry.protocolManual = true;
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
function syncPoolFromProfile(profile, check, explicitProtocol) {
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
      protocol: explicitProtocol ? norm.proxyProtocol : ((check && check.protocol) || ''),
      protocolManual: !!explicitProtocol,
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
  const protoAt = (i) => normProxyProtocol(Array.isArray(protocol) ? protocol[i] : protocol, 'auto');
  const pool = loadPool();
  if (!pool.length) return;
  let changed = false;
  lines.forEach((line, i) => {
    const res = results[i];
    if (!res) return;
    let parsed; try { parsed = parseProxyInput(line, protoAt(i)); } catch (e) { return; }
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
    if (res.ok && res.protocol && !entry.protocolManual) entry.protocol = res.protocol;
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
    if (it && it.protocolManual) { entry.protocol = normProxyProtocol(it.protocol, 'auto'); entry.protocolManual = true; }
    else if (!entry.protocolManual) entry.protocol = (r && r.ok && r.protocol) || parsed.proxyProtocol || 'auto';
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


// Switch protokol proxy tersimpan (HTTP / SOCKS5 / Otomatis): setting
// disimpan per proxy (protocolManual, tidak ditimpa cek otomatis) dan
// langsung diterapkan ke semua profil yang memakai proxy itu, jadi
// setting per proxy dan per profil selalu sama. Body: {id|ids|all, protocol}.
app.post('/api/proxy/pool/protocol', (req, res) => {
  const protocol = normProxyProtocol(req.body && req.body.protocol, '');
  if (!protocol) return res.status(400).json({ error: 'Protokol harus http, socks5, atau auto' });
  const pool = loadPool();
  const ids = new Set(Array.isArray(req.body && req.body.ids) ? req.body.ids.map(String)
    : (req.body && req.body.id ? [String(req.body.id)] : []));
  const targets = (req.body && req.body.all) ? pool : pool.filter((x) => ids.has(String(x.id)));
  if (!targets.length) return res.status(404).json({ error: 'Proxy tersimpan tidak ditemukan' });
  const now = new Date().toISOString();
  for (const e of targets) { e.protocol = protocol; e.protocolManual = true; e.updatedAt = now; }
  savePool(pool);
  // Terapkan ke profil pemakai: cocok persis host:port+username, atau
  // host:port sama bila salah satu username kosong dan entri itu satu-satunya.
  const hpCount = new Map();
  for (const x of pool) { const hp = `${String(x.host).toLowerCase()}:${x.port}`; hpCount.set(hp, (hpCount.get(hp) || 0) + 1); }
  const list = load();
  let profilesUpdated = 0;
  for (const p of list) {
    if (!p || !String(p.proxyServer || '').trim()) continue;
    let n; try { n = normalizeProxyFields(p); } catch (e) { continue; }
    if (!n.host || !n.port) continue;
    const hp = `${String(n.host).toLowerCase()}:${n.port}`;
    const hit = targets.some((e) => {
      const eu = decryptValue(e.username || '');
      if (poolKey(e.host, e.port, eu) === poolKey(n.host, n.port, n.proxyUsername || '')) return true;
      return `${String(e.host).toLowerCase()}:${e.port}` === hp && hpCount.get(hp) === 1 && (!eu || !n.proxyUsername);
    });
    if (!hit) continue;
    p.proxyProtocol = protocol;
    if (protocol !== 'auto') p.proxyServer = `${protocol}://${n.host}:${n.port}`;
    profilesUpdated++;
  }
  if (profilesUpdated) save(list);
  res.json({ ok: true, protocol, proxiesUpdated: targets.length, profilesUpdated });
});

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
function applyTimerSettings(p, opts = {}) {
  // Pengaturan timer disimpan ulang (Timer Global maupun Edit Profil,
  // termasuk mematikan timer): riwayat looping mulai 0 lagi. Pemulihan
  // startup (opts.keepLoopDone) BUKAN simpan ulang: riwayat looping
  // persisten dipertahankan melewati restart.
  if (!opts.keepLoopDone) resetTimerLoopDone(p.id);
  const t = timers.get(p.id);
  if (!p.timerOn) { timers.delete(p.id); return; }
  const loop = opts.loop || (t && t.loop) || 1;
  if (running.has(p.id)) { startTimer(p, loop); return; }
  const rd = randomDelayMinutes(p);
  timers.set(p.id, { phase: 'off', until: Date.now() + minutes(p.offMinutes, 180) + rd * 60000, randomDelayMin: rd, loop, maxLoops: normLoops(p.loopCount) });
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
    timer: timers.get(p.id) ? { ...timers.get(p.id), loopDone: timerLoopDoneOf(p.id) } : null,
    requireProxy: requireProxyOf(p),
    connectionMode: connectionModeOf(p),
    directRisk: directRiskProfile(p),
    ipMismatch: (p.lastCheck && p.lastCheck.mismatch) || null,
    proxyBlocked: proxyGuardBlocked(p),
    proxyHealth: proxyHealthState.get(p.id) || null,
    proxyBlock: proxyBlockState.get(p.id) ? { at: new Date(proxyBlockState.get(p.id).at).toISOString(), reason: proxyBlockState.get(p.id).reason } : null,
    warmup: antibot.warmupStatus(p),
    osMismatch: antibot.osMismatch(p.os, HOST_OS),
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
    spotifyFollow: spotifyFollowStatus.get(p.id) || null,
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
  };
};

app.get('/api/profiles', (req, res) => res.json(load().map(withStatus)));
// Status live ringan untuk sinkron dashboard tanpa refresh manual:
// hanya field yang berubah sendiri (play/login/berjalan), tanpa
// cookieCount/fingerprint dll. Dashboard poll ini tiap 2 detik dan
// memperbarui badge baris in-place (scroll/dialog/ceklis tidak keganggu).
// Penanda versi data dashboard (v100): hash isi profiles+settings.
// Berubah bila ada perubahan apa pun (nama, status tersimpan,
// setting), jadi dashboard bisa render ulang sendiri tanpa
// refresh manual seperti Chrome.
app.get('/api/live-version', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const h = crypto.createHash('sha1');
  for (const f of [DB_FILE, SETTINGS_FILE]) {
    try { h.update(fs.readFileSync(f)); } catch (e) {}
    h.update('|');
  }
  res.json({ version: h.digest('hex') });
});
app.get('/api/live-status', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(load().map((p) => {
    return {
      id: p.id,
      running: running.has(p.id),
      launching: launchingProfiles.has(p.id),
      name: p.name, country: p.country || '',
      manualLogin: manualRunning.has(p.id),
      timer: timers.get(p.id) ? { ...timers.get(p.id), loopDone: timerLoopDoneOf(p.id) } : null,
      startedAt: (running.get(p.id)?.startedAt || manualRunning.get(p.id)?.startedAt || null),
      pendingAction: pendingActions.get(p.id) ? { action: pendingActions.get(p.id).action, until: pendingActions.get(p.id).until, delayMin: pendingActions.get(p.id).delayMin } : null,
      playStates: running.has(p.id) ? (playRuntime.get(p.id) || { spotify: null, youtube: null, ytmusic: null }) : { spotify: null, youtube: null, ytmusic: null },
      spotifyLogin: loginStatusOut(p, 'spotifyLogin'),
      ytLogin: loginStatusOut(p, 'ytLogin'),
      ytmLogin: loginStatusOut(p, 'ytmLogin'),
    spotifyFollow: spotifyFollowStatus.get(p.id) || null,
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
    const { lastCheck, lastGeo, lastUrls: _lu, running: _r, cookieCount: _c, spotifyLogin: _sl, ytLogin: _yt, ytmLogin: _ytm, ...rest } = src;
    const srcBusy = running.has(id) || manualRunning.has(id) || manualLaunching.has(id) || launchingProfiles.has(id);
    if (srcBusy) cloneWarnings.push(`${src.name} (sedang berjalan/dibuka: data browser tidak disalin, hanya cookie tersimpan)`); // clone tidak mewarisi status login
    made.push({ ...rest, seed: 1000001 + Math.floor(Math.random() * 2000000000), requireProxy: src.requireProxy !== false, id: nid, name: `${src.name} (clone)`, createdAt: new Date().toISOString() });
    const from = path.join(PROFILES_DIR, id);
    if (!srcBusy && fs.existsSync(from)) {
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

// RAM Guard massal per profil (v95): ramGuard ''=ikut global|'on'|'off',
// ramLimitMB 0/kosong=ikut global (selain itu 256-16384), ramMode
// ''=ikut global|'light'|'full'|'staged'. Hanya field yang dikirim yang
// diubah; nilai tidak valid ditolak 400 (tidak dinormalisasi diam-diam).
app.post('/api/profiles/ram-guard', (req, res) => {
  const body = req.body || {};
  const ids = new Set(idsOf(req));
  if (!ids.size) return res.status(400).json({ error: 'Pilih minimal satu profil' });
  const patch = {};
  if ('ramGuard' in body) {
    if (!['', 'on', 'off'].includes(body.ramGuard)) return res.status(400).json({ error: "ramGuard harus '' (ikut global), 'on', atau 'off'" });
    patch.ramGuard = normRamGuardField(body.ramGuard);
  }
  if ('ramLimitMB' in body) {
    const raw = body.ramLimitMB;
    if (raw === '' || raw == null || Number(raw) === 0) patch.ramLimitMB = 0;
    else if (Number.isFinite(Number(raw)) && Number(raw) >= RAM_LIMIT_MIN_MB && Number(raw) <= RAM_LIMIT_MAX_MB) {
      patch.ramLimitMB = normRamLimitMB(raw, 0);
    } else return res.status(400).json({ error: `Batas RAM harus 0 (ikut global) atau angka ${RAM_LIMIT_MIN_MB}-${RAM_LIMIT_MAX_MB} MB` });
  }
  if ('ramMode' in body) {
    if (!['', ...RAM_MODES].includes(body.ramMode)) return res.status(400).json({ error: "ramMode harus '' (ikut global), 'light', 'full', atau 'staged'" });
    patch.ramMode = normRamMode(body.ramMode, '');
  }
  if (!Object.keys(patch).length) return res.status(400).json({ error: 'Tidak ada setting RAM Guard yang dikirim' });
  const list = load();
  let updated = 0;
  for (const p of list) {
    if (!ids.has(p.id)) continue;
    Object.assign(p, patch);
    updated++;
  }
  if (updated) save(list);
  res.json({ updated });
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
      // Pasang proxy = mode Proxy eksplisit. Ceklis Wajib proxy
      // dihormati (v95): requireProxy:false dari UI tidak dipaksa ON.
      list[i].connectionMode = 'proxy'; list[i].hadProxy = true;
      list[i].requireProxy = req.body.requireProxy === false ? false : true;
    } else if (req.body.direct && req.body.confirmDirect === true && req.body.requireProxy === false) {
      // Direct massal hanya sah dengan konfirmasi eksplisit user.
      list[i].connectionMode = 'direct'; list[i].requireProxy = false;
    } else {
      // Proxy dikosongkan tanpa konfirmasi Direct: mode belum dipilih,
      // Start/Cek IP menunggu pilihan user (bukan direct diam-diam).
      list[i].connectionMode = '';
      list[i].requireProxy = req.body.requireProxy === false ? false : true;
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
      }, !!(p && p.protocolManual));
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
  p.musicPlatform = ytMusic.normMusicPlatform(p.musicPlatform);
  p.ytMusicList = ytMusic.normYtList(p.ytMusicList);
  // v130 (perintah Noah): profil baru bersih, tidak ada setting
  // ekstensi menyantol. Default dua-duanya OFF eksplisit; ekstensi
  // hanya dipasang bila Noah menyalakan ON. Profil lama yang
  // toggle-nya kosong tetap ikut platform (tidak diubah diam-diam).
  p.extSpotify = false;
  p.extYtMusic = false;
  // v131: profil baru blank. Platform default Spotify di data tidak
  // boleh jadi perintah URL; URL hanya dari URL awal yang Noah isi,
  // penetapan platform eksplisit, atau ekstensi yang dinyalakan ON.
  p.musicAutoUrl = false;
  stripMacroFields(p);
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
  const poolSync = syncPoolFromProfile(p, req.body && req.body.proxyCheck, true);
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
  if ('musicPlatform' in patch) {
    patch.musicPlatform = ytMusic.normMusicPlatform(patch.musicPlatform);
    patch.musicAutoUrl = true;
    patch.extSpotify = patch.musicPlatform === 'spotify';
    patch.extYtMusic = patch.musicPlatform === 'ytmusic';
  }
  if ('musicAutoUrl' in patch) patch.musicAutoUrl = !!patch.musicAutoUrl;
  if ('ytMusicList' in patch) patch.ytMusicList = ytMusic.normYtList(patch.ytMusicList);
  if ('extSpotify' in patch) patch.extSpotify = !!patch.extSpotify;
  if ('extYtMusic' in patch) patch.extYtMusic = !!patch.extYtMusic;
  stripMacroFields(patch);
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
  // Timer hanya diterapkan ulang bila nilainya benar-benar berubah
  // (v95): Edit Profil yang mengirim field timer sama persis (mis. cuma
  // ganti nama) tidak mereset fase/riwayat looping timer berjalan.
  const timerKeys = ['timerOn', 'onMinutes', 'offMinutes', 'loopCount', 'randomMin', 'randomMax'];
  const timerVal = (src, k) => (k === 'timerOn' ? !!src[k] : Number(src[k]) || 0);
  const timerChanged = timerKeys.some((k) => k in patch && timerVal(patch, k) !== timerVal(list[i], k));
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
  if (timerChanged) {
    applyTimerRandomFields(list[i], list[i]); applyTimerSettings(list[i]);
  }
  // Proxy hasil edit sinkron ke daftar tersimpan: entri yang sama
  // diperbarui (dedupe host:port+username), bukan duplikat. Direct/
  // kosong tidak menghapus entri pool.
  const poolSync = ('proxyServer' in patch || (req.body && req.body.proxyPoolId))
    ? syncPoolFromProfile(list[i], req.body && req.body.proxyCheck, true)
    : null;
  res.json({ ...withStatus(list[i]), poolSync });
});

app.delete('/api/profiles/:id', async (req, res) => {
  const { id } = req.params;
  if (!load().some((p) => p.id === id)) return res.status(404).end();
  if (launchingProfiles.has(id) || manualRunning.has(id) || manualLaunching.has(id)) {
    return res.status(409).json({ error: 'Profil sedang dibuka/Login Manual, tutup dulu sebelum menghapus.' });
  }
  timers.delete(id); pendingActions.delete(id); ramState.delete(id); resetTimerLoopDone(id);
  badgeState.delete(id);
  if (running.has(id)) await running.get(id).close().catch(() => {});
  save(load().filter((p) => p.id !== id));
  fs.rmSync(path.join(PROFILES_DIR, id), { recursive: true, force: true });
  fs.rmSync(cookieFile(id), { force: true });
  res.status(204).end();
});

function findChromeExecutable() { return findBrowserExecutable('chrome'); }
function findEdgeExecutable() { return findBrowserExecutable('edge'); }

// Tentukan executable/channel untuk Start. Chrome & Edge memakai channel Playwright
// (browser ASLI terinstall; kunci cookie & Widevine konsisten dengan Login Manual).
// v112: ekstensi TIDAK lagi memaksa profil Chrome pindah ke Chromium bawaan
// Playwright ("Chrome for Testing" — label "test" di browser profil dan profil
// tidak jalan normal, laporan Noah 31 Des). Ekstensi dimuat ke Chrome asli
// lewat CDP Extensions.loadUnpacked di launchInner. Brave/Opera/Opera GX/Vivaldi
// memakai executablePath hasil deteksi. Bila browser pilihan profil tidak terinstall:
// fallback default global -> Chrome terdeteksi -> Chromium bawaan Playwright
// (hanya bila tidak ada browser asli sama sekali).
function resolveLaunchExecutable(profile) {
  const lockId = lockedBrowser(profile);
  if (lockId) {
    // Terkunci: hanya browser ini, tanpa fallback ke browser lain.
    const exe = findBrowserExecutable(lockId);
    if (!exe) throw lockedMissingError(lockId);
    if (lockId === 'edge') return { channel: 'msedge', browserId: 'edge', exe };
    if (lockId === 'chrome') return { channel: 'chrome', browserId: 'chrome', exe };
    return { executablePath: exe, browserId: lockId, exe };
  }
  const wanted = effectiveBrowser(profile);
  const chain = [...new Set([wanted, loadSettings().defaultBrowser, 'chrome'])];
  for (const id of chain) {
    const exe = findBrowserExecutable(id);
    if (id === 'edge') { if (exe) return { channel: 'msedge', browserId: 'edge', exe }; continue; }
    if (id === 'chrome') {
      if (exe) return { channel: 'chrome', browserId: 'chrome', exe };
      continue;
    }
    if (exe) return { executablePath: exe, browserId: id, exe };
    console.warn(`Browser ${browserLabel(id)} tidak terinstall, mencoba fallback berikutnya.`);
  }
  console.warn('Tidak ada browser asli terinstall; memakai Chromium bawaan Playwright (Chrome for Testing).');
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
  if (manualRunning.has(p.id) || manualLaunching.has(p.id)) return res.status(409).json({ error: 'Jendela Login Manual untuk profil ini sudah terbuka.' });
  if (launchingProfiles.has(p.id)) return res.status(409).json({ error: 'Profil sedang dibuka (Start berjalan), tunggu sampai selesai.' });
  // Reservasi selama persiapan async (cek proxy dll.) agar klik ganda
  // tidak spawn dua jendela; lepas otomatis saat respons selesai.
  manualLaunching.add(p.id);
  res.once('finish', () => manualLaunching.delete(p.id));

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
        const geo = await detectGeo(rp2.proxy, !!p.proxyServer, false, undefined, expectedProxyCountry(p));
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
      ...NO_RESTORE_BUBBLE_ARGS,
      `--user-agent=${manualUA}`,
      // Chrome asli >=137 mengabaikan --load-extension (ekstensi di
      // bawah); matikan fitur penonaktifnya agar ekstensi suntik
      // tetap termuat di Login Manual (v112).
      loginBrowser === 'chrome'
        ? `--disable-features=WebGPU,DisableLoadExtensionCommandLineSwitch${loadSettings().lightMode.enabled ? ',' + LIGHT_DISABLE_FEATURES.join(',') : ''}`
        : `--disable-features=WebGPU${loadSettings().lightMode.enabled ? ',' + LIGHT_DISABLE_FEATURES.join(',') : ''}`,
      ...(loadSettings().lightMode.enabled ? LIGHT_PROFILE_ARGS : []),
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

    cleanCrashRestorePrefs(profileDir);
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
  if (manualRunning.has(p.id) || manualLaunching.has(p.id)) { const e = new Error('Tutup jendela Login Manual dulu sebelum klik Start.'); e.status = 409; throw e; }
  if (launchingProfiles.has(p.id)) { const e = new Error('Profil sedang dibuka, tunggu sampai selesai.'); e.status = 409; throw e; }
  if (running.has(p.id)) { const e = new Error('Profile sudah berjalan'); e.status = 409; throw e; }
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
// Play Aktivitas: profil tersimpan dituntaskan satu-satu — yang
// running di-close lalu diaktifkan kembali pada gilirannya, sesudah
// terbuka langsung minimize, baru profil berikutnya. Setting
// TERBARU tiap profil dipakai. Profil gagal dicatat lalu rantai
// lanjut. Jadwal Start massal pending dan fase jeda timer profil
// tersimpan dibatalkan di awal. Stop Semua menghentikan sisa
// rantai (activityPlayGen naik).
let activityPlayGen = 0;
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
    const gen = activityPlayGen;
    // Klik Play berulang diantrekan sesudah rantai berjalan, bukan
    // dibuang: profil yang belum tuntas tetap dituntaskan.
    activityPlayChain = activityPlayChain.then(async () => {
      for (let i = 0; i < todo.length; i++) {
        if (gen !== activityPlayGen) break; // Stop Semua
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
          if (!running.has(id)) await doStartProfile(prof);
          if (gen !== activityPlayGen) break;
          if (running.has(id)) await minimizeProfileWindow(id);
        } catch (e) {
          console.error('Play Aktivitas', id, e.message);
          // Gagal buka (mis. proxy mati tanpa pengganti): timer ON
          // tetap hidup di fase jeda agar dicoba lagi sesuai siklus,
          // bukan mati diam-diam. Tidak ada fallback Direct.
          const prof = load().find((x) => x.id === id);
          if (prof && prof.timerOn && !running.has(id) && !timers.has(id)) applyTimerSettings(prof);
          if (prof) console.error('Play Aktivitas', id, 'gagal dibuka, lanjut profil berikutnya');
        }
      }
    }).catch((e) => console.error('Play Aktivitas', e));
  }
  res.json({ scheduled: todo.length, alreadyRunning, blocked, total: ids.length });
});

// Jalankan antrean jadwal Start massal pending (dipakai bulk-action dan
// pemulihan startup): berurutan sesuai jatuh tempo, token dicek ulang
// agar jadwal yang dibatalkan/diganti tidak ikut jalan.
function schedulePendingStarts(items) {
  const sorted = [...items].sort((a, b) => a.until - b.until);
  (async () => {
    for (const item of sorted) {
      const wait = item.until - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      const cur = pendingActions.get(item.id);
      if (!cur || cur.token !== item.token) continue; // dibatalkan manual / diganti aksi lain
      pendingActions.delete(item.id);
      try {
        const prof = load().find((x) => x.id === item.id);
        if (prof && !running.has(item.id) && !manualRunning.has(item.id)) await doStartProfile(prof);
      } catch (e) { console.error('Aksi massal start', item.name || item.id, e.message); }
    }
  })().catch((e) => console.error('Aksi massal', e));
}
// Pulihkan jadwal Start massal persisten sesudah restart (v95). Yang
// jatuh temponya sudah lewat selama server mati TIDAK dibuka serentak:
// digeser berurutan mulai 30 detik lagi, berjeda 30 detik antar profil.
// Profil yang sudah terhapus/berjalan dilewati dan dibersihkan dari file.
function restorePendingActions() {
  let saved = [];
  try { saved = JSON.parse(fs.readFileSync(PENDING_ACTIONS_FILE, 'utf8')); }
  catch (e) {
    if (fs.existsSync(PENDING_ACTIONS_FILE)) quarantineCorrupt(PENDING_ACTIONS_FILE, e);
    return;
  }
  if (!Array.isArray(saved) || !saved.length) return;
  const list = load();
  const now = Date.now();
  const items = [];
  let overdue = 0;
  for (const e of saved.sort((a, b) => (Number(a && a.until) || 0) - (Number(b && b.until) || 0))) {
    if (!e || e.action !== 'start' || !e.token) continue;
    const prof = list.find((x) => x.id === e.id);
    if (!prof || running.has(e.id) || manualRunning.has(e.id)) continue;
    let until = Number(e.until) || 0;
    if (until <= now) { overdue++; until = now + overdue * 30000; }
    const entry = { action: 'start', delayMin: Number(e.delayMin) || 0, until, token: String(e.token) };
    pendingActions.set(e.id, entry);
    items.push({ id: e.id, name: prof.name, ...entry });
  }
  if (items.length) {
    console.log(`[startup] ${items.length} jadwal Start massal dipulihkan (${overdue} sudah lewat, digeser berurutan).`);
    schedulePendingStarts(items);
  } else savePendingActions(); // bersihkan entri basi dari file
}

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
      .filter((prof) => prof && !running.has(prof.id) && !manualRunning.has(prof.id) && !manualLaunching.has(prof.id) && !launchingProfiles.has(prof.id) && prof.proxyServer);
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
    if (action === 'start' && (running.has(id) || manualRunning.has(id) || manualLaunching.has(id) || launchingProfiles.has(id))) {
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
  schedulePendingStarts(scheduled);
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

// File cookie store Chromium di folder profil (user-data-dir): lokasi
// modern Default/Network/Cookies, lokasi lama Default/Cookies, dan
// varian tanpa subfolder Default. Hanya file-file ini yang disentuh
// hapus-cookies saat profil tertutup; history/login lain tidak.
const BROWSER_COOKIE_FILES = [
  ['Default', 'Network', 'Cookies'], ['Default', 'Network', 'Cookies-journal'],
  ['Default', 'Cookies'], ['Default', 'Cookies-journal'],
  ['Network', 'Cookies'], ['Network', 'Cookies-journal'],
  ['Cookies'], ['Cookies-journal'],
];
function browserCookieStoreInfo(id) {
  const dir = path.resolve(PROFILES_DIR, id);
  const found = [];
  for (const parts of BROWSER_COOKIE_FILES) {
    const file = path.join(dir, ...parts);
    try {
      const st = fs.lstatSync(file);
      if (st.isFile() && !st.isSymbolicLink()) found.push({ file, rel: parts.join('/'), size: st.size, mtimeMs: st.mtimeMs });
    } catch (e) {}
  }
  return found;
}

app.get('/api/profiles/:id/cookies', async (req, res) => {
  const { id } = req.params;
  if (!profileExists(id)) return res.status(404).json({ error: 'Not found' });
  const ctx = running.get(id);
  const cookies = ctx ? await ctx.cookies() : readCookies(id);
  res.setHeader('Content-Disposition', `attachment; filename="cookies-${id.slice(0, 8)}.json"`);
  if (ctx) return res.json(cookies); // live dari browser: segar, tanpa warning
  // Profil tertutup: export berasal dari cadangan JSON, bisa kosong/basi
  // dibanding cookie store browser (mis. habis Login Manual). Jangan
  // diam-diam: beri field warning (+ header) bila terdeteksi.
  const store = browserCookieStoreInfo(id).filter((f) => !f.rel.endsWith('-journal') && f.size > 0);
  let jsonMtime = 0;
  try { jsonMtime = fs.statSync(cookieFile(id)).mtimeMs; } catch (e) {}
  const storeNewer = store.some((f) => f.mtimeMs > jsonMtime + 1000);
  let warning = null;
  if (manualRunning.has(id) || manualLaunching.has(id) || launchingProfiles.has(id)) {
    warning = 'Profil sedang dibuka/Login Manual: export ini dari cadangan JSON lama, cookie sesi terbaru di browser belum ikut. Tutup profil dulu lalu export lagi.';
  } else if (!cookies.length && store.length) {
    warning = 'Cadangan JSON kosong, tapi folder profil masih punya cookie store browser yang tidak bisa diexport saat tertutup. Start profil dulu lalu export lagi agar cookie-nya ikut.';
  } else if (storeNewer) {
    warning = 'Cookie store browser lebih baru dari cadangan JSON ini; export bisa basi (mis. habis Login Manual). Start lalu Stop profil dulu, baru export lagi.';
  }
  if (!warning) return res.json(cookies);
  res.setHeader('X-PM-Cookies-Warning', encodeURIComponent(warning));
  return res.json({ cookies, warning, source: 'saved-json' });
});

// Cookie diganti/dihapus = akun bisa berganti: status login direset.
function resetAccountState(id) {
  const list = load(); const i = list.findIndex((x) => x.id === id);
  if (i >= 0) {
    delete list[i].spotifyLogin; delete list[i].ytLogin; delete list[i].ytmLogin;
    save(list);
  }
  badgeState.delete(id);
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
  if (manualRunning.has(id) || manualLaunching.has(id) || launchingProfiles.has(id)) {
    return res.status(409).json({ error: 'Profil sedang dibuka/Login Manual: cookie store browser tidak bisa dihapus aman sekarang. Tutup jendelanya dulu, lalu hapus cookies lagi.' });
  }
  const ctx = running.get(id);
  const warnings = [];
  let removedBrowserCookieFiles = 0;
  if (ctx) {
    try { await ctx.clearCookies(); } catch (e) { warnings.push(`clearCookies browser gagal: ${String(e.message || e).split('\n')[0]}`); }
    ctx.preserveCookies = [];
  } else {
    // Profil tertutup (v95): hapus juga cookie store Chromium di folder
    // profil, bukan cuma cadangan JSON — dulu cookie persisten di folder
    // profil hidup lagi saat Start berikutnya. Aman: hanya file cookie
    // dikenal, di dalam folder profil ini, bukan symlink.
    const dir = path.resolve(PROFILES_DIR, id);
    let dirOk = true;
    try { if (fs.lstatSync(dir).isSymbolicLink()) dirOk = false; } catch (e) { dirOk = false; }
    if (!dirOk && fs.existsSync(dir)) warnings.push('Folder profil berupa symlink: cookie store browser tidak disentuh.');
    if (dirOk) {
      for (const f of browserCookieStoreInfo(id)) {
        if (!path.resolve(f.file).startsWith(dir + path.sep)) { warnings.push(`${f.rel}: di luar folder profil, dilewati.`); continue; }
        try { fs.rmSync(f.file, { force: false }); removedBrowserCookieFiles++; }
        catch (e) { warnings.push(`${f.rel} gagal dihapus (${e.code || e.message}): mungkin browser profil ini masih terbuka di luar aplikasi.`); }
      }
    }
  }
  fs.rmSync(cookieFile(id), { force: true });
  fs.rmSync(cookieFile(id) + '.pre-manual', { force: true });
  resetAccountState(id);
  res.json({ ok: warnings.length === 0, removedBrowserCookieFiles, warnings });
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
  const mismatch = geoWarningOf(p, result);
  if (mismatch) {
    result.mismatch = mismatch;
    result.warning = mismatch.warning;
  }
  const list = load();
  const i = list.findIndex((x) => x.id === p.id);
  if (i >= 0) {
    // Simpan urutan user/pass & protokol yang terbukti berhasil.
    const oldUser = list[i].proxyUsername || '';
    if (result.ok && result.swapped) { const t = list[i].proxyUsername; list[i].proxyUsername = list[i].proxyPassword; list[i].proxyPassword = t; }
    if (result.ok && result.protocol) list[i].proxyProtocol = result.protocol;
    if (result.ok && result.country && list[i].proxyServer && !(result.mismatch && result.mismatch.hard)) applyProxyGeo(list[i], result);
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
    if (list[i].proxyServer && !(result.mismatch && result.mismatch.hard)) syncPoolFromProfile(list[i], result);
  }
  res.json(result);
});


// v133: override satu klik Noah bila semua sumber geo sepakat negara
// lain dari label proxy. Tersimpan per profil+negara; negara baru
// yang berbeda tetap ditahan sampai di-override lagi.
app.post('/api/profiles/:id/geo-override', (req, res) => {
  const list = load();
  const i = list.findIndex((x) => x.id === req.params.id);
  if (i < 0) return res.status(404).json({ error: 'Not found' });
  const country = normCountry(req.body && req.body.country);
  if (!country) return res.status(400).json({ error: 'Negara override kosong' });
  list[i].geoOverrideCountry = country;
  if (list[i].lastCheck && list[i].lastCheck.mismatch) {
    list[i].lastCheck.mismatch.hard = false;
    list[i].lastCheck.mismatch.overridden = true;
  }
  save(list);
  res.json({ ok: true, geoOverrideCountry: country });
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
  stripMacroFields(existing);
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
  let proxyPool = loadPool().map((x) => ({ ...x, username: decryptValue(x.username || ''), password: decryptValue(x.password || '') }));
  if (rawCountry) {
    // Hanya proxy yang benar-benar dipakai profil negara ini.
    const used = new Set(profiles.filter((p) => p.proxyServer)
      .map((p) => `${String(p.proxyServer).replace(/^[a-z0-9+.-]+:\/\//i, '').toLowerCase()}|${p.proxyUsername || ''}`));
    proxyPool = proxyPool.filter((x) => used.has(`${String(x.host).toLowerCase()}:${x.port}|${x.username || ''}`));
  }
  const out = { app: 'profile-manager', version: 1, exportedAt: new Date().toISOString(), profiles, cookies, proxyPool };
  if (rawCountry) { out.scope = 'country'; out.country = wantNone ? '' : wantCountry; }
  else out.settings = loadSettings();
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
  // sudah ter-setting (proxy, fingerprint/seed, timer, negara,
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
    stripMacroFields(prof);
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
    if (b.settings.ramGuard) patch.ramGuard = normRamGuardSettings(b.settings.ramGuard);
    if (normActivity(b.settings.activity)) patch.activity = normActivity(b.settings.activity);
    if (normTimerGlobal(b.settings.timerGlobal)) patch.timerGlobal = normTimerGlobal(b.settings.timerGlobal);
    if (b.settings.playRetry && typeof b.settings.playRetry.enabled === 'boolean') patch.playRetry = normPlayRetry(b.settings.playRetry);
    if (b.settings.spotifyFollow) patch.spotifyFollow = normSpotifyFollow(b.settings.spotifyFollow);
    if (Object.keys(patch).length) saveSettings(patch);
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
const RAM_CHECK_MS = 2500; // mode ringan ON: sampel efektif 5 detik (ramTick melewati selang-seling)
const RAM_DISCOVERY_MS = 15000; // mode ringan ON: discovery efektif 30 detik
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
    || Date.now() - ramTreeCache.at > (loadSettings().lightMode.enabled ? RAM_DISCOVERY_MS * 2 : RAM_DISCOVERY_MS)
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
  // query, setelah 2x berturut-turut (~10 detik) berhenti dihitung agar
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
    await launch(fresh); // browser terkunci/fingerprint/proxy sama; tab dipulihkan launch()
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
    // Refresh tab menghentikan musik: ekstensi Kunci
    // Shuffle+Loop+Play yang mengklik Play lagi sesudahnya.
  } catch (e) {
    st.lastError = `Refresh tab RAM gagal: ${String(e.message || e).split('\n')[0]}`;
    console.error(`[ram-guard] profil "${p0.name}": ${st.lastError}`);
  } finally {
    st.acting = false;
  }
}

let lastRamMeasureAt = 0;
async function ramTick() {
  if (ramMeasureBusy) return;
  // Mode ringan: ukur RAM tiap 5 detik, bukan 2,5 (PowerShell spawn
  // separuhnya). OFF: kembali 2,5 detik seperti awal.
  if (loadSettings().lightMode.enabled && Date.now() - lastRamMeasureAt < 4500) return;
  lastRamMeasureAt = Date.now();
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
      // Sampel kini tiap 5 detik, tapi aksi guard tetap tidak sensitif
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
// Start lagi (timer lanjut). Tanpa pengganti: tetap berhenti,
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
  try { saveSettings({}); } catch (e) {} // bersihkan setting makro lama dari settings.json
  setInterval(() => killSwitchTick().catch(() => {}), KILL_INTERVAL);
  setInterval(() => proxyRetryTick().catch(() => {}), 60000);
  setInterval(() => ramTick().catch((e) => console.error('[ram-guard]', e.message)), RAM_CHECK_MS);
  const server = app.listen(PORT, '127.0.0.1');
  server.once('listening', () => {
    console.log(`Profile Manager: http://127.0.0.1:${PORT} (headless=${HEADLESS})`);
    // Pulihkan jadwal Start massal persisten, lalu jadwal timer profil
    // timerOn yang tidak berjalan (v95): masuk fase jeda sesuai
    // applyTimerSettings (nyala lagi sesudah offMinutes+random), BUKAN
    // Start semua sekaligus saat server naik. Profil yang punya jadwal
    // Start massal pending dilewati (jadwal itu yang membukanya, timer
    // fase nyala mulai dari Start tersebut). Riwayat looping persisten
    // dipertahankan; looping yang sudah mencapai batas tidak dijadwalkan.
    try { restorePendingActions(); } catch (e) { console.error('[startup] pulihkan jadwal Start massal gagal:', e.message); }
    try {
      let restoredTimers = 0;
      for (const p of load()) {
        if (!p.timerOn || running.has(p.id) || manualRunning.has(p.id) || timers.has(p.id) || pendingActions.has(p.id)) continue;
        const maxLoops = normLoops(p.loopCount);
        const done = timerLoopDoneOf(p.id);
        if (maxLoops > 0 && done >= maxLoops) continue;
        applyTimerSettings(p, { keepLoopDone: true, loop: done + 1 });
        restoredTimers++;
      }
      if (restoredTimers) console.log(`[startup] ${restoredTimers} jadwal timer dipulihkan ke fase jeda.`);
    } catch (e) { console.error('[startup] pulihkan jadwal timer gagal:', e.message); }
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
module.exports = { launch, checkProxy, geoWarningOf, connectionModeOf, proxyGuardBlocked, ipCountryMismatch, scrubDirectChecks, normalizeConnectionMode, observeSpotifyPlayState, saveCookiesNow, running, normZoom, snapZoom, ZOOM_STEPS, applyZoomToPage, applyZoomToContext, spotifyPageState, spotifyFollowStatus, normSpotifyFollow, runSpotifyFollow, playRetryTick, clickSpotifyPlayOnce, notePlayState, playRuntime, loadSettings, saveSettings, upsertPoolEntry, dedupePool, replacementCandidates, isFirmProxyError };

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);