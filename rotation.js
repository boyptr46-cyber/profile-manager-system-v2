// Mode Rotasi Grup Negara: jalankan profil per negara sesuai durasi masing-masing, lalu otomatis pindah ke negara berikutnya.
const fs = require('fs');
const path = require('path');

module.exports = function initRotation({ app, load, launch, running, timers, saveCookiesNow, DATA_DIR, normCountry, startProfile, stopProfile }) {
  const ROT_FILE = path.join(DATA_DIR, 'rotation.json');

  const nc = typeof normCountry === 'function' ? normCountry : (v) => String(v || '').trim().toUpperCase();
  const profileCountry = (p) => nc(p.country || (p.lastCheck && p.lastCheck.ok && p.lastCheck.country) || (p.lastGeo && p.lastGeo.country) || '');

  function loadConfig() {
    try {
      const raw = JSON.parse(fs.readFileSync(ROT_FILE, 'utf8'));
      return {
        steps: Array.isArray(raw.steps) ? raw.steps : [],
        gapMinutes: Math.max(0, Number(raw.gapMinutes) || 0),
        maxCycles: Math.max(0, Math.floor(Number(raw.maxCycles) || 0)),
      };
    } catch (e) {
      return { steps: [], gapMinutes: 0, maxCycles: 0 };
    }
  }

  function saveConfig(cfg) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(ROT_FILE, JSON.stringify(cfg, null, 2));
  }

  function normSteps(rawSteps) {
    if (!Array.isArray(rawSteps)) return [];
    const seen = new Set();
    const out = [];
    for (const s of rawSteps) {
      if (!s || typeof s !== 'object') continue;
      const country = nc(s.country);
      if (seen.has(country)) continue;
      seen.add(country);
      const dm = Math.max(1, Math.round(Number(s.durationMinutes) || 0));
      out.push({ country, durationMinutes: dm, enabled: s.enabled !== false });
    }
    return out;
  }

  const state = {
    active: false,
    phase: 'idle', // 'idle' | 'running' | 'gap'
    steps: [], // only enabled steps for active run
    currentIndex: 0,
    cycle: 1,
    maxCycles: 0,
    gapMinutes: 0,
    startedAt: null,
    until: null,
    busy: false,
    lastError: '',
    runToken: 0,
  };

  async function stopProfileList(ids) {
    for (const id of ids) {
      timers.delete(id);
      if (stopProfile) { await stopProfile(id).catch(() => {}); continue; }
      const ctx = running.get(id);
      if (ctx) {
        await saveCookiesNow(id).catch(() => {});
        await ctx.close().catch(() => {});
        running.delete(id);
      }
    }
  }

  async function stopAllRunning() {
    await stopProfileList([...running.keys()]);
  }

  async function startGroup(country, token) {
    const list = load();
    const targets = list.filter((p) => profileCountry(p) === country);
    let started = 0;
    const errs = [];
    for (const p of targets) {
      if (!state.active || state.runToken !== token) break;
      timers.delete(p.id); // rotasi mengambil alih jadwal hidup/mati profil
      if (running.has(p.id)) { started++; continue; }
      try {
        if (startProfile) await startProfile(p); else await launch(p);
        started++;
      } catch (e) {
        const msg = String(e.message || e).split('\n')[0];
        console.error(`[rotasi] gagal start "${p.name}":`, msg);
        errs.push(`${p.name}: ${msg}`);
      }
      if (targets.length > 1) await new Promise((r) => setTimeout(r, 700));
    }
    state.lastError = errs.length ? errs.slice(0, 3).join(' | ') : '';
    return { total: targets.length, started };
  }

  async function enterStep(index, cycle, token) {
    const step = state.steps[index];
    if (!step || !state.active || state.runToken !== token) return;
    state.currentIndex = index;
    state.cycle = cycle;
    state.phase = 'running';
    state.startedAt = Date.now();
    state.until = Date.now() + step.durationMinutes * 60000;
    await stopAllRunning();
    if (!state.active || state.runToken !== token) return;
    await startGroup(step.country, token);
  }

  async function advance(forceImmediate = false) {
    if (!state.active || state.busy) return;
    const token = state.runToken;
    state.busy = true;
    try {
      if (state.phase === 'running') {
        await stopAllRunning();
        if (!state.active || state.runToken !== token) return;
        let nextIdx = state.currentIndex + 1;
        let nextCycle = state.cycle;
        if (nextIdx >= state.steps.length) {
          if (state.maxCycles > 0 && state.cycle >= state.maxCycles) {
            state.active = false;
            state.phase = 'idle';
            state.until = null;
            state.startedAt = null;
            return;
          }
          nextIdx = 0;
          nextCycle = state.cycle + 1;
        }
        if (!forceImmediate && state.gapMinutes > 0) {
          state.currentIndex = nextIdx;
          state.cycle = nextCycle;
          state.phase = 'gap';
          state.startedAt = Date.now();
          state.until = Date.now() + state.gapMinutes * 60000;
        } else {
          await enterStep(nextIdx, nextCycle, token);
        }
      } else if (state.phase === 'gap') {
        await enterStep(state.currentIndex, state.cycle, token);
      }
    } finally {
      state.busy = false;
    }
  }

  setInterval(() => {
    if (!state.active || state.busy || !state.until) return;
    if (Date.now() >= state.until) {
      advance(false).catch((e) => console.error('[rotasi]', e.message));
    }
  }, 3000);

  function statusPayload() {
    const cfg = loadConfig();
    const cur = state.active && state.steps[state.currentIndex] ? state.steps[state.currentIndex] : null;
    let next = null;
    if (state.active && state.steps.length) {
      if (state.phase === 'gap') {
        next = cur;
      } else {
        const ni = state.currentIndex + 1;
        if (ni < state.steps.length) next = state.steps[ni];
        else if (state.maxCycles === 0 || state.cycle < state.maxCycles) next = state.steps[0];
      }
    }
    return {
      config: cfg,
      active: state.active,
      phase: state.phase,
      busy: state.busy,
      currentIndex: state.currentIndex,
      currentCountry: cur ? cur.country : null,
      currentDurationMinutes: cur ? cur.durationMinutes : null,
      nextCountry: next ? next.country : null,
      cycle: state.cycle,
      maxCycles: state.maxCycles,
      gapMinutes: state.gapMinutes,
      totalSteps: state.steps.length,
      startedAt: state.startedAt,
      until: state.until,
      lastError: state.lastError,
      steps: state.steps,
    };
  }

  app.get('/api/rotation', (req, res) => res.json(statusPayload()));

  app.put('/api/rotation', (req, res) => {
    const body = req.body || {};
    const cfg = {
      steps: normSteps(body.steps),
      gapMinutes: Math.max(0, Math.round(Number(body.gapMinutes) || 0)),
      maxCycles: Math.max(0, Math.floor(Number(body.maxCycles) || 0)),
    };
    saveConfig(cfg);
    res.json(statusPayload());
  });

  app.post('/api/rotation/start', async (req, res) => {
    const body = req.body || {};
    let cfg = loadConfig();
    if (Array.isArray(body.steps)) {
      cfg = {
        steps: normSteps(body.steps),
        gapMinutes: Math.max(0, Math.round(Number(body.gapMinutes ?? cfg.gapMinutes) || 0)),
        maxCycles: Math.max(0, Math.floor(Number(body.maxCycles ?? cfg.maxCycles) || 0)),
      };
      saveConfig(cfg);
    }
    const enabled = cfg.steps.filter((s) => s.enabled !== false);
    if (!enabled.length) return res.status(400).json({ error: 'Pilih minimal 1 grup negara untuk dirotasi' });

    const allProfiles = load();
    const withProfiles = enabled.filter((s) => allProfiles.some((p) => profileCountry(p) === s.country));
    if (!withProfiles.length) return res.status(400).json({ error: 'Tidak ada profil di grup negara yang dipilih' });

    const startIndex = Math.max(0, Math.min(withProfiles.length - 1, Math.floor(Number(body.startIndex) || 0)));
    state.runToken++;
    const token = state.runToken;
    state.active = true;
    state.steps = withProfiles;
    state.maxCycles = cfg.maxCycles;
    state.gapMinutes = cfg.gapMinutes;
    state.lastError = '';
    state.busy = true;

    // Jalankan grup pertama di latar belakang agar respons API langsung cepat
    res.json(statusPayload());
    enterStep(startIndex, 1, token)
      .catch((e) => { state.lastError = String(e.message || e); })
      .finally(() => { if (state.runToken === token) state.busy = false; });
  });

  app.post('/api/rotation/next', async (req, res) => {
    if (!state.active) return res.status(400).json({ error: 'Rotasi belum berjalan' });
    if (state.busy) return res.status(409).json({ error: 'Rotasi sedang berpindah grup, tunggu sebentar' });
    res.json({ ok: true });
    advance(true).catch((e) => { state.lastError = String(e.message || e); });
  });

  app.post('/api/rotation/stop', async (req, res) => {
    const stopProfiles = req.body && req.body.stopProfiles === false ? false : true;
    cancel();
    if (stopProfiles) await stopAllRunning();
    res.json(statusPayload());
  });

  // Batalkan jadwal rotasi tanpa menutup profil (Stop Semua di server
  // utama yang menutup semua profil secara paksa/paralel sesudahnya,
  // jadi rotasi tidak boleh menyalakan grup berikutnya lagi).
  function cancel() {
    const wasActive = state.active;
    state.runToken++;
    state.active = false;
    state.phase = 'idle';
    state.until = null;
    state.startedAt = null;
    state.busy = false;
    return wasActive;
  }
  return { cancel };
};
