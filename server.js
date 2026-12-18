const express = require('express');
const { chromium, request } = require('playwright');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const ProxyChain = require('proxy-chain');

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
const SECRET_FIELDS = ['proxyPassword', 'proxyServer'];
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
    return mapSecrets(JSON.parse(fs.readFileSync(DB_FILE, 'utf8')), decryptValue);
  } catch (e) {
    // profiles.json rusak: pulihkan dari backup rotasi terbaru yang masih valid.
    console.error('profiles.json rusak, mencoba backup terakhir:', e.message);
    try {
      const files = fs.readdirSync(BACKUP_DIR).filter((f) => /^profiles-.*\.json$/.test(f)).sort().reverse();
      for (const f of files) {
        try { return mapSecrets(JSON.parse(fs.readFileSync(path.join(BACKUP_DIR, f), 'utf8')), decryptValue); } catch (e2) {}
      }
    } catch (e2) {}
    return [];
  }
};
const save = (list) => {
  rotateDbBackup();
  writeFileAtomic(DB_FILE, JSON.stringify(mapSecrets(list, encryptValue), null, 2));
};

const running = new Map(); // id -> BrowserContext
const manualRunning = new Map(); // id -> { proc, cleanup }
const timers = new Map(); // id -> { phase: 'on'|'off', until, busy }

const FIELDS = [
  'name', 'notes', 'country', 'userAgent', 'platform', 'width', 'height', 'locale', 'timezone',
  'hardwareConcurrency', 'deviceMemory', 'webglVendor', 'webglRenderer', 'canvasNoise',
  'proxyServer', 'proxyUsername', 'proxyPassword', 'startUrl', 'seed', 'autoGeo', 'webrtcMode', 'saveCookies',
  'browser', 'browserLock', 'os', 'fonts', 'videoInputs', 'audioInputs', 'audioOutputs', 'killSwitch', 'followScreen', 'winWidth', 'winHeight', 'zoom', 'timerOn', 'onMinutes', 'offMinutes', 'loopCount', 'deviceScaleFactor', 'deviceModel',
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
function loadSettings() {
  try {
    const j = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    return { defaultBrowser: normBrowser(j.defaultBrowser) || 'chrome', autoRefresh: normAutoRefresh(j.autoRefresh) };
  } catch (e) { return { defaultBrowser: 'chrome', autoRefresh: normAutoRefresh(null) }; }
}
// Simpan sebagian saja (merge): mengubah defaultBrowser tidak menghapus
// autoRefresh dan sebaliknya.
function saveSettings(st) {
  const cur = loadSettings();
  const next = {
    defaultBrowser: normBrowser(st && st.defaultBrowser) || cur.defaultBrowser,
    autoRefresh: st && st.autoRefresh ? normAutoRefresh(st.autoRefresh) : cur.autoRefresh,
  };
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

// Script injected into every page/frame of the profile to apply the basic fingerprint.
function fingerprintScript(p) {
  const isMob = p.os === 'android' || p.os === 'ios';
  return `(() => {
    const def = (o, k, v) => { try { Object.defineProperty(o, k, { get: () => v, configurable: true }); } catch (e) {} };
    ${p.platform ? `def(Navigator.prototype, 'platform', ${JSON.stringify(p.platform)});` : ''}
    ${p.hardwareConcurrency ? `def(Navigator.prototype, 'hardwareConcurrency', ${Number(p.hardwareConcurrency)});` : ''}
    ${p.deviceMemory ? `def(Navigator.prototype, 'deviceMemory', ${Number(p.deviceMemory)});` : ''}
    ${isMob ? `def(Navigator.prototype, 'maxTouchPoints', 5);` : ''}
    def(Navigator.prototype, 'webdriver', false);
    ${p.videoInputs != null || p.audioInputs != null || p.audioOutputs != null ? `
    try {
      const mk = (kind, n) => Array.from({ length: n }, (_, i) => {
        const id = Array.from({ length: 64 }, (_, k) => '0123456789abcdef'[(${Number(p.seed) || 1} * 7919 + i * 104729 + k * 31 + k * k * kind.length) % 16]).join('');
        return { deviceId: i === 0 ? 'default' : id, kind, label: '', groupId: id.slice(0, 32), toJSON() { return { deviceId: this.deviceId, kind, label: '', groupId: this.groupId }; } };
      });
      const devs = [...mk('audioinput', ${Number(p.audioInputs) || 0}), ...mk('videoinput', ${Number(p.videoInputs) || 0}), ...mk('audiooutput', ${Number(p.audioOutputs) || 0})];
      if (navigator.mediaDevices) navigator.mediaDevices.enumerateDevices = () => Promise.resolve(devs.slice());
    } catch (e) {}` : ''}
    ${Array.isArray(p.fonts) && p.fonts.length ? `
    try {
      const have = new Set(${JSON.stringify(p.fonts)}.map((x) => x.toLowerCase()));
      const known = new Set(${JSON.stringify(ALL_KNOWN_FONTS)}.map((x) => x.toLowerCase()));
      const origCheck = document.fonts && document.fonts.check ? document.fonts.check.bind(document.fonts) : null;
      if (origCheck) document.fonts.check = function (font, text) {
        const fam = String(font).replace(/^.*?\\d+(?:px|pt|em|rem|%)\\s*(?:\\/\\s*[^\\s]+\\s*)?/i, '').split(',').map((x) => x.trim().replace(/^["']|["']$/g, '').toLowerCase());
        for (const f of fam) { if (known.has(f)) return have.has(f); }
        return origCheck(font, text);
      };
    } catch (e) {}` : ''}
    ${p.name ? `
    if (window === window.top) {
      const pre = ${JSON.stringify('[' + p.name + '] ')};
      const fix = () => { const t = document.title || ''; if (!t.startsWith(pre)) document.title = pre + t; };
      const go = () => { fix(); new MutationObserver(fix).observe(document.head || document.documentElement, { subtree: true, childList: true, characterData: true }); };
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go); else go();
    }` : ''}
    ${p.locale ? `def(Navigator.prototype, 'languages', [${JSON.stringify(p.locale)}, ${JSON.stringify(p.locale.split('-')[0])}]);` : ''}

    ${p.webglVendor || p.webglRenderer ? `
    const patchGL = (proto) => {
      const orig = proto.getParameter;
      proto.getParameter = function (param) {
        if (param === 37445) return ${JSON.stringify(p.webglVendor || '')} || orig.call(this, param);
        if (param === 37446) return ${JSON.stringify(p.webglRenderer || '')} || orig.call(this, param);
        return orig.call(this, param);
      };
    };
    patchGL(WebGLRenderingContext.prototype);
    if (window.WebGL2RenderingContext) patchGL(WebGL2RenderingContext.prototype);` : ''}

    ${p.canvasNoise ? `
    const seed = ${Number(p.seed) || 1};
    const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.toDataURL = function (...a) {
      try {
        const ctx = this.getContext('2d');
        if (ctx && this.width && this.height) {
          const img = ctx.getImageData(0, 0, 1, 1);
          img.data[0] = (img.data[0] + seed) % 256;
          ctx.putImageData(img, 0, 0);
        }
      } catch (e) {}
      return origToDataURL.apply(this, a);
    };` : ''}
  })();`;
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

// ---------- Proxy (HTTP / HTTPS / SOCKS5) ----------
// Mengembalikan konfigurasi proxy yang siap dipakai Playwright.
// Chromium TIDAK mendukung SOCKS5 dengan username/password, jadi untuk kasus itu
// kita buat penerus HTTP lokal (proxy-chain) yang meneruskan ke SOCKS5 tersebut.
async function resolveProxy(p) {
  if (!p.proxyServer) return { proxy: undefined, cleanup: async () => {} };
  const u = new URL(p.proxyServer.includes('://') ? p.proxyServer : 'http://' + p.proxyServer);
  const scheme = u.protocol.replace(':', '').toLowerCase();
  if (!['http', 'https', 'socks5', 'socks5h', 'socks4', 'socks'].includes(scheme)) {
    throw new Error(`Tipe proxy "${scheme}" tidak didukung (pakai http, https, atau socks5)`);
  }
  if (!u.hostname || !u.port) throw new Error('Proxy harus berformat host:port');
  const user = p.proxyUsername || decodeURIComponent(u.username || '');
  const pass = p.proxyPassword || decodeURIComponent(u.password || '');
  const isSocks = scheme.startsWith('socks');
  const normScheme = scheme === 'socks' ? 'socks5' : scheme;

  if (isSocks && user) {
    const upstream = `${normScheme}://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${u.hostname}:${u.port}`;
    const local = await ProxyChain.anonymizeProxy(upstream);
    return { proxy: { server: local }, cleanup: () => ProxyChain.closeAnonymizedProxy(local, true).catch(() => {}) };
  }
  const proxy = { server: `${normScheme}://${u.hostname}:${u.port}` };
  if (user) { proxy.username = user; proxy.password = pass; }
  return { proxy, cleanup: async () => {} };
}

async function detectGeo(proxy, hasProxy, deep) {
  const api = await request.newContext({ proxy, timeout: 12000 });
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
async function checkProxy(p, deep) {
  const t0 = Date.now();
  const { proxy, cleanup } = await resolveProxy(p);
  try {
    const geo = await detectGeo(proxy, !!p.proxyServer, deep);
    return { ok: true, ms: Date.now() - t0, ...geo };
  } finally {
    await cleanup();
  }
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
  } catch (e) { return []; }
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
  const prepared = cookies.map(prepareCookieForAdd);
  if (!prepared.length) return { added: 0, failed: 0, firstError: null };
  try {
    await ctx.addCookies(prepared);
    return { added: prepared.length, failed: 0, firstError: null };
  } catch (e) {
    let added = 0, failed = 0, firstError = null;
    for (const c of prepared) {
      try { await ctx.addCookies([c]); added++; }
      catch (err) { failed++; if (!firstError) firstError = `${c.name}: ${String(err.message || err).split('\n')[0]}`; }
    }
    return { added, failed, firstError };
  }
}

async function saveCookiesNow(id) {
  const ctx = running.get(id);
  if (!ctx || ctx.saveCookies === false) return;
  try { writeCookies(id, await ctx.cookies()); } catch (e) { /* konteks sedang menutup */ }
}

// ---------- WebRTC ----------
// 'proxy' (default): paksa semua trafik WebRTC lewat proxy -> IP asli & IP lokal tidak bocor.
// 'block'          : matikan API WebRTC sepenuhnya (RTCPeerConnection tidak ada).
// 'real'           : biarkan apa adanya (IP asli bisa bocor lewat STUN).
const WEBRTC_FLAGS = ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--webrtc-ip-handling-policy=disable_non_proxied_udp'];
const webrtcBlockScript = () => `(() => {
  for (const n of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
    try { Object.defineProperty(window, n, { value: undefined, configurable: true, writable: true }); } catch (e) {}
  }
})();`;

const normZoom = (v) => {
  const n = Math.round(Number(v));
  return n >= 25 && n <= 200 && n !== 100 ? n : '';
};
const applyZoomToPage = (pg, z) => {
  const val = z && z !== 100 ? `${z}%` : '';
  return pg.evaluate((v) => {
    if (document.documentElement) document.documentElement.style.zoom = v;
  }, val).catch(() => {});
};

async function launch(profile) {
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
    geo = await detectGeo(proxy, !!profile.proxyServer);
    if (geo.timezone) eff.timezone = geo.timezone;
    eff.locale = COUNTRY_LOCALE[geo.country] || 'en-US';
    // User-Agent dibangun ulang dari versi browser terbaru setiap Start.
    let uaMeta = null;
    const osKey = profile.os || osFromPlatform(profile.platform) || HOST_OS;
    const isMobileOs = osKey === 'android' || osKey === 'ios';
    const effBrowser = effectiveBrowser(profile);
    if (effBrowser) {
      const b = buildUA(effBrowser, osKey, profile.deviceModel);
      eff.userAgent = b.userAgent; eff.platform = OS_PRESETS[osKey].platform; uaMeta = b.meta; eff.os = osKey;
    }
    const opts = {
      headless: HEADLESS,
      viewport: { width: Number(eff.width) || (isMobileOs ? 390 : 1366), height: Number(eff.height) || (isMobileOs ? 844 : 768) },
      args: [
        '--disable-blink-features=AutomationControlled',
        '--test-type', // sembunyikan banner flag
        '--autoplay-policy=no-user-gesture-required', // izinkan pemutaran media otomatis tanpa blokir autoplay Chrome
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
        opts.args.push(`--app=${restoreUrls[0] || 'about:blank'}`);
      }
      opts.viewport = null;
    } else if (!isMobileOs && eff.followScreen) {
      opts.args.push('--start-maximized');
      opts.viewport = null;
    }
    if (eff.locale) opts.locale = eff.locale;
    if (eff.timezone) opts.timezoneId = eff.timezone;
    if (geo && geo.lat != null && geo.lon != null) {
      opts.geolocation = { latitude: Number(geo.lat), longitude: Number(geo.lon), accuracy: 50 };
      opts.permissions = ['geolocation'];
    }
    const wmode = eff.webrtcMode || 'proxy';
    if (proxy) {
      opts.proxy = proxy;
      if (wmode !== 'real') opts.args.push(...WEBRTC_FLAGS); // cegah WebRTC membocorkan IP asli di luar proxy
    }
    // Abaikan flag bawaan Playwright yang memblokir Widevine DRM dan ekstensi (agar Chrome Web Store / ekstensi manual bisa dipasang & berjalan).
    const ignore = ['--disable-component-update', '--disable-background-networking', '--disable-component-extensions-with-background-pages', '--enable-automation', '--disable-extensions'];
    const extArgs = extensionArgs(profile);
    if (extArgs) opts.args.push(...extArgs);
    opts.ignoreDefaultArgs = ignore;
    const launchExe = resolveLaunchExecutable(profile, extArgs);
    if (launchExe && launchExe.channel) opts.channel = launchExe.channel;
    else if (launchExe && launchExe.executablePath) opts.executablePath = launchExe.executablePath;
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
    ctx = await chromium.launchPersistentContext(profileDir, opts);
    await ctx.addInitScript(fingerprintScript(eff));
    if (wmode === 'block') await ctx.addInitScript(webrtcBlockScript());
    ctx.geo = geo && { ...geo, locale: eff.locale };
    if (uaMeta) {
      const lang = eff.locale.split('-')[0];
      const applyUA = async (pg) => {
        try {
          const s = await ctx.newCDPSession(pg);
          await s.send('Emulation.setUserAgentOverride', { userAgent: eff.userAgent, acceptLanguage: `${eff.locale},${lang};q=0.9`, platform: eff.platform, userAgentMetadata: uaMeta });
        } catch (e) {}
      };
      await Promise.all(ctx.pages().map(applyUA));
      ctx.on('page', applyUA);
    }
    ctx.saveCookies = profile.saveCookies !== false;
    if (ctx.saveCookies) {
      const allSaved = readCookies(profile.id);
      const nowSec = Date.now() / 1000;
      const saved = allSaved.filter((c) => !(c.expires > 0 && c.expires < nowSec));
      const expired = allSaved.length - saved.length;
      if (saved.length) {
        const res = await addCookiesSafe(ctx, saved);
        if (res.failed || expired) {
          console.log(`[cookies:${profile.name || profile.id}] restored=${res.added}, failed=${res.failed}, expired=${expired}${res.firstError ? ' | ' + res.firstError : ''}`);
        }
      } else if (expired) {
        console.log(`[cookies:${profile.name || profile.id}] semua ${expired} cookie sudah kedaluwarsa`);
      }
    }
  } catch (e) {
    await cleanup();
    throw e;
  }
  ctx.startedAt = Date.now();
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
    pg.on('domcontentloaded', () => { if (ctx.zoom) applyZoomToPage(pg, ctx.zoom); });
    pg.on('framenavigated', (frame) => { if (frame === pg.mainFrame()) { captureUrls(); scheduleCookieSave(); if (ctx.zoom) applyZoomToPage(pg, ctx.zoom); } });
    pg.on('load', () => { captureUrls(); scheduleCookieSave(); if (ctx.zoom) applyZoomToPage(pg, ctx.zoom); });
    pg.on('close', () => { captureUrls(); saveCookiesNow(profile.id); });
    if (ctx.zoom) applyZoomToPage(pg, ctx.zoom);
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
    if (!isSmallApp) {
      for (let idx = 1; idx < restoreUrls.length; idx++) {
        const u = restoreUrls[idx];
        ctx.newPage().then((pg) => openUrl(pg, u)).catch(() => {});
      }
    }
  }
  return ctx;
}

// ---------- Random fingerprint generator ----------
const rnd = (arr) => arr[Math.floor(Math.random() * arr.length)];

function chromeMajor() {
  try {
    const dir = path.dirname(require.resolve('playwright-core/package.json'));
    const b = JSON.parse(fs.readFileSync(path.join(dir, 'browsers.json'), 'utf8')).browsers.find((x) => x.name === 'chromium');
    return b.browserVersion.split('.')[0];
  } catch (e) { return '120'; }
}

// ---------- Versi browser terbaru + pembuat User-Agent ----------
const BROWSERS = BROWSER_IDS;
const VERS_FILE = path.join(DATA_DIR, 'versions.json');
let versions = null;
try { versions = JSON.parse(fs.readFileSync(VERS_FILE, 'utf8')); } catch (e) {}
function currentMajors() {
  const chrome = versions ? parseInt(versions.chrome, 10) : parseInt(chromeMajor(), 10);
  const opera = versions && versions.opera ? parseInt(versions.opera, 10) : chrome - 15;
  return { chrome, edge: versions && versions.edge ? parseInt(versions.edge, 10) : chrome, opera, vivaldi: versions && versions.vivaldi ? parseInt(versions.vivaldi, 10) : chrome };
}
// Brave memakai UA yang identik dengan Chrome (memang begitu aslinya). Opera: OPR/<versi Opera>.
async function updateVersions() {
  const r = await fetch('https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions.json', { signal: AbortSignal.timeout(12000) });
  const j = await r.json();
  const chrome = j.channels.Stable.version, major = parseInt(chrome, 10);
  versions = { chrome, edge: chrome, brave: chrome, opera: `${major - 15}.0.0.0`, 'opera-gx': `${major - 15}.0.0.0`, vivaldi: chrome, updatedAt: new Date().toISOString() };
  fs.writeFileSync(VERS_FILE, JSON.stringify(versions, null, 2));
  return versions;
}
const osFromPlatform = (pl) => ({ Win32: 'windows', MacIntel: 'mac', 'Linux x86_64': 'linux', 'Linux armv81': 'android', 'Linux armv8l': 'android', iPhone: 'ios' }[pl]);
function buildUA(browser, osKey, deviceModel) {
  const o = OS_PRESETS[osKey] || OS_PRESETS[HOST_OS];
  const m = currentMajors();
  const isMobile = osKey === 'android' || osKey === 'ios';
  const model = deviceModel || (o.models ? o.models[0][0] : '');
  const osVer = (o.models && (o.models.find((x) => x[0] === model) || o.models[0])[1]) || '';
  let ua = o.ua(m.chrome, model, osVer);
  const brands = [{ brand: 'Not.A/Brand', version: '24' }, { brand: 'Chromium', version: String(m.chrome) }];
  const full = [{ brand: 'Not.A/Brand', version: '24.0.0.0' }, { brand: 'Chromium', version: `${m.chrome}.0.0.0` }];
  const add = (brand, v) => { brands.push({ brand, version: String(v) }); full.push({ brand, version: `${v}.0.0.0` }); };
  if (!isMobile && browser === 'edge') { ua += ` Edg/${m.edge}.0.0.0`; add('Microsoft Edge', m.edge); }
  else if (!isMobile && (browser === 'opera' || browser === 'opera-gx')) { ua += ` OPR/${m.opera}.0.0.0`; add('Opera', m.opera); }
  else if (!isMobile && browser === 'vivaldi') { ua += ` Vivaldi/${m.vivaldi}.0.0.0`; add('Vivaldi', m.vivaldi); }
  else if (browser === 'brave') add('Brave', m.chrome);
  else add('Google Chrome', m.chrome);
  const meta = {
    brands,
    fullVersionList: full,
    mobile: isMobile,
    model: osKey === 'android' ? model : (osKey === 'ios' ? 'iPhone' : ''),
    architecture: isMobile ? '' : 'x86',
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
    cores: [4, 6, 8, 10, 12, 16], mem: [4, 8, 8, 16, 16, 32],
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
    cores: [8, 10, 12], mem: [8, 8, 16],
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
    cores: [4, 8, 12], mem: [4, 8, 16],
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
    cores: [8], mem: [6, 8, 12],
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
    cores: [6], mem: [4, 6],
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
const ALL_KNOWN_FONTS = [...new Set(Object.values(FONT_SETS).flatMap((f) => [...f.base, ...f.extra]))];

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
      seed: Math.floor(Math.random() * 200) + 1,
      fonts: randomFonts(key),
      videoInputs: 2,
      audioInputs: 1,
      audioOutputs: 1,
    };
  }
  const [vendor, renderer] = rnd(o.gpus);
  const [w, h] = rnd(o.screens);
  return {
    os: key,
    browser: br,
    userAgent: buildUA(br, key).userAgent,
    platform: o.platform,
    width: w, height: h,
    deviceScaleFactor: 1,
    deviceModel: '',
    hardwareConcurrency: rnd(o.cores),
    deviceMemory: rnd(o.mem),
    webglVendor: vendor, webglRenderer: renderer,
    canvasNoise: true,
    seed: Math.floor(Math.random() * 200) + 1,
    fonts: randomFonts(key),
    videoInputs: rnd([0, 1, 1, 1]),
    audioInputs: rnd([1, 1, 2]),
    audioOutputs: rnd([1, 2, 2, 3]),
  };
}

const app = express();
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
const extensionArgs = require('./extensions')({ app, load, save, DATA_DIR, chromeMajor });
require('./chrome-import')({ app, load, save, PROFILES_DIR, normCountry: (v) => normCountry(v) });
require('./rotation')({ app, load, launch, running, timers, saveCookiesNow, DATA_DIR });
const SERVER_VERSION = 4;
app.get('/api/info', (req, res) => res.json({ hostOs: HOST_OS, version: SERVER_VERSION }));
app.get('/api/browsers', (req, res) => {
  const st = loadSettings();
  res.json({ browsers: detectBrowsers(), defaultBrowser: st.defaultBrowser, autoRefresh: st.autoRefresh });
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
  const { proxyServer, proxyUsername, proxyPassword } = req.body || {};
  if (!proxyServer && !(req.body && req.body.direct)) return res.json({ ok: false, error: 'Proxy kosong' });
  try {
    res.json(await checkProxy({ proxyServer, proxyUsername, proxyPassword }, true));
  } catch (e) {
    res.json({ ok: false, error: String(e.message || e).split('\n')[0] });
  }
});
app.use(express.static(path.join(__dirname, 'public')));

// ---------- Timer profil: jalan N menit, jeda M menit, ulangi sebanyak loopCount (0 = tak terbatas) lalu OFF ----------
const minutes = (v, def) => (Number(v) > 0 ? Number(v) : def) * 60000;
const normLoops = (v) => Math.max(0, Math.floor(Number(v) || 0));
function startTimer(p, loop = 1) {
  if (p.timerOn) {
    timers.set(p.id, {
      phase: 'on',
      until: Date.now() + minutes(p.onMinutes, 600),
      loop: Math.max(1, Number(loop) || 1),
      maxLoops: normLoops(p.loopCount),
    });
  } else {
    timers.delete(p.id);
  }
}
async function timerTick() {
  for (const [id, t] of timers) {
    if (t.busy) continue;
    const p = load().find((x) => x.id === id);
    // Timer dimatikan, profil dihapus, atau jendela ditutup manual -> berhenti
    if (!p || !p.timerOn || (t.phase === 'on' && !running.has(id))) { timers.delete(id); continue; }
    if (Date.now() < t.until) continue;
    t.busy = true;
    try {
      if (t.phase === 'on') {
        await saveCookiesNow(id);
        if (timers.get(id) !== t) continue;
        await running.get(id)?.close().catch(() => {});
        running.delete(id);
        const maxLoops = normLoops(p.loopCount);
        const curLoop = t.loop || 1;
        if (maxLoops > 0 && curLoop >= maxLoops) {
          // Semua looping selesai -> OFF otomatis
          timers.delete(id);
        } else {
          t.phase = 'off';
          t.until = Date.now() + minutes(p.offMinutes, 300);
          t.maxLoops = maxLoops;
        }
      } else {
        if (!running.has(id)) await launch(p);
        if (timers.get(id) !== t) { await running.get(id)?.close().catch(() => {}); running.delete(id); continue; } // di-Stop saat sedang menyala
        startTimer(p, (t.loop || 1) + 1);
      }
    } catch (e) {
      console.error('Timer', p.name, e.message);
      t.until = Date.now() + 5 * 60000; // coba lagi 5 menit
    } finally { t.busy = false; }
  }
}
setInterval(() => timerTick().catch((e) => console.error(e)), 5000);

const withStatus = (p) => ({
  ...p,
  timer: timers.get(p.id) || null,
  running: running.has(p.id),
  manualLogin: manualRunning.has(p.id),
  startedAt: (running.get(p.id)?.startedAt || manualRunning.get(p.id)?.startedAt || null),
  cookieCount: readCookies(p.id).length,
});

app.get('/api/profiles', (req, res) => res.json(load().map(withStatus)));

// --- Aksi massal (profil yang dicentang) ---
const idsOf = (req) => (Array.isArray(req.body && req.body.ids) ? req.body.ids : []);

app.post('/api/profiles/clone', (req, res) => {
  const list = load(), made = [];
  for (const id of idsOf(req)) {
    const src = list.find((x) => x.id === id);
    if (!src) continue;
    const nid = crypto.randomUUID();
    const { lastCheck, lastGeo, running: _r, cookieCount: _c, ...rest } = src;
    made.push({ ...rest, id: nid, name: `${src.name} (clone)`, createdAt: new Date().toISOString() });
    const from = path.join(PROFILES_DIR, id);
    if (!running.has(id) && fs.existsSync(from)) {
      try { fs.cpSync(from, path.join(PROFILES_DIR, nid), { recursive: true, filter: (s) => !/^(Singleton|lockfile)/.test(path.basename(s)) }); } catch (e) {}
    }
    const ck = readCookies(id);
    if (ck.length) writeCookies(nid, ck);
  }
  save(list.concat(made));
  res.json({ cloned: made.length });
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

app.post('/api/profiles/timer', (req, res) => {
  const ids = new Set(req.body.ids || []), list = load();
  const chosen = list.filter((p) => ids.has(p.id));
  for (const p of chosen) {
    p.timerOn = !!req.body.timerOn;
    p.onMinutes = Number(req.body.onMinutes) || 600;
    p.offMinutes = Number(req.body.offMinutes) || 300;
    p.loopCount = normLoops(req.body.loopCount);
  }
  save(list);
  for (const p of chosen) {
    const t = timers.get(p.id);
    if (!p.timerOn) timers.delete(p.id);
    else if (running.has(p.id)) startTimer(p, (t && t.loop) || 1); // langsung berlaku
    else if (t) timers.set(p.id, { phase: 'off', until: Date.now() + minutes(p.offMinutes, 300), loop: t.loop || 1, maxLoops: p.loopCount });
  }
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
  const size = (v) => (Number(v) > 0 ? Math.round(Number(v)) : '');
  let updated = 0;
  for (const p of list) {
    if (!ids.has(p.id)) continue;
    p.winWidth = size(req.body.winWidth); p.winHeight = size(req.body.winHeight); updated++;
  }
  save(list);
  res.json({ updated });
});

app.post('/api/profiles/zoom', (req, res) => {
  const ids = new Set(idsOf(req)), list = load();
  const raw = req.body && req.body.zoom;
  const num = Number(raw);
  if (raw !== '' && raw != null && !(num >= 25 && num <= 200)) {
    return res.status(400).json({ error: 'Zoom harus antara 25% sampai 200%' });
  }
  const zoom = normZoom(raw);
  let updated = 0, live = 0;
  for (const p of list) {
    if (!ids.has(p.id)) continue;
    p.zoom = zoom;
    updated++;
    if (running.has(p.id)) {
      const ctx = running.get(p.id);
      ctx.zoom = zoom;
      live++;
      ctx.pages().forEach((pg) => applyZoomToPage(pg, zoom));
    }
  }
  save(list);
  res.json({ updated, live, zoom: zoom || 100 });
});

app.post('/api/profiles/proxy', (req, res) => {
  const list = load(), ids = idsOf(req);
  const px = Array.isArray(req.body.proxies) ? req.body.proxies : [];
  if (!req.body.direct && !px.length) return res.status(400).json({ error: 'Isi minimal satu proxy' });
  let n = 0;
  for (const id of ids) {
    const i = list.findIndex((x) => x.id === id);
    if (i < 0) continue;
    const p = req.body.direct ? { proxyServer: '', proxyUsername: '', proxyPassword: '' } : px[n % px.length];
    list[i] = { ...list[i], proxyServer: p.proxyServer || '', proxyUsername: p.proxyUsername || '', proxyPassword: p.proxyPassword || '' };
    delete list[i].lastCheck; n++;
  }
  save(list);
  res.json({ updated: n });
});

const normCountry = (v) => {
  const s = String(v || '').trim();
  return /^[a-z]{2}$/i.test(s) ? s.toUpperCase() : s;
};

app.post('/api/profiles/country', (req, res) => {
  const ids = new Set(idsOf(req)), list = load();
  const country = normCountry(req.body && req.body.country);
  let updated = 0;
  for (const p of list) {
    if (!ids.has(p.id)) continue;
    p.country = country;
    updated++;
  }
  save(list);
  res.json({ updated });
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
    seed: Math.floor(Math.random() * 200) + 1,
    createdAt: new Date().toISOString(),
    width: 1366, height: 768, browser: '',
    canvasNoise: true, autoGeo: true, webrtcMode: 'proxy', saveCookies: true,
    ...pick(req.body),
  };
  if ('country' in p) p.country = normCountry(p.country);
  if ('startUrl' in p) p.startUrl = normStartUrls(p.startUrl);
  if ('zoom' in p) p.zoom = normZoom(p.zoom);
  p.browser = normBrowser(p.browser);
  p.browserLock = normBrowser(p.browserLock);
  if (!p.name) p.name = `Profile ${list.length + 1}`;
  list.push(p);
  save(list);
  res.status(201).json(withStatus(p));
});

app.put('/api/profiles/:id', (req, res) => {
  const list = load();
  const i = list.findIndex((p) => p.id === req.params.id);
  if (i < 0) return res.status(404).json({ error: 'Not found' });
  const patch = pick(req.body);
  if ('country' in patch) patch.country = normCountry(patch.country);
  if ('startUrl' in patch) patch.startUrl = normStartUrls(patch.startUrl);
  if ('zoom' in patch) patch.zoom = normZoom(patch.zoom);
  if ('browser' in patch) patch.browser = normBrowser(patch.browser);
  if ('browserLock' in patch) patch.browserLock = normBrowser(patch.browserLock);
  // Selama terkunci, pilihan browser tidak bisa diganti lewat Edit Profil;
  // buka kunci dulu lewat tombol kunci / endpoint browser-lock.
  if (lockedBrowser(list[i]) && !('browserLock' in patch && !patch.browserLock)) delete patch.browser;
  if ('startUrl' in patch && patch.startUrl !== (list[i].startUrl || '')) {
    delete list[i].lastUrls;
    if (running.has(req.params.id)) running.get(req.params.id).skipSaveUrls = true;
  }
  list[i] = { ...list[i], ...patch };
  if ('zoom' in patch && running.has(req.params.id)) {
    const ctx = running.get(req.params.id);
    ctx.zoom = list[i].zoom;
    ctx.pages().forEach((pg) => applyZoomToPage(pg, ctx.zoom));
  }
  save(list);
  res.json(withStatus(list[i]));
});

app.delete('/api/profiles/:id', async (req, res) => {
  const { id } = req.params;
  if (!load().some((p) => p.id === id)) return res.status(404).end();
  timers.delete(id);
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
    if (!findBrowserExecutable(lockId)) throw lockedMissingError(lockId);
    if (lockId === 'edge') return { channel: 'msedge' };
    if (lockId === 'chrome') return extArgs ? null : { channel: 'chrome' }; // Chrome+ekstensi: Chromium bawaan (perilaku lama)
    return { executablePath: findBrowserExecutable(lockId) };
  }
  const wanted = effectiveBrowser(profile);
  const chain = [...new Set([wanted, loadSettings().defaultBrowser, 'chrome'])];
  for (const id of chain) {
    if (id === 'edge') { if (findBrowserExecutable('edge')) return { channel: 'msedge' }; continue; }
    if (id === 'chrome') {
      if (extArgs) return null; // perilaku lama: ekstensi di Chrome memakai Chromium bawaan
      if (findBrowserExecutable('chrome')) return { channel: 'chrome' };
      continue;
    }
    const exe = findBrowserExecutable(id);
    if (exe) return { executablePath: exe };
    console.warn(`Browser ${browserLabel(id)} tidak terinstall, mencoba fallback berikutnya.`);
  }
  return null; // Chromium bawaan Playwright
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

function collectClearTargets(root) {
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
      } else if (ent.isFile() && CLEAR_HISTORY_FILES.has(ent.name)) {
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
  const profilesRoot = path.resolve(PROFILES_DIR);
  const profileDir = path.resolve(profilesRoot, p.id);
  if (profileDir !== profilesRoot && !profileDir.startsWith(profilesRoot + path.sep)) {
    return res.status(400).json({ error: 'Folder profil tidak valid.' });
  }
  if (!fs.existsSync(profileDir)) {
    return res.json({ ok: true, removed: 0, freedBytes: 0, errors: [], note: 'Folder profil belum ada (profil belum pernah dibuka).' });
  }
  // Tolak bila folder profil sendiri berupa symlink keluar dari PROFILES_DIR.
  try {
    const realRoot = fs.realpathSync(profilesRoot);
    const realDir = fs.realpathSync(profileDir);
    if (realDir !== realRoot && !realDir.startsWith(realRoot + path.sep)) {
      return res.status(400).json({ error: 'Folder profil menunjuk ke luar folder data; penghapusan dibatalkan demi keamanan.' });
    }
  } catch (e) {
    return res.status(500).json({ error: 'Tidak bisa memeriksa folder profil: ' + String(e.message || e).split('\n')[0] });
  }

  const targets = collectClearTargets(profileDir)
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
  res.json({ ok: errors.length === 0, removed, freedBytes, errors });
});

app.post('/api/profiles/:id/manual-login', async (req, res) => {
  const list = load();
  const idx = list.findIndex((x) => x.id === req.params.id);
  if (idx < 0) return res.status(404).json({ error: 'Not found' });
  const p = list[idx];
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
  // Hapus cache cookie JSON lama agar saat Start berikutnya Profile Manager membaca cookie login baru dari browser.
  fs.rmSync(cookieFile(p.id), { force: true });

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
    const args = [
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
    ];
    if (proxyServer) args.push(`--proxy-server=${proxyServer}`);
    args.push('https://accounts.google.com');

    const proc = spawn(exe, args, { stdio: 'ignore', detached: false });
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

app.post('/api/profiles/:id/start', async (req, res) => {
  const p = load().find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found' });
  if (manualRunning.has(p.id)) return res.status(409).json({ error: 'Tutup jendela Login Manual dulu sebelum klik Start.' });
  try {
    const ctx = await launch(p);
    startTimer(p);
    { const l0 = load(), j = l0.findIndex((x) => x.id === p.id); if (j >= 0 && l0[j].lastKill) { delete l0[j].lastKill; save(l0); } }
    if (ctx.geo) {
      const list = load();
      const i = list.findIndex((x) => x.id === p.id);
      if (i >= 0) { list[i].lastGeo = ctx.geo; save(list); }
    }
    res.json({ running: true, geo: ctx.geo || null });
  } catch (e) {
    const msg = String(e.message || e);
    if (/existing browser session|ProcessSingleton|SingletonLock|already in use/i.test(msg)) {
      return res.status(409).json({
        error: 'Profil ini masih terbuka di jendela Chromium lain (kemungkinan sisa dari sesi/server sebelumnya). ' +
          'Tutup jendela browser profil tersebut, atau akhiri proses "chrome.exe" milik Playwright lewat Task Manager (Ctrl+Shift+Esc), lalu klik Start lagi.',
      });
    }
    res.status(500).json({ error: msg.split('\n')[0] });
  }
});

app.post('/api/profiles/:id/stop', async (req, res) => {
  timers.delete(req.params.id);
  const ctx = running.get(req.params.id);
  if (ctx) { await saveCookiesNow(req.params.id); await ctx.close().catch(() => {}); }
  running.delete(req.params.id);
  const man = manualRunning.get(req.params.id);
  if (man) {
    try { man.proc.kill(); } catch (e) {}
    await man.cleanup().catch(() => {});
    manualRunning.delete(req.params.id);
  }
  res.json({ running: false });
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
  if (ctx) await ctx.clearCookies().catch(() => {});
  fs.rmSync(cookieFile(id), { force: true });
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
    done.push(t);
  }
  res.json({ copied: src.length, targets: done.length });
});

// --- Cek IP / negara per profil (lewat proxy profil, atau koneksi langsung jika tanpa proxy) ---
app.post('/api/profiles/:id/check', async (req, res) => {
  const p = load().find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found' });
  let result;
  try { result = await checkProxy(p, true); }
  catch (e) { result = { ok: false, error: String(e.message || e).split('\n')[0] }; }
  result.at = new Date().toISOString();
  result.direct = !p.proxyServer;
  const list = load();
  const i = list.findIndex((x) => x.id === p.id);
  if (i >= 0) { list[i].lastCheck = result; save(list); }
  res.json(result);
});

// --- Backup / Restore semua profil + cookies (untuk pindah ke RDP / komputer lain) ---
app.get('/api/backup', async (req, res) => {
  for (const id of running.keys()) await saveCookiesNow(id);
  const profiles = load();
  const cookies = {};
  for (const p of profiles) { const c = readCookies(p.id); if (c.length) cookies[p.id] = c; }
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  res.setHeader('Content-Disposition', `attachment; filename="profile-manager-backup-${stamp}.json"`);
  res.json({ app: 'profile-manager', version: 1, exportedAt: new Date().toISOString(), profiles, cookies, settings: loadSettings() });
});

app.post('/api/backup', express.json({ limit: '200mb' }), async (req, res) => {
  const b = req.body || {};
  if (b.app !== 'profile-manager' || !Array.isArray(b.profiles)) {
    return res.status(400).json({ error: 'Bukan file backup Profile Manager' });
  }
  const list = load();
  let added = 0, updated = 0, skipped = 0;
  for (const raw of b.profiles) {
    if (!raw || typeof raw.id !== 'string' || !/^[\w-]{1,64}$/.test(raw.id)) { skipped++; continue; }
    if (running.has(raw.id)) { skipped++; continue; } // jangan timpa profil yang sedang berjalan
    const { running: _r, cookieCount: _c, ...prof } = raw;
    prof.browser = normBrowser(prof.browser);
    prof.browserLock = normBrowser(prof.browserLock); // nilai tak dikenal -> tidak terkunci
    const i = list.findIndex((x) => x.id === prof.id);
    if (i >= 0) { list[i] = prof; updated++; } else { list.push(prof); added++; }
    const ck = b.cookies && b.cookies[prof.id];
    if (Array.isArray(ck)) writeCookies(prof.id, ck);
  }
  save(list);
  if (b.settings) {
    const patch = {};
    if (normBrowser(b.settings.defaultBrowser)) patch.defaultBrowser = b.settings.defaultBrowser;
    if (b.settings.autoRefresh) patch.autoRefresh = normAutoRefresh(b.settings.autoRefresh);
    if (Object.keys(patch).length) saveSettings(patch);
  }
  res.json({ added, updated, skipped, total: list.length });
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


// ---------- Kill switch proxy ----------
// Profil yang sedang berjalan DAN memakai proxy dicek berkala lewat proxy-nya sendiri. Jika gagal
// KILL_FAILS kali berturut-turut, profil langsung dihentikan (cookies disimpan dulu). Profil Direct diabaikan.
const KILL_INTERVAL = 30000, KILL_FAILS = 2, KILL_TIMEOUT = 30000;
const killState = new Map(); // id -> { fails, busy }
async function killSwitchTick() {
  for (const id of [...running.keys()]) {
    const p = load().find((x) => x.id === id);
    if (!p || !p.proxyServer || p.killSwitch === false) { killState.delete(id); continue; }
    const st = killState.get(id) || { fails: 0, busy: false };
    killState.set(id, st);
    if (st.busy) continue;
    st.busy = true;
    (async () => {
      let err = null;
      try {
        await Promise.race([checkProxy(p), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), KILL_TIMEOUT))]);
      } catch (e) { err = String(e.message || e).split('\n')[0]; }
      st.busy = false;
      if (!err) { st.fails = 0; return; }
      if (++st.fails < KILL_FAILS || !running.has(id)) return;
      console.error(`[kill-switch] proxy mati, menghentikan profil "${p.name}": ${err}`);
      const ctx = running.get(id);
      try { await saveCookiesNow(id); } catch (e) {}
      running.delete(id); killState.delete(id); timers.delete(id);
      await ctx.close().catch(() => {});
      const list = load(), i = list.findIndex((x) => x.id === id);
      if (i >= 0) { list[i].lastKill = { at: new Date().toISOString(), reason: err }; list[i].lastCheck = { ok: false, error: err, at: new Date().toISOString() }; save(list); }
    })();
  }
}

if (require.main === module) {
  setInterval(() => killSwitchTick().catch(() => {}), KILL_INTERVAL);
  const server = app.listen(PORT, '127.0.0.1');
  server.once('listening', () => {
    console.log(`Profile Manager: http://127.0.0.1:${PORT} (headless=${HEADLESS})`);
    updateVersions().catch(() => {}); // versi browser otomatis diperbarui saat start (diam-diam jika offline)
    openUi(true);
  });
  server.once('error', (e) => { if (e.code === 'EADDRINUSE') openUi(false); else { console.error(e); process.exit(1); } });
}
module.exports = { launch, checkProxy, saveCookiesNow, running };

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);