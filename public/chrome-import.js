// UI Import Profil Google Chrome bawaan PC ke Profile Manager
(() => {
  const style = document.createElement('style');
  style.textContent = `
    #dlgChromeImp { width:720px; max-width:95vw; }
    #dlgChromeImp .ci-bar { display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin-top:10px; }
    #dlgChromeImp .ci-bar input { flex:1; min-width:180px; }
    #dlgChromeImp .ci-warn { margin-top:10px; padding:9px 12px; border-radius:8px; background:rgba(245,158,11,.15); border:1px solid rgba(245,158,11,.45); font-size:12px; color:var(--txt); display:none; }
    #dlgChromeImp .ci-warn.on { display:block; }
    #dlgChromeImp .ci-list { margin-top:10px; max-height:360px; overflow:auto; border:1px solid var(--line); border-radius:10px; }
    #dlgChromeImp .ci-row { display:flex; align-items:center; gap:10px; padding:9px 12px; border-bottom:1px solid var(--line); cursor:pointer; }
    #dlgChromeImp .ci-row:last-child { border-bottom:0; }
    #dlgChromeImp .ci-row:hover { background:var(--hover); }
    #dlgChromeImp .ci-row input[type=checkbox] { width:auto; margin:0; cursor:pointer; }
    #dlgChromeImp .ci-av { width:30px; height:30px; border-radius:50%; flex:none; display:grid; place-items:center; color:#fff; font-weight:700; font-size:12px; }
    #dlgChromeImp .ci-info { flex:1; min-width:0; }
    #dlgChromeImp .ci-info b { display:block; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    #dlgChromeImp .ci-tag { font-size:11px; padding:2px 6px; border-radius:5px; background:var(--hover); border:1px solid var(--line); color:var(--mut); white-space:nowrap; }
    #dlgChromeImp .ci-tag.lock { border-color:rgba(245,158,11,.6); color:#f59e0b; }
    #dlgChromeImp .ci-foot { display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap; margin-top:12px; }
  `;
  document.head.appendChild(style);

  // Tombol di header (di samping tombol Ekstensi)
  const btn = document.createElement('button');
  btn.className = 'sec';
  btn.id = 'chromeImpBtn';
  btn.textContent = '📥 Import Chrome';
  const refBtn = document.querySelector('#extBtn') || document.querySelector('#backupBtn');
  refBtn.parentNode.insertBefore(btn, refBtn);

  const dlg = document.createElement('dialog');
  dlg.id = 'dlgChromeImp';
  dlg.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:10px">
      <h3 style="border:0;margin:0;font-size:16px">📥 Import Profil Chrome PC</h3>
      <button class="sec" id="ciClose" type="button">✕</button>
    </div>
    <div class="mut" id="ciDir" style="margin-top:4px;font-size:12px;word-break:break-all"></div>
    <div class="ci-warn" id="ciWarn">⚠️ <b>Google Chrome masih terbuka!</b> Tutup semua jendela Google Chrome bawaan terlebih dahulu lalu klik <b>Refresh</b> sebelum mengimpor, agar file Cookies &amp; akun Google tidak terkunci.</div>
    <div class="ci-bar">
      <input id="ciQ" placeholder="Cari nama profil atau email…">
      <input id="ciCountry" placeholder="Grup/Negara (opsional, mis. Indonesia)" style="max-width:210px">
      <button class="sec" id="ciAll" type="button">Pilih Semua</button>
      <button class="sec" id="ciNone" type="button">Batal</button>
      <button class="sec" id="ciRef" type="button">↻ Refresh</button>
    </div>
    <div class="ci-list" id="ciList"></div>
    <div class="ci-foot">
      <span class="mut" id="ciStat" style="font-size:12px">0 profil dipilih</span>
      <div style="display:flex;gap:8px">
        <button class="sec" id="ciCancel" type="button">Tutup</button>
        <button class="ok" id="ciGo" type="button">Import Terpilih</button>
      </div>
    </div>
    <div class="note" style="margin-top:10px">Profil hasil import otomatis memakai browser <b>Chrome</b> asli (tanpa ekstensi) agar akun Google &amp; cookies bawaan Windows langsung terbaca.</div>
  `;
  document.body.appendChild(dlg);

  let items = [];
  const chosen = new Set();
  const hue3 = (s) => { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };

  function updateStat() {
    $('#ciStat').textContent = `${chosen.size} profil dipilih dari ${items.length} profil Chrome`;
    $('#ciGo').disabled = chosen.size === 0;
  }

  function render() {
    const q = $('#ciQ').value.trim().toLowerCase();
    const rows = items.filter((p) => !q || p.name.toLowerCase().includes(q) || p.email.toLowerCase().includes(q) || p.dir.toLowerCase().includes(q));
    if (!rows.length) {
      $('#ciList').innerHTML = `<div class="empty">${items.length ? 'Tidak ada profil cocok.' : 'Tidak ada profil Google Chrome ditemukan di PC ini.'}</div>`;
      updateStat();
      return;
    }
    $('#ciList').innerHTML = rows.map((p) => `
      <label class="ci-row">
        <input type="checkbox" data-cdir="${esc(p.dir)}" ${chosen.has(p.dir) ? 'checked' : ''}>
        <span class="ci-av" style="background:hsl(${hue3(p.name)} 55% 42%)">${esc(p.name.slice(0, 2).toUpperCase())}</span>
        <div class="ci-info">
          <b>${esc(p.name)}</b>
          <span class="mut">${esc(p.email || p.gaiaName || 'Tanpa email sync')}</span>
        </div>
        <span class="ci-tag">${esc(p.dir)}</span>
        ${p.cookiesLocked ? '<span class="ci-tag lock">🔒 Terkunci</span>' : (p.hasCookies ? '<span class="ci-tag">🍪 Ada</span>' : '')}
      </label>
    `).join('');
    updateStat();
  }

  async function loadChrome() {
    $('#ciList').innerHTML = '<div class="empty">Membaca profil Chrome di PC…</div>';
    try {
      const data = await api('/api/chrome-profiles');
      items = data.profiles || [];
      $('#ciDir').textContent = data.found ? `Sumber: ${data.userDataDir}` : `Folder Chrome tidak ditemukan (${data.userDataDir})`;
      $('#ciWarn').classList.toggle('on', items.some((p) => p.cookiesLocked));
      chosen.clear();
      render();
    } catch (e) {
      $('#ciList').innerHTML = `<div class="empty">Gagal membaca profil Chrome: ${esc(e.message)}</div>`;
    }
  }

  $('#ciList').addEventListener('change', (ev) => {
    const cb = ev.target.closest('[data-cdir]');
    if (!cb) return;
    if (cb.checked) chosen.add(cb.dataset.cdir); else chosen.delete(cb.dataset.cdir);
    updateStat();
  });

  $('#ciQ').oninput = render;
  $('#ciRef').onclick = loadChrome;
  $('#ciAll').onclick = () => { items.forEach((p) => chosen.add(p.dir)); render(); };
  $('#ciNone').onclick = () => { chosen.clear(); render(); };
  $('#ciClose').onclick = () => dlg.close();
  $('#ciCancel').onclick = () => dlg.close();

  $('#ciGo').onclick = async () => {
    const dirs = [...chosen];
    if (!dirs.length) return;
    const go = $('#ciGo');
    go.disabled = true;
    go.textContent = `Mengimpor ${dirs.length} profil…`;
    $('#ciStat').textContent = 'Sedang menyalin data profil Chrome, mohon tunggu…';
    try {
      const country = $('#ciCountry').value.trim();
      const r = await api('/api/chrome-profiles/import', 'POST', { dirs, country });
      await refresh();
      let msg = `${r.imported.length} profil Chrome berhasil diimpor.`;
      if (r.errors && r.errors.length) {
        msg += `\n\n⚠ ${r.errors.length} gagal:\n` + r.errors.map((e) => `- ${e.name || e.dir}: ${e.error}`).join('\n');
      }
      alert(msg);
      if (r.imported.length && (!r.errors || !r.errors.length)) dlg.close();
      else await loadChrome();
    } catch (e) {
      alert('Gagal import: ' + e.message);
    } finally {
      go.disabled = false;
      go.textContent = 'Import Terpilih';
      updateStat();
    }
  };

  btn.onclick = () => {
    $('#ciQ').value = '';
    $('#ciCountry').value = (typeof activeCountry === 'string' && activeCountry !== 'ALL') ? activeCountry : '';
    dlg.showModal();
    loadChrome();
  };
})();
