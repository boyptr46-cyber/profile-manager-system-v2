// Fitur ekstensi: katalog, pasang dari Chrome Web Store (ID/URL), hapus, dan pasang per-profil / massal.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const AdmZip = require('adm-zip');

// Daftar ekstensi populer (ID resmi Chrome Web Store). Ekstensi lain: tempel URL/ID-nya di kotak pencarian.
const CATALOG = [
  { id: 'nkbihfbeogaeaoehlefnkodbefgpgknn', name: 'MetaMask', desc: 'Dompet crypto Ethereum' },
  { id: 'bfnaelmomeimhlpmgjnjophhpkkoljpa', name: 'Phantom', desc: 'Dompet crypto Solana' },
  { id: 'acmacodkjbdgmoleebolmdjonilkdbch', name: 'Rabby Wallet', desc: 'Dompet crypto multi-chain' },
  { id: 'mcohilncbfahbmgdjkbpemcciiolgcge', name: 'OKX Wallet', desc: 'Dompet crypto OKX' },
  { id: 'dmkamcknogkgcdfhhbddcghachkejeap', name: 'Keplr', desc: 'Dompet Cosmos' },
  { id: 'aapbdbdomjkkjkaonfhkkikfgjllcleb', name: 'Google Translate', desc: 'Terjemahkan halaman/teks' },
  { id: 'hlkenndednhfkekhgcdicdfddnkalmdm', name: 'Cookie-Editor', desc: 'Lihat & ubah cookies' },
  { id: 'padekgcemlokbadohgkifijomclgjgif', name: 'Proxy SwitchyOmega', desc: 'Kelola proxy di browser' },
  { id: 'ddkjiahejlhfcafbddmgiahcphecmpfh', name: 'uBlock Origin Lite', desc: 'Pemblokir iklan' },
  { id: 'bgnkhhnnamicmpeenaelnjfhikgbkllg', name: 'AdGuard AdBlocker', desc: 'Pemblokir iklan' },
  { id: 'eimadpbcbfnmbkopoojfekhnkhdbieeh', name: 'Dark Reader', desc: 'Mode gelap untuk semua situs' },
  { id: 'dhdgffkkebhmkfjojejmpbldmpobfkfo', name: 'Tampermonkey', desc: 'Userscript manager' },
  { id: 'gppongmhjkpfnbhagpmjfkannfbllamg', name: 'Wappalyzer', desc: 'Deteksi teknologi situs' },
  { id: 'nngceckbapebfimnlniiiahkandclblb', name: 'Bitwarden', desc: 'Password manager' },
  { id: 'hdokiejnpimakedhajhdlcegeplioahd', name: 'LastPass', desc: 'Password manager' },
  { id: 'bhghoamapcdpbohphigoooaddinpkbai', name: 'Authenticator', desc: 'Kode 2FA (TOTP)' },
  { id: 'kbfnbcaeplbcioakkpcpgfkobkghlhen', name: 'Grammarly', desc: 'Pemeriksa tata bahasa' },
];

module.exports = function setupExtensions({ app, load, save, DATA_DIR, PROFILES_DIR, chromeMajor, spotifyLockEnabled, ytMusicConfig }) {
  const EXT_DIR = path.join(DATA_DIR, 'extensions');
  const SOURCES_FILE = path.join(EXT_DIR, '.local-sources.json');
  fs.mkdirSync(EXT_DIR, { recursive: true });
  const validId = (id) => /^([a-p]{32}|local-[a-f0-9]{16})$/.test(id);
  const extDir = (id) => path.join(EXT_DIR, id);

  function loadSources() {
    try { return fs.existsSync(SOURCES_FILE) ? JSON.parse(fs.readFileSync(SOURCES_FILE, 'utf8')) : {}; }
    catch (e) { return {}; }
  }
  function saveSources(map) {
    try { fs.writeFileSync(SOURCES_FILE, JSON.stringify(map, null, 2)); } catch (e) {}
  }

  function readExt(id) {
    const dir = extDir(id);
    try {
      const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8').replace(/^\uFEFF/, ''));
      let name = m.name || id;
      const mm = /^__MSG_(.+)__$/.exec(name);
      if (mm) {
        for (const loc of [m.default_locale, 'en', 'en_US']) {
          if (!loc) continue;
          try {
            const msgs = JSON.parse(fs.readFileSync(path.join(dir, '_locales', loc, 'messages.json'), 'utf8').replace(/^\uFEFF/, ''));
            const low = Object.fromEntries(Object.entries(msgs).map(([k, v]) => [k.toLowerCase(), v]));
            const hit = low[mm[1].toLowerCase()];
            if (hit && hit.message) { name = hit.message; break; }
          } catch (e) {}
        }
      }
      const icons = m.icons || {};
      const best = Object.keys(icons).map(Number).sort((a, b) => b - a)[0];
      const iconPath = best ? String(icons[best]).replace(/^\/+/, '') : null;
      const sources = loadSources();
      return {
        id,
        name,
        version: m.version,
        icon: iconPath ? `/extfiles/${id}/${iconPath}` : null,
        local: id.startsWith('local-'),
        sourcePath: sources[id] || null,
      };
    } catch (e) { return null; }
  }
  const installed = () => fs.readdirSync(EXT_DIR).filter(validId).map(readExt).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));

  // ID browser ekstensi dari manifest key (ekstensi Store) bila ada.
  function browserIdOfManifest(m) {
    try {
      if (!m || !m.key) return null;
      const der = Buffer.from(String(m.key), 'base64');
      const hex = crypto.createHash('sha256').update(der).digest('hex').slice(0, 32);
      return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
    } catch (e) { return null; }
  }
  function manifestOf(dir) {
    try { return JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8').replace(/^\uFEFF/, '')); }
    catch (e) { return null; }
  }
  // ID ekstensi yang sudah terpasang LANGSUNG di profil (dari Web Store di
  // browser): folder Default/Extensions/<id> (atau Extensions/<id>).
  function directInstalledIds(profileDir) {
    const ids = new Set();
    if (!profileDir) return ids;
    for (const sub of [path.join('Default', 'Extensions'), 'Extensions']) {
      try {
        for (const name of fs.readdirSync(path.join(profileDir, sub))) {
          if (/^[a-p]{32}$/.test(name)) ids.add(name);
        }
      } catch (e) {}
    }
    return ids;
  }
  // Folder ekstensi suntik yang perlu dimuat untuk profil ini. Ekstensi
  // yang ID browser-nya sudah terpasang langsung di profil TIDAK disuntik
  // duplikat (versi langsung yang menang, storage-nya sama-sama di profil).
  // Salinan ekstensi bawaan per profil (v118, permintaan Noah):
  // label IP proxy di ekstensi dekat ikon gembok, supaya terlihat
  // profil ini memakai proxy yang mana. Config hanya berisi nama
  // profil + host:port + protokol + negara proxy; username dan
  // password proxy TIDAK pernah ditulis ke ekstensi. Gagal membuat
  // salinan = pakai folder bawaan bersama (tanpa label).
  function builtinForProfile(builtin, profile, extName) {
    extName = extName || 'spotify-lock';
    try {
      const pid = String((profile && profile.id) || '');
      if (!/^[\w-]{1,64}$/.test(pid)) return null;
      let proxyLabel = 'Direct (tanpa proxy)';
      let proxyTitle = 'Profil ini tidak memakai proxy';
      const raw = String((profile && profile.proxyServer) || '').trim();
      if (raw) {
        const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : 'http://' + raw);
        const proto = String(profile.proxyProtocol || u.protocol.replace(':', '') || 'http').toUpperCase();
        const country = profile.proxyGeo && profile.proxyGeo.country
          ? String(profile.proxyGeo.country).toUpperCase() + ' ' : '';
        proxyLabel = country + u.hostname + (u.port ? ':' + u.port : '');
        proxyTitle = 'Proxy profil ini: ' + proxyLabel + ' (' + proto + ')';
      }
      const dir = path.join(DATA_DIR, 'builtin-extensions', pid, extName);
      fs.mkdirSync(dir, { recursive: true });
      for (const f of ['manifest.json', 'content.js']) {
        fs.copyFileSync(path.join(builtin, f), path.join(dir, f));
      }
      const cfg = {
        profileName: String((profile && profile.name) || ''),
        proxyLabel,
        proxyTitle,
      };
      // v124: platform musik + daftar YT Music profil ini ikut di
      // config kedua ekstensi bawaan, supaya Spotify Lock diam di
      // profil YT Music dan sebaliknya. Tanpa kredensial apa pun.
      let ytCfg = {};
      try { ytCfg = (typeof ytMusicConfig === 'function' && ytMusicConfig(profile)) || {}; } catch (e) {}
      Object.assign(cfg, ytCfg);
      const globalName = extName === 'yt-music-lock'
        ? '__PM_YT_MUSIC_CONFIG__' : '__PM_SPOTIFY_LOCK_CONFIG__';
      fs.writeFileSync(path.join(dir, 'config.js'),
        'window.' + globalName + ' = ' + JSON.stringify(cfg) + ';\n');
      return dir;
    } catch (e) { return null; }
  }
  function injectDirs(profile, profileDir) {
    const direct = directInstalledIds(profileDir);
    const dirs = [];
    // v129 (perintah Noah): tombol ON/OFF ekstensi per profil.
    // Toggle kosong = ikut platform musik profil (perilaku lama);
    // ON = auto pasang saat start, OFF = tidak dipasang.
    let platform = 'spotify';
    try { platform = (ytMusicConfig(profile) || {}).musicPlatform || 'spotify'; } catch (e) {}
    const extSpotifyOn = profile && profile.extSpotify !== undefined ? !!profile.extSpotify : platform !== 'ytmusic';
    const extYtOn = profile && profile.extYtMusic !== undefined ? !!profile.extYtMusic : platform === 'ytmusic';
    // Ekstensi bawaan Spotify Lock (v107): disuntik ke semua profil
    // tanpa perlu pasang manual per profil. v113: SELALU disuntik
    // walau toggle OFF, karena on/off-nya sinkron live dari
    // dashboard/tombol ekstensi (content script diam saat OFF);
    // dulu OFF saat Start = ekstensi tidak masuk dan menyalakan
    // toggle mengharuskan restart profil.
    try {
      const builtin = path.join(__dirname, 'extensions-builtin', 'spotify-lock');
      if (!extSpotifyOn) throw new Error('ext-spotify-off');
      if (fs.existsSync(path.join(builtin, 'manifest.json'))) {
        dirs.push(builtinForProfile(builtin, profile, 'spotify-lock') || builtin);
      }
    } catch (e) {}
    // Ekstensi bawaan YouTube Music Lock (v124): modul terpisah dari
    // Spotify, disuntik otomatis ke semua profil tanpa load manual.
    // Content script-nya diam di profil platform Spotify, dan
    // Spotify Lock diam di profil platform YT Music.
    try {
      const builtinYt = path.join(__dirname, 'extensions-builtin', 'yt-music-lock');
      if (!extYtOn) throw new Error('ext-yt-off');
      if (fs.existsSync(path.join(builtinYt, 'manifest.json'))) {
        dirs.push(builtinForProfile(builtinYt, profile, 'yt-music-lock') || builtinYt);
      }
    } catch (e) {}
    for (const id of (profile.extensions || []).filter(validId)) {
      const dir = extDir(id);
      if (!fs.existsSync(path.join(dir, 'manifest.json'))) continue;
      const bid = /^[a-p]{32}$/.test(id) ? id : browserIdOfManifest(manifestOf(dir));
      if (bid && direct.has(bid)) continue;
      dirs.push(dir);
    }
    return dirs;
  }

  function findManifestRoot(baseDir) {
    if (fs.existsSync(path.join(baseDir, 'manifest.json'))) return baseDir;
    const entries = fs.readdirSync(baseDir, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== '__MACOSX');
    if (entries.length === 1) {
      const sub = path.join(baseDir, entries[0].name);
      if (fs.existsSync(path.join(sub, 'manifest.json'))) return sub;
    }
    return null;
  }

  function finalizeLocalExt(tmpDir, { sourcePath = null, fixedId = null } = {}) {
    try {
      const root = findManifestRoot(tmpDir);
      if (!root) throw new Error('manifest.json tidak ditemukan di folder/arsip ekstensi.');
      const raw = fs.readFileSync(path.join(root, 'manifest.json'), 'utf8').replace(/^\uFEFF/, '');
      let m;
      try { m = JSON.parse(raw); } catch (e) { throw new Error('manifest.json tidak valid (format JSON rusak).'); }
      if (!m || typeof m !== 'object' || !m.manifest_version) {
        throw new Error('manifest.json tidak memiliki manifest_version.');
      }
      // Upload ulang ekstensi lokal yang sama (nama manifest sama, satu
      // kandidat) memakai ulang ID lama agar storage/akun di profil tidak
      // mulai dari nol. ID baru hanya bila benar-benar ekstensi berbeda.
      let reusedId = null;
      if (!fixedId && !sourcePath) {
        const sameName = installed().filter((e) => e.local && e.name === (m.name || ''));
        if (sameName.length === 1) reusedId = sameName[0].id;
      }
      const id = fixedId && validId(fixedId)
        ? fixedId
        : reusedId
          ? reusedId
          : sourcePath
            ? 'local-' + crypto.createHash('sha1').update(path.resolve(sourcePath).toLowerCase()).digest('hex').slice(0, 16)
            : 'local-' + crypto.randomBytes(8).toString('hex');
      const target = extDir(id);
      fs.rmSync(target, { recursive: true, force: true });
      if (root === tmpDir) {
        fs.renameSync(tmpDir, target);
      } else {
        fs.renameSync(root, target);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
      if (sourcePath) {
        const sources = loadSources();
        sources[id] = path.resolve(sourcePath);
        saveSources(sources);
      }
      const info = readExt(id);
      if (!info) throw new Error('Gagal membaca manifest.json ekstensi.');
      if (reusedId) info.reusedId = true; // update: ID & data profil dipertahankan
      return info;
    } catch (e) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      throw e;
    }
  }

  function extractCrxOrZip(buf, tmpDir) {
    let zipBuf = buf;
    if (buf.length >= 16 && buf.toString('latin1', 0, 4) === 'Cr24') {
      const version = buf.readUInt32LE(4);
      const zipStart = version === 2 ? 16 + buf.readUInt32LE(8) + buf.readUInt32LE(12) : 12 + buf.readUInt32LE(8);
      if (zipStart >= buf.length) throw new Error('Header file .crx tidak valid.');
      zipBuf = buf.subarray(zipStart);
    }
    new AdmZip(zipBuf).extractAllTo(tmpDir, true);
  }

  async function installFromStore(id) {
    const ver = `${chromeMajor()}.0.0.0`;
    const url = `https://clients2.google.com/service/update2/crx?response=redirect&prodversion=${ver}&acceptformat=crx2,crx3&x=id%3D${id}%26installsource%3Dondemand%26uc`;
    const r = await fetch(url, { signal: AbortSignal.timeout(60000) });
    const buf = Buffer.from(await r.arrayBuffer());
    if (!r.ok || buf.length < 1000 || buf.toString('latin1', 0, 4) !== 'Cr24') {
      throw new Error('Ekstensi tidak ditemukan di Chrome Web Store (cek ID) atau tidak bisa diunduh.');
    }
    const tmp = extDir(id) + '.tmp';
    fs.rmSync(tmp, { recursive: true, force: true });
    extractCrxOrZip(buf, tmp);
    if (!fs.existsSync(path.join(tmp, 'manifest.json'))) { fs.rmSync(tmp, { recursive: true, force: true }); throw new Error('File ekstensi rusak'); }
    fs.rmSync(extDir(id), { recursive: true, force: true });
    fs.renameSync(tmp, extDir(id));
    return readExt(id);
  }

  app.use('/extfiles', require('express').static(EXT_DIR));
  app.get('/api/extensions/catalog', (req, res) => res.json(CATALOG));
  app.get('/api/extensions', (req, res) => res.json(installed()));

  app.post('/api/extensions', async (req, res) => {
    const m = /[a-p]{32}/.exec(String((req.body && req.body.id) || ''));
    if (!m) return res.status(400).json({ error: 'ID/URL ekstensi tidak valid (ID = 32 huruf a-p)' });
    try { res.json(await installFromStore(m[0])); }
    catch (e) { res.status(502).json({ error: String(e.message || e).split('\n')[0] }); }
  });

  // Mode Developer: Load Unpacked dari pilihan folder di browser (array { path, data(base64) })
  app.post('/api/extensions/local-files', (req, res) => {
    const files = req.body && req.body.files;
    if (!Array.isArray(files) || !files.length) {
      return res.status(400).json({ error: 'Tidak ada file yang dipilih.' });
    }
    const tmp = path.join(EXT_DIR, `.tmp-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
    fs.mkdirSync(tmp, { recursive: true });
    const resolvedTmp = path.resolve(tmp);
    try {
      for (const f of files) {
        const rel = String((f && f.path) || '').replace(/\\/g, '/').replace(/^\/+/, '');
        if (!rel || rel.split('/').some((seg) => !seg || seg === '.' || seg === '..')) continue;
        if (rel.startsWith('.git/') || rel.includes('/.git/')) continue;
        const dest = path.resolve(resolvedTmp, rel);
        if (!dest.startsWith(resolvedTmp + path.sep)) continue;
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, Buffer.from(String(f.data || ''), 'base64'));
      }
      res.json(finalizeLocalExt(tmp));
    } catch (e) {
      fs.rmSync(tmp, { recursive: true, force: true });
      res.status(400).json({ error: String(e.message || e).split('\n')[0] });
    }
  });

  // Mode Developer: Upload file .zip atau .crx lokal
  app.post('/api/extensions/local-zip', (req, res) => {
    const raw = String((req.body && req.body.data) || '');
    const b64 = raw.includes(',') ? raw.split(',').pop() : raw;
    if (!b64) return res.status(400).json({ error: 'File arsip kosong.' });
    const tmp = path.join(EXT_DIR, `.tmp-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
    fs.mkdirSync(tmp, { recursive: true });
    try {
      const buf = Buffer.from(b64, 'base64');
      extractCrxOrZip(buf, tmp);
      res.json(finalizeLocalExt(tmp));
    } catch (e) {
      fs.rmSync(tmp, { recursive: true, force: true });
      res.status(400).json({ error: String(e.message || e).split('\n')[0] });
    }
  });

  // Mode Developer: Muat langsung dari path folder lokal di PC (mendukung Reload)
  app.post('/api/extensions/local-path', (req, res) => {
    const rawDir = String((req.body && req.body.dir) || '').trim().replace(/^["']|["']$/g, '');
    if (!rawDir) return res.status(400).json({ error: 'Path folder ekstensi belum diisi.' });
    const src = path.resolve(rawDir);
    if (!fs.existsSync(src) || !fs.statSync(src).isDirectory()) {
      return res.status(400).json({ error: 'Folder tidak ditemukan: ' + src });
    }
    const tmp = path.join(EXT_DIR, `.tmp-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
    try {
      fs.cpSync(src, tmp, {
        recursive: true,
        filter: (s) => path.basename(s) !== '.git',
      });
      res.json(finalizeLocalExt(tmp, { sourcePath: src }));
    } catch (e) {
      fs.rmSync(tmp, { recursive: true, force: true });
      res.status(400).json({ error: String(e.message || e).split('\n')[0] });
    }
  });

  // Mode Developer: Reload ekstensi lokal yang dimuat dari path folder
  app.post('/api/extensions/:id/reload', (req, res) => {
    const { id } = req.params;
    if (!validId(id) || !id.startsWith('local-')) return res.status(400).json({ error: 'Bukan ekstensi lokal.' });
    const sources = loadSources();
    const src = sources[id];
    if (!src || !fs.existsSync(src) || !fs.statSync(src).isDirectory()) {
      return res.status(400).json({ error: 'Folder sumber tidak ditemukan. Muat ulang dari Mode Developer.' });
    }
    const tmp = path.join(EXT_DIR, `.tmp-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
    try {
      fs.cpSync(src, tmp, {
        recursive: true,
        filter: (s) => path.basename(s) !== '.git',
      });
      res.json(finalizeLocalExt(tmp, { sourcePath: src, fixedId: id }));
    } catch (e) {
      fs.rmSync(tmp, { recursive: true, force: true });
      res.status(400).json({ error: String(e.message || e).split('\n')[0] });
    }
  });

  app.delete('/api/extensions/:id', (req, res) => {
    const { id } = req.params;
    if (!validId(id)) return res.status(400).json({ error: 'ID tidak valid' });
    fs.rmSync(extDir(id), { recursive: true, force: true });
    const sources = loadSources();
    if (sources[id]) { delete sources[id]; saveSources(sources); }
    const list = load();
    list.forEach((p) => { if (Array.isArray(p.extensions)) p.extensions = p.extensions.filter((x) => x !== id); });
    save(list);
    res.status(204).end();
  });

  // Pasang / lepas ekstensi untuk banyak profil sekaligus: { ids:[profil], add:[ekstensi], remove:[ekstensi] }
  app.post('/api/profiles/extensions', (req, res) => {
    const b = req.body || {}, list = load();
    const add = (b.add || []).filter(validId), remove = new Set((b.remove || []).filter(validId));
    let n = 0;
    for (const id of b.ids || []) {
      const p = list.find((x) => x.id === id);
      if (!p) continue;
      const set = new Set(p.extensions || []);
      add.forEach((e) => set.add(e));
      remove.forEach((e) => set.delete(e));
      p.extensions = [...set]; n++;
    }
    save(list);
    res.json({ updated: n });
  });

  // --- Backup data ekstensi (folder kode + storage per profil) ---
  // Storage ekstensi (akun/wallet) ada di user-data-dir profil:
  // Local/Sync Extension Settings/<id> dan IndexedDB/chrome-extension_<id>_*.
  // File backup berisi data ini bersifat SANGAT sensitif (wallet/2FA).
  const EXT_BACKUP_MAX = 150 * 1024 * 1024;
  function zipDirB64(dir) {
    const zip = new AdmZip();
    zip.addLocalFolder(dir);
    return zip.toBuffer().toString('base64');
  }
  function collectExtBackup(profiles) {
    let total = 0; const skipped = [];
    const pack = (dir) => {
      try {
        if (!fs.existsSync(dir)) return null;
        const b64 = zipDirB64(dir);
        total += b64.length;
        if (total > EXT_BACKUP_MAX) { skipped.push(path.basename(dir)); return null; }
        return b64;
      } catch (e) { skipped.push(path.basename(dir)); return null; }
    };
    const extensions = {};
    for (const e of installed()) { const b = pack(extDir(e.id)); if (b) extensions[e.id] = b; }
    const storage = {};
    for (const p of profiles || []) {
      if (!p || !/^[\w-]{1,64}$/.test(p.id) || !PROFILES_DIR) continue;
      const base = path.join(PROFILES_DIR, p.id);
      const parts = {};
      for (const sub of ['Local Extension Settings', 'Sync Extension Settings']) {
        for (const root of [path.join(base, 'Default', sub), path.join(base, sub)]) {
          try {
            for (const name of fs.readdirSync(root)) {
              const b = pack(path.join(root, name));
              if (b) parts[`${sub}/${name}`] = b;
            }
          } catch (e) {}
        }
      }
      for (const root of [path.join(base, 'Default', 'IndexedDB'), path.join(base, 'IndexedDB')]) {
        try {
          for (const name of fs.readdirSync(root)) {
            if (!name.startsWith('chrome-extension_')) continue;
            const full = path.join(root, name);
            if (fs.statSync(full).isDirectory()) { const b = pack(full); if (b) parts[`IndexedDB/${name}`] = b; }
          }
        } catch (e) {}
      }
      if (Object.keys(parts).length) storage[p.id] = parts;
    }
    return { extensions, storage, skipped };
  }
  function restoreExtBackup(data, allowedProfileIds) {
    let extCount = 0, storageCount = 0;
    const unpack = (b64, dest) => {
      const resolved = path.resolve(dest);
      fs.rmSync(resolved, { recursive: true, force: true });
      fs.mkdirSync(resolved, { recursive: true });
      const zip = new AdmZip(Buffer.from(String(b64 || ''), 'base64'));
      for (const entry of zip.getEntries()) {
        const rel = entry.entryName.replace(/\\/g, '/');
        if (!rel || rel.split('/').some((seg) => seg === '..')) continue;
        const out = path.resolve(resolved, rel);
        if (!out.startsWith(resolved + path.sep) && out !== resolved) continue;
        if (entry.isDirectory) fs.mkdirSync(out, { recursive: true });
        else { fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, entry.getData()); }
      }
    };
    for (const [id, b64] of Object.entries((data && data.extensions) || {})) {
      if (!validId(id)) continue;
      try { unpack(b64, extDir(id)); extCount++; } catch (e) {}
    }
    for (const [pid, parts] of Object.entries((data && data.storage) || {})) {
      if (!/^[\w-]{1,64}$/.test(pid) || !PROFILES_DIR) continue;
      if (allowedProfileIds && !allowedProfileIds.has(pid)) continue;
      for (const [rel, b64] of Object.entries(parts || {})) {
        const segs = rel.split('/');
        if (segs.length !== 2 || segs.some((x) => !x || x === '.' || x === '..')) continue;
        const dest = segs[0] === 'IndexedDB'
          ? path.join(PROFILES_DIR, pid, 'Default', 'IndexedDB', segs[1])
          : path.join(PROFILES_DIR, pid, 'Default', segs[0], segs[1]);
        try { unpack(b64, dest); storageCount++; } catch (e) {}
      }
    }
    return { extCount, storageCount };
  }

  // Argumen Chromium untuk memuat ekstensi suntik profil (hanya jika tidak
  // headless). TANPA --disable-extensions-except: ekstensi yang dipasang
  // langsung di profil tetap jalan bersama ekstensi suntik dashboard.
  function extensionArgs(profile, profileDir) {
    if (process.env.HEADLESS === '1') return null;
    const dirs = injectDirs(profile, profileDir || (PROFILES_DIR && profile.id ? path.join(PROFILES_DIR, profile.id) : null));
    if (!dirs.length) return null;
    return [`--load-extension=${dirs.join(',')}`];
  }
  // Folder ekstensi suntik profil ini (untuk dimuat lewat CDP
  // Extensions.loadUnpacked di Chrome asli; lihat server.js v112).
  extensionArgs.injectDirs = (profile, profileDir) => {
    if (process.env.HEADLESS === '1') return [];
    return injectDirs(profile, profileDir || (PROFILES_DIR && profile.id ? path.join(PROFILES_DIR, profile.id) : null));
  };
  extensionArgs.collectExtBackup = collectExtBackup;
  extensionArgs.restoreExtBackup = restoreExtBackup;
  return extensionArgs;
};