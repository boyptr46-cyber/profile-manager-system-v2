// Auto-updater dari GitHub (boyptr46-cyber/profile-manager-system-v2 branch main).
// Dipanggil oleh run.bat sebelum menjalankan server.
// RENOVASI v2: update TIDAK lagi diterapkan otomatis. Bila ada versi baru, updater
// meminta konfirmasi eksplisit di konsol (ketik "y"). Sebelum menerapkan, versi lama
// dibackup ke data/update-backup/<timestamp>/ (simpan 3 terakhir) dan bisa dikembalikan
// dengan:  node update.js --rollback
// Folder data/ (profil & cookies) dan node_modules/ TIDAK pernah disentuh.
// Otomatisasi tanpa prompt: set PM_UPDATE=1 untuk selalu setuju, PM_UPDATE=0/SKIP_UPDATE=1 untuk selalu lewati.
const fs = require('fs');
const path = require('path');
const os = require('os');
const readline = require('readline');
const { execSync, spawnSync, spawn } = require('child_process');

const REPO = 'boyptr46-cyber/profile-manager-system-v2';
const BRANCH = 'main';
const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const SHA_FILE = path.join(DATA_DIR, '.last_commit');
const PREV_SHA_FILE = path.join(DATA_DIR, '.prev_commit');
const BACKUP_ROOT = path.join(DATA_DIR, 'update-backup');
const BACKUP_KEEP = 3;
const SKIP_TOP = new Set(['data', 'node_modules', '.git', 'run.bat', '.node']);

function readText(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch (e) { return ''; }
}

function stopOldServer() {
  if (process.platform !== 'win32') return;
  try {
    spawnSync('powershell', [
      '-NoProfile', '-Command',
      `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*${path.join(ROOT, 'server.js').replace(/'/g, "''")}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
    ], { stdio: 'ignore', timeout: 8000 });
  } catch (e) {}
}

function hasGit() {
  if (!fs.existsSync(path.join(ROOT, '.git'))) return false;
  try { execSync('git --version', { stdio: 'ignore' }); return true; } catch (e) { return false; }
}

function copyTree(src, dst, isRoot) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (isRoot && SKIP_TOP.has(ent.name)) continue;
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isSymbolicLink()) continue; // jangan ikuti symlink (siklus/bocor keluar folder)
    if (ent.isDirectory()) copyTree(s, d, false);
    else fs.copyFileSync(s, d);
  }
}

// Minta konfirmasi eksplisit sebelum menerapkan update.
async function confirmUpdate(latestSha) {
  if (process.env.PM_UPDATE === '1') return true;
  if (process.env.PM_UPDATE === '0') return false;
  if (!process.stdin.isTTY) {
    console.log('[Update] Ada versi baru, tapi konsol tidak interaktif: update dilewati. Jalankan run.bat manual untuk konfirmasi, atau set PM_UPDATE=1.');
    return false;
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise((resolve) => rl.question(
      `[Update] Versi baru tersedia (${latestSha.slice(0, 7)}). Terapkan sekarang? Versi lama dibackup dulu. [y/N] `, resolve));
    return /^y(es)?$/i.test(String(answer).trim());
  } finally { rl.close(); }
}

// Backup file aplikasi saat ini (tanpa data/ & node_modules/) sebelum ditimpa update.
function backupCurrentVersion() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dst = path.join(BACKUP_ROOT, stamp);
  copyTree(ROOT, dst, true);
  const runBat = path.join(ROOT, 'run.bat');
  if (fs.existsSync(runBat)) fs.copyFileSync(runBat, path.join(dst, 'run.bat'));
  const sha = readText(SHA_FILE).trim();
  if (sha) fs.writeFileSync(path.join(dst, '.commit'), sha + '\n');
  const dirs = fs.readdirSync(BACKUP_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory()).map((d) => d.name).sort();
  for (const d of dirs.slice(0, Math.max(0, dirs.length - BACKUP_KEEP))) {
    fs.rmSync(path.join(BACKUP_ROOT, d), { recursive: true, force: true });
  }
  console.log(`[Update] Versi lama dibackup ke data/update-backup/${stamp} (rollback: node update.js --rollback).`);
  return dst;
}

function rollback() {
  if (hasGit() && fs.existsSync(PREV_SHA_FILE)) {
    const prev = readText(PREV_SHA_FILE).trim();
    if (/^[0-9a-f]{7,40}$/i.test(prev)) {
      stopOldServer();
      spawnSync('git', ['reset', '--hard', prev], { cwd: ROOT, stdio: 'inherit', timeout: 20000 });
      fs.writeFileSync(SHA_FILE, prev + '\n');
      console.log(`[Rollback] Kembali ke commit ${prev.slice(0, 7)}.`);
      return 0;
    }
  }
  let dirs = [];
  try {
    dirs = fs.readdirSync(BACKUP_ROOT, { withFileTypes: true })
      .filter((d) => d.isDirectory()).map((d) => d.name).sort();
  } catch (e) {}
  if (!dirs.length) {
    console.log('[Rollback] Tidak ada backup versi sebelumnya di data/update-backup/.');
    return 1;
  }
  const src = path.join(BACKUP_ROOT, dirs[dirs.length - 1]);
  stopOldServer();
  copyTree(src, ROOT, true);
  const runBat = path.join(src, 'run.bat');
  if (fs.existsSync(runBat)) fs.copyFileSync(runBat, path.join(ROOT, 'run.bat'));
  const sha = readText(path.join(src, '.commit')).trim();
  if (sha) fs.writeFileSync(SHA_FILE, sha + '\n'); else fs.rmSync(SHA_FILE, { force: true });
  console.log(`[Rollback] Versi dari backup ${dirs[dirs.length - 1]} dipulihkan. Folder data/ tidak disentuh.`);
  return 0;
}

async function updateViaZip() {
  const apiUrl = `https://api.github.com/repos/${REPO}/commits/${BRANCH}`;
  const r = await fetch(apiUrl, {
    headers: { 'User-Agent': 'profile-manager-updater', Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new Error(`GitHub API HTTP ${r.status}`);
  const info = await r.json();
  const latestSha = String(info.sha || '').trim();
  if (!latestSha) throw new Error('Commit SHA tidak ditemukan');

  fs.mkdirSync(DATA_DIR, { recursive: true });
  const localSha = readText(SHA_FILE).trim();
  if (localSha === latestSha) {
    console.log(`[Update] Sudah versi terbaru (${latestSha.slice(0, 7)}).`);
    return 0;
  }
  if (!(await confirmUpdate(latestSha))) {
    console.log('[Update] Update dibatalkan, lanjutkan dengan versi lokal.');
    return 0;
  }

  console.log(`[Update] Mengunduh pembaruan terbaru (${latestSha.slice(0, 7)})...`);
  if (!/^[0-9a-f]{40}$/i.test(latestSha)) throw new Error('Commit SHA tidak valid');
  const zipUrl = `https://github.com/${REPO}/archive/${latestSha}.zip`;
  const zr = await fetch(zipUrl, {
    headers: { 'User-Agent': 'profile-manager-updater' },
    signal: AbortSignal.timeout(30000),
  });
  if (!zr.ok) throw new Error(`Gagal mengunduh arsip (HTTP ${zr.status})`);
  const buf = Buffer.from(await zr.arrayBuffer());

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-upd-'));
  try {
    const zipPath = path.join(tmp, 'repo.zip');
    const extDir = path.join(tmp, 'extract');
    fs.writeFileSync(zipPath, buf);

    let extracted = false;
    try {
      const AdmZip = require('adm-zip');
      new AdmZip(zipPath).extractAllTo(extDir, true);
      extracted = true;
    } catch (e) {}

    if (!extracted) {
      if (process.platform === 'win32') {
        execSync(`powershell -NoProfile -Command "Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${extDir}' -Force"`, { stdio: 'ignore' });
      } else {
        execSync(`unzip -q "${zipPath}" -d "${extDir}"`, { stdio: 'ignore' });
      }
    }

    const dirs = fs.readdirSync(extDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    if (!dirs.length) throw new Error('Folder arsip kosong');
    const srcRoot = path.join(extDir, dirs[0].name);

    const oldPkg = readText(path.join(ROOT, 'package.json'));
    backupCurrentVersion();
    stopOldServer();
    copyTree(srcRoot, ROOT, true);
    fs.writeFileSync(SHA_FILE, latestSha + '\n');
    const newPkg = readText(path.join(ROOT, 'package.json'));

    console.log(`[Update] Berhasil diperbarui ke ${latestSha.slice(0, 7)}.`);
    return oldPkg !== newPkg ? 10 : 0;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function main() {
  if (process.argv.includes('--rollback')) return rollback();
  if (process.env.SKIP_UPDATE === '1') return 0;

  if (hasGit()) {
    try {
      execSync(`git fetch origin ${BRANCH}`, { cwd: ROOT, stdio: 'ignore', timeout: 10000 });
      const head = execSync('git rev-parse HEAD', { cwd: ROOT, encoding: 'utf8' }).trim();
      const remote = execSync(`git rev-parse origin/${BRANCH}`, { cwd: ROOT, encoding: 'utf8' }).trim();
      if (head === remote) {
        console.log(`[Update] Sudah versi terbaru (${head.slice(0, 7)}).`);
        return 0;
      }
      // Hanya update bila remote benar-benar di depan lokal (fast-forward).
      try { execSync(`git merge-base --is-ancestor ${head} ${remote}`, { cwd: ROOT, stdio: 'ignore', timeout: 10000 }); }
      catch (e) {
        console.log('[Update] Versi lokal lebih baru/berbeda dari GitHub; update dilewati agar tidak mundur.');
        return 0;
      }
      if (!(await confirmUpdate(remote))) {
        console.log('[Update] Update dibatalkan, lanjutkan dengan versi lokal.');
        return 0;
      }
      console.log(`[Update] Menarik pembaruan (${remote.slice(0, 7)})...`);
      const oldPkg = readText(path.join(ROOT, 'package.json'));
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(PREV_SHA_FILE, head + '\n');
      backupCurrentVersion();
      stopOldServer();
      execSync(`git pull --ff-only origin ${BRANCH}`, { cwd: ROOT, stdio: 'inherit', timeout: 20000 });
      fs.writeFileSync(SHA_FILE, remote + '\n');
      const newPkg = readText(path.join(ROOT, 'package.json'));
      console.log(`[Update] Berhasil diperbarui ke ${remote.slice(0, 7)}. Rollback: node update.js --rollback`);
      return oldPkg !== newPkg ? 10 : 0;
    } catch (e) {
      console.log('[Update] Lewati git pull (offline/lokal diubah), lanjutkan dengan versi lokal.');
      return 0;
    }
  }

  try {
    return await updateViaZip();
  } catch (e) {
    console.log(`[Update] Lewati update (${String(e.message || e).split('\n')[0]}), lanjutkan dengan versi lokal.`);
    return 0;
  }
}

// Mode dashboard (--dashboard-restart): dipanggil server lama (detached)
// setelah user konfirmasi update di UI. Tunggu server lama keluar, terapkan
// update (PM_UPDATE=1 dari server = konfirmasi user di UI), npm install bila
// package.json berubah (kode 10), lalu nyalakan server baru tersembunyi —
// server baru membuka dashboard + profil yang tadi berjalan lagi.
async function dashboardRestart() {
  console.log('[Update] Helper dashboard-restart mulai, menunggu server lama keluar...');
  // Tunggu port dashboard bebas (server lama benar-benar keluar) maks 20
  // detik; dulu jeda tetap 2,5 detik bisa kalah cepat dari penutupan
  // profil, lalu file ditimpa saat server lama masih jalan.
  const net = require('net');
  const port = Number(process.env.PORT || 3000);
  let portBusy = true;
  for (let i = 0; i < 40; i++) {
    portBusy = await new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1');
      s.once('connect', () => { s.destroy(); resolve(true); });
      s.once('error', () => resolve(false));
    });
    if (!portBusy) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  if (portBusy) {
    console.log('[Update] Server lama masih jalan (port belum bebas); update dibatalkan agar file tidak ditimpa saat server aktif. Tutup aplikasi lalu coba lagi.');
    return 1;
  }
  let code = 0;
  try { code = await main(); } catch (e) { console.log('[Update] ' + e.message); }
  if (code === 10) {
    try {
      const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      console.log('[Update] package.json berubah, npm install...');
      const r = spawnSync(npmCmd, ['install', '--no-audit', '--no-fund'], { cwd: ROOT, stdio: 'inherit', timeout: 300000, shell: process.platform === 'win32' });
      if (r.error || r.status !== 0) console.log('[Update] npm install TIDAK berhasil (status ' + (r.status ?? r.error.message) + '); server tetap dinyalakan, cek log bila gagal start.');
    } catch (e) { console.log('[Update] npm install gagal: ' + e.message); }
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const logFd = fs.openSync(path.join(DATA_DIR, 'server.log'), 'a');
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT, detached: true, stdio: ['ignore', logFd, logFd], env: process.env,
  });
  child.unref();
  console.log('[Update] Server baru dinyalakan.');
  return 0;
}

if (process.argv.includes('--dashboard-restart')) {
  dashboardRestart().then((code) => process.exit(code || 0));
} else {
  main().then((code) => process.exit(code || 0));
}
