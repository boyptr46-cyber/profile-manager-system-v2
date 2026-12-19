// Import profil Google Chrome bawaan PC (Windows/macOS/Linux) ke Profile Manager.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const SKIP_DIRS = new Set([
  'Cache', 'Code Cache', 'GPUCache', 'GrShaderCache', 'ShaderCache',
  'DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'Media Cache',
  'Crash Reports', 'Crashpad', 'CacheStorage', 'ScriptCache',
  'JumpListIcons', 'JumpListIconsMostVisited', 'JumpListIconsRecentClosed',
]);

const SKIP_FILES = new Set([
  'LOCK', 'SingletonLock', 'SingletonCookie', 'SingletonSocket',
  'RunningChromeVersion', 'Current Session', 'Current Tabs', 'Last Session', 'Last Tabs',
]);

function defaultChromeUserDataDir() {
  if (process.platform === 'win32') {
    const la = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(la, 'Google', 'Chrome', 'User Data');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome');
  }
  return path.join(os.homedir(), '.config', 'google-chrome');
}

function isLocked(filePath) {
  if (!fs.existsSync(filePath)) return false;
  try {
    const fd = fs.openSync(filePath, 'r');
    fs.closeSync(fd);
    return false;
  } catch (e) {
    return e && (e.code === 'EBUSY' || e.code === 'EACCES' || e.code === 'EPERM');
  }
}

function listChromeProfiles(userDataDir) {
  const dir = userDataDir || defaultChromeUserDataDir();
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    return { userDataDir: dir, found: false, profiles: [] };
  }
  let infoCache = {};
  const lsPath = path.join(dir, 'Local State');
  try {
    const ls = JSON.parse(fs.readFileSync(lsPath, 'utf8'));
    if (ls && ls.profile && ls.profile.info_cache && typeof ls.profile.info_cache === 'object') {
      infoCache = ls.profile.info_cache;
    }
  } catch (e) {}

  const candidates = new Set(Object.keys(infoCache));
  try {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      if (ent.name === 'Default' || /^Profile \d+$/.test(ent.name)) candidates.add(ent.name);
    }
  } catch (e) {}

  const profiles = [];
  for (const nameDir of candidates) {
    const full = path.join(dir, nameDir);
    if (!fs.existsSync(full) || !fs.statSync(full).isDirectory()) continue;
    const info = infoCache[nameDir] || {};
    const ckNew = path.join(full, 'Network', 'Cookies');
    const ckOld = path.join(full, 'Cookies');
    const ckPath = fs.existsSync(ckNew) ? ckNew : (fs.existsSync(ckOld) ? ckOld : null);
    profiles.push({
      dir: nameDir,
      name: String(info.name || info.gaia_name || nameDir),
      email: String(info.user_name || ''),
      gaiaName: String(info.gaia_name || ''),
      hasCookies: !!ckPath,
      cookiesLocked: ckPath ? isLocked(ckPath) : false,
    });
  }
  profiles.sort((a, b) => a.name.localeCompare(b.name));
  return { userDataDir: dir, found: true, profiles };
}

function copyDirResilient(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name)) continue;
      copyDirResilient(s, d);
    } else if (ent.isFile()) {
      if (SKIP_FILES.has(ent.name)) continue;
      try {
        fs.copyFileSync(s, d);
      } catch (e) {
        const isCookieDb = ent.name === 'Cookies' || ent.name === 'Cookies-journal';
        if (isCookieDb && (e.code === 'EBUSY' || e.code === 'EACCES' || e.code === 'EPERM')) {
          throw new Error('File Cookies sedang terkunci oleh Google Chrome. Tutup semua jendela Google Chrome terlebih dahulu lalu coba lagi.');
        }
        // Abaikan file non-kritis yang sedang terkunci/sementara
      }
    }
  }
}

function writePatchedLocalState(srcUserDataDir, srcProfileDir, dstProfileRoot, displayName) {
  const lsSrc = path.join(srcUserDataDir, 'Local State');
  if (!fs.existsSync(lsSrc)) return;
  try {
    const ls = JSON.parse(fs.readFileSync(lsSrc, 'utf8'));
    const oldCache = (ls.profile && ls.profile.info_cache) || {};
    const entry = oldCache[srcProfileDir] ? { ...oldCache[srcProfileDir] } : { name: displayName };
    // Pertahankan os_crypt apa adanya agar Chrome asli di PC ini bisa mendekripsi Cookies & Login Data.
    ls.profile = {
      ...(ls.profile || {}),
      last_used: 'Default',
      last_active_profiles: ['Default'],
      info_cache: { Default: entry },
    };
    fs.writeFileSync(path.join(dstProfileRoot, 'Local State'), JSON.stringify(ls));
  } catch (e) {
    // Fallback: salin mentah jika parsing gagal
    try { fs.copyFileSync(lsSrc, path.join(dstProfileRoot, 'Local State')); } catch (_) {}
  }
}

module.exports = function setupChromeImport({ app, load, save, PROFILES_DIR, normCountry }) {
  app.get('/api/chrome-profiles', (req, res) => {
    const customDir = req.query && req.query.dir ? String(req.query.dir).trim().replace(/^["']|["']$/g, '') : '';
    res.json(listChromeProfiles(customDir || undefined));
  });

  app.post('/api/chrome-profiles/import', (req, res) => {
    const b = req.body || {};
    const dirs = Array.isArray(b.dirs) ? b.dirs.map((x) => String(x || '').trim()).filter(Boolean) : [];
    if (!dirs.length) return res.status(400).json({ error: 'Pilih minimal 1 profil Chrome untuk diimpor.' });

    const customDir = b.userDataDir ? String(b.userDataDir).trim().replace(/^["']|["']$/g, '') : '';
    const info = listChromeProfiles(customDir || undefined);
    if (!info.found) {
      return res.status(404).json({ error: 'Folder User Data Google Chrome tidak ditemukan: ' + info.userDataDir });
    }

    const byDir = new Map(info.profiles.map((p) => [p.dir, p]));
    const country = normCountry ? normCountry(b.country) : (b.country || '');
    const list = load();
    const imported = [];
    const errors = [];

    for (const d of dirs) {
      if (d.includes('/') || d.includes('\\') || d === '.' || d === '..') {
        errors.push({ dir: d, error: 'Nama folder profil tidak valid.' });
        continue;
      }
      const meta = byDir.get(d);
      const srcProfDir = path.join(info.userDataDir, d);
      if (!meta || !fs.existsSync(srcProfDir)) {
        errors.push({ dir: d, error: 'Folder profil tidak ditemukan.' });
        continue;
      }
      const newId = crypto.randomUUID();
      const dstRoot = path.join(PROFILES_DIR, newId);
      const dstDefault = path.join(dstRoot, 'Default');
      try {
        fs.mkdirSync(dstRoot, { recursive: true });
        writePatchedLocalState(info.userDataDir, d, dstRoot, meta.name);
        copyDirResilient(srcProfDir, dstDefault);
        const prof = {
          id: newId,
          name: meta.name || d,
          notes: `Import Chrome (${d})`,
          country,
          macroFollowGlobal: true,
          requireProxy: true,
          connectionMode: '', // belum dipilih: Start menunggu pilihan Proxy/Direct user
          width: 1366,
          height: 768,
          browser: 'chrome',
          canvasNoise: true,
          autoGeo: true,
          webrtcMode: 'proxy',
          saveCookies: true,
          seed: 1000001 + Math.floor(Math.random() * 2000000000),
          extensions: [],
          createdAt: new Date().toISOString(),
        };
        list.push(prof);
        imported.push({ id: newId, name: prof.name, dir: d, email: meta.email });
      } catch (e) {
        fs.rmSync(dstRoot, { recursive: true, force: true });
        errors.push({ dir: d, name: meta.name, error: String(e.message || e).split('\n')[0] });
      }
    }

    if (imported.length) save(list);
    res.json({ imported, errors });
  });
};
