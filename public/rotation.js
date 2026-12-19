// Mode Rotasi Grup Negara (UI): atur urutan negara, durasi per negara (jam & menit), jeda, putaran, dan banner countdown live.
(() => {
  const style = document.createElement('style');
  style.textContent = `
    #rotBanner { display:none; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; background:color-mix(in srgb,var(--acc) 12%,var(--card)); border:1px solid color-mix(in srgb,var(--acc) 45%,var(--line)); border-radius:12px; padding:11px 16px; margin-bottom:14px; }
    #rotBanner.on { display:flex; }
    #rotBanner .rb-info { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
    #rotBanner .rb-acts { display:flex; gap:6px; align-items:center; flex-wrap:wrap; }
    #rotBanner .rb-acts button { padding:5px 10px; font-size:12px; }
    #dlgRot { width:650px; }
    #rotList { max-height:340px; overflow:auto; border:1px solid var(--line); border-radius:10px; margin:10px 0; }
    .rrow { display:flex; align-items:center; gap:10px; padding:9px 12px; border-bottom:1px solid var(--line); }
    .rrow:last-child { border-bottom:0; }
    .rrow:hover { background:var(--hover); }
    .rrow.off { opacity:.55; }
    .rrow .rord { display:flex; gap:3px; }
    .rrow .rord button { padding:3px 7px; font-size:11px; }
    .rrow .rname { flex:1; min-width:140px; display:flex; align-items:center; gap:8px; font-weight:600; }
    .rrow .rdur { display:flex; align-items:center; gap:5px; font-size:12px; color:var(--mut); }
    .rrow .rdur input { width:62px; text-align:center; padding:5px 6px; }
    .rgrid { display:grid; grid-template-columns:1fr 1fr; gap:12px; margin-top:10px; }
    #rotBtn.active { border-color:var(--ok); color:var(--ok); }
  `;
  document.head.appendChild(style);

  // Tombol di header
  const rotBtn = document.createElement('button');
  rotBtn.className = 'sec';
  rotBtn.id = 'rotBtn';
  rotBtn.title = 'Atur & jalankan rotasi otomatis antar grup negara';
  rotBtn.textContent = '🔄 Rotasi Grup';
  (() => { const b = document.querySelector('#backupBtn'); b.parentNode.insertBefore(rotBtn, b); })();

  // Banner live di atas filter negara
  const banner = document.createElement('div');
  banner.id = 'rotBanner';
  const mainEl = document.querySelector('main');
  mainEl.insertBefore(banner, document.querySelector('#countryBar'));

  // Dialog pengaturan rotasi
  const dlg = document.createElement('dialog');
  dlg.id = 'dlgRot';
  dlg.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
      <h3 style="border:0;margin:0;font-size:16px">🔄 Mode Rotasi Grup Negara</h3>
      <button type="button" class="sec" id="rotClose">✕</button>
    </div>
    <div class="mut">Atur urutan grup negara dan durasi masing-masing. Saat waktu habis, profil di negara aktif otomatis berhenti (cookies disimpan) lalu pindah ke negara berikutnya.</div>
    <div id="rotList"></div>
    <div class="rgrid">
      <label>Jeda antar grup (menit, 0 = langsung pindah)
        <input type="number" id="rotGap" min="0" value="0">
      </label>
      <label>Jumlah putaran (0 = ulangi terus tanpa batas)
        <input type="number" id="rotCycles" min="0" value="0">
      </label>
    </div>
    <div class="note" style="margin-top:10px">💡 Setiap grup akan menjalankan semua profil yang ada di negara tersebut. Urutan bisa diatur dengan tombol <b>↑</b> / <b>↓</b>.</div>
    <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px;flex-wrap:wrap">
      <button type="button" class="bad" id="rotStopBtn" style="display:none;margin-right:auto">■ Stop Rotasi</button>
      <button type="button" class="sec" id="rotCancel">Batal</button>
      <button type="button" class="sec" id="rotSave">Simpan Jadwal</button>
      <button type="button" class="ok" id="rotStart">▶ Mulai Rotasi</button>
    </div>`;
  document.body.appendChild(dlg);

  let rotState = null;
  let draftSteps = [];

  const countByCountry = () => {
    const m = new Map();
    for (const p of profiles) {
      const c = profileCountry(p);
      m.set(c, (m.get(c) || 0) + 1);
    }
    return m;
  };

  function buildDraftFromState() {
    const counts = countByCountry();
    const saved = (rotState && rotState.config && Array.isArray(rotState.config.steps)) ? rotState.config.steps : [];
    const out = [];
    const seen = new Set();
    for (const s of saved) {
      const c = String(s.country ?? '').trim();
      if (seen.has(c)) continue;
      // Tetap tampilkan jika masih ada profilnya atau sudah disimpan user
      if (!counts.has(c) && !c) continue;
      seen.add(c);
      out.push({ country: c, durationMinutes: Math.max(1, Number(s.durationMinutes) || 300), enabled: s.enabled !== false });
    }
    const extra = [...counts.keys()].filter((c) => !seen.has(c)).sort((a, b) => {
      if (!a) return 1;
      if (!b) return -1;
      return countryName(a).localeCompare(countryName(b), 'id');
    });
    for (const c of extra) {
      out.push({ country: c, durationMinutes: 300, enabled: !!c });
    }
    draftSteps = out;
    $('#rotGap').value = (rotState && rotState.config && rotState.config.gapMinutes) || 0;
    $('#rotCycles').value = (rotState && rotState.config && rotState.config.maxCycles) || 0;
  }

  function renderDraft() {
    const counts = countByCountry();
    const box = $('#rotList');
    if (!draftSteps.length) {
      box.innerHTML = '<div class="empty" style="padding:28px">Belum ada grup negara. Buat profil terlebih dahulu di dashboard.</div>';
      return;
    }
    box.innerHTML = draftSteps.map((s, idx) => {
      const hrs = Math.floor(s.durationMinutes / 60);
      const mins = s.durationMinutes % 60;
      const cnt = counts.get(s.country) || 0;
      return `<div class="rrow ${s.enabled ? '' : 'off'}" data-idx="${idx}">
        <input type="checkbox" class="rchk" ${s.enabled ? 'checked' : ''} title="Ikutkan grup ini dalam rotasi">
        <div class="rord">
          <button type="button" class="sec" data-mv="-1" ${idx === 0 ? 'disabled' : ''} title="Naikkan urutan">↑</button>
          <button type="button" class="sec" data-mv="1" ${idx === draftSteps.length - 1 ? 'disabled' : ''} title="Turunkan urutan">↓</button>
        </div>
        <div class="rname">
          <span>${flag(s.country)}</span>
          <span>${esc(countryName(s.country))}</span>
          <span class="cg-badge">${cnt} profil</span>
        </div>
        <div class="rdur">
          <input type="number" class="rhr" min="0" max="999" value="${hrs}"> jam
          <input type="number" class="rmin" min="0" max="59" value="${mins}"> mnt
        </div>
      </div>`;
    }).join('');
  }

  function syncDraftInputs() {
    dlg.querySelectorAll('.rrow').forEach((row) => {
      const idx = Number(row.dataset.idx);
      const s = draftSteps[idx];
      if (!s) return;
      s.enabled = row.querySelector('.rchk').checked;
      const h = Math.max(0, Math.floor(Number(row.querySelector('.rhr').value) || 0));
      const m = Math.max(0, Math.floor(Number(row.querySelector('.rmin').value) || 0));
      s.durationMinutes = Math.max(1, h * 60 + m);
    });
  }

  $('#rotList').addEventListener('change', (e) => {
    const row = e.target.closest('.rrow');
    if (!row) return;
    syncDraftInputs();
    if (e.target.classList.contains('rchk')) row.classList.toggle('off', !e.target.checked);
  });

  $('#rotList').addEventListener('click', (e) => {
    const b = e.target.closest('[data-mv]');
    if (!b) return;
    syncDraftInputs();
    const row = b.closest('.rrow');
    const i = Number(row.dataset.idx), d = Number(b.dataset.mv), j = i + d;
    if (j < 0 || j >= draftSteps.length) return;
    [draftSteps[i], draftSteps[j]] = [draftSteps[j], draftSteps[i]];
    renderDraft();
  });

  function renderBanner() {
    const r = rotState;
    const on = !!(r && r.active);
    rotBtn.classList.toggle('active', on);
    rotBtn.innerHTML = on ? '<span class="dot on" style="margin-right:4px"></span>Rotasi Aktif' : '🔄 Rotasi Grup';
    $('#rotStopBtn').style.display = on ? '' : 'none';
    if (!on) { banner.classList.remove('on'); banner.innerHTML = ''; return; }
    banner.classList.add('on');
    const rem = r.until ? fmtDur(Math.max(0, r.until - Date.now())) : '00:00:00';
    const curLabel = r.currentCountry != null ? `${flag(r.currentCountry)} ${esc(countryName(r.currentCountry))}` : '-';
    const nextLabel = r.nextCountry != null ? `${flag(r.nextCountry)} ${esc(countryName(r.nextCountry))}` : null;
    const cyc = r.maxCycles > 0 ? `Putaran ${r.cycle}/${r.maxCycles}` : `Putaran ${r.cycle}`;
    const phaseTxt = r.busy
      ? '⏳ Sedang berpindah grup…'
      : r.phase === 'gap'
        ? `⏸ Jeda → berikutnya <b>${curLabel}</b> dalam <b id="rotCd">${rem}</b>`
        : `▶ Sedang jalan: <b>${curLabel}</b> (${r.currentIndex + 1}/${r.totalSteps}) · ${nextLabel ? `pindah ke <b>${nextLabel}</b>` : 'selesai'} dalam <b id="rotCd">${rem}</b>`;
    banner.innerHTML = `
      <div class="rb-info">
        <span class="dot ${r.phase === 'gap' || r.busy ? 'wait' : 'on'}"></span>
        <span>${phaseTxt}</span>
        <span class="cg-badge">${cyc}</span>
        ${r.lastError ? `<span class="mut" style="color:var(--warn)" title="${esc(r.lastError)}">⚠ sebagian profil gagal start</span>` : ''}
      </div>
      <div class="rb-acts">
        <button type="button" class="sec" id="rbNext" ${r.busy ? 'disabled' : ''}>⏭ Pindah sekarang</button>
        <button type="button" class="sec" id="rbCfg">⚙ Atur</button>
        <button type="button" class="bad" id="rbStop">■ Stop Rotasi</button>
      </div>`;
  }

  banner.addEventListener('click', async (e) => {
    const id = e.target.id;
    if (id === 'rbCfg') { openRotDlg(); return; }
    if (id === 'rbNext') {
      try { await api('/api/rotation/next', 'POST'); toast('⏭ Berpindah ke grup negara berikutnya…'); await loadRot(); refresh(); }
      catch (err) { alert(err.message); }
    } else if (id === 'rbStop') {
      if (!await askConfirm('Hentikan mode rotasi dan tutup profil yang sedang berjalan?')) return;
      try { rotState = await api('/api/rotation/stop', 'POST', { stopProfiles: true }); renderBanner(); refresh(); toast('■ Rotasi dihentikan.'); }
      catch (err) { alert(err.message); }
    }
  });

  async function loadRot() {
    try { rotState = await api('/api/rotation'); renderBanner(); } catch (e) {}
  }

  async function openRotDlg() {
    await loadRot();
    buildDraftFromState();
    renderDraft();
    dlg.showModal();
  }

  rotBtn.onclick = openRotDlg;
  $('#rotClose').onclick = () => dlg.close();
  $('#rotCancel').onclick = () => dlg.close();

  $('#rotSave').onclick = async () => {
    syncDraftInputs();
    try {
      rotState = await api('/api/rotation', 'PUT', {
        steps: draftSteps,
        gapMinutes: Number($('#rotGap').value) || 0,
        maxCycles: Number($('#rotCycles').value) || 0,
      });
      toast('✅ Jadwal rotasi disimpan.');
      dlg.close();
      renderBanner();
    } catch (err) { alert(err.message); }
  };

  $('#rotStart').onclick = async () => {
    syncDraftInputs();
    try {
      rotState = await api('/api/rotation/start', 'POST', {
        steps: draftSteps,
        gapMinutes: Number($('#rotGap').value) || 0,
        maxCycles: Number($('#rotCycles').value) || 0,
      });
      dlg.close();
      renderBanner();
      toast('▶ Mode rotasi grup dimulai!');
      setTimeout(refresh, 1200);
    } catch (err) { alert(err.message); }
  };

  $('#rotStopBtn').onclick = async () => {
    if (!await askConfirm('Hentikan mode rotasi dan tutup profil yang sedang berjalan?')) return;
    try {
      rotState = await api('/api/rotation/stop', 'POST', { stopProfiles: true });
      dlg.close();
      renderBanner();
      refresh();
      toast('■ Rotasi dihentikan.');
    } catch (err) { alert(err.message); }
  };

  loadRot();
  setInterval(loadRot, 4000);
  setInterval(() => {
    const cd = document.getElementById('rotCd');
    if (cd && rotState && rotState.active && rotState.until) {
      cd.textContent = fmtDur(Math.max(0, rotState.until - Date.now()));
    }
  }, 1000);
})();
