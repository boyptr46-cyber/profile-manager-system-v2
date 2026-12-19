// Fitur ekstensi (UI): dialog katalog + terpasang, pasang per-profil / massal, hapus.
(() => {
  const style = document.createElement('style');
  style.textContent = `
    #dlgExt { width:900px; }
    #dlgExt .cols { display:grid; grid-template-columns:1fr 1fr; gap:18px; margin-top:12px; }
    #dlgExt .col h4 { margin:0 0 8px; font-size:12px; color:var(--mut); text-transform:uppercase; letter-spacing:.05em; }
    #dlgExt .list { max-height:380px; overflow:auto; border:1px solid var(--line); border-radius:10px; }
    .xrow { display:flex; align-items:center; gap:10px; padding:8px 10px; border-bottom:1px solid var(--line); }
    .xrow:last-child { border-bottom:0; }
    .xrow:hover { background:var(--hover); }
    .xic { width:28px; height:28px; border-radius:7px; flex:none; display:grid; place-items:center; color:#fff; font-weight:700; font-size:12px; object-fit:cover; }
    .xnm { flex:1; min-width:0; } .xnm b { display:block; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .xrow.wrap { flex-wrap:wrap; }
    .xbtns { display:flex; gap:4px; flex-wrap:wrap; flex-basis:100%; }
    html[data-theme] { color-scheme:dark; } html[data-theme="light"] { color-scheme:light; }
    .xbtns button { padding:4px 8px; font-size:11px; }
    #profExt label { flex-direction:row; align-items:center; gap:8px; color:var(--txt); font-size:13px; }
    .dev-tog { display:inline-flex; align-items:center; gap:6px; font-size:12px; color:var(--mut); cursor:pointer; user-select:none; margin-right:10px; }
    .dev-tog input { width:auto; margin:0; accent-color:var(--acc); cursor:pointer; }
    #xDevBar { display:none; margin-top:10px; padding:10px 12px; border:1px dashed var(--acc); border-radius:10px; background:var(--hover); }
    #xDevBar.on { display:block; }
    #xDevBar .dev-row { display:flex; gap:8px; flex-wrap:wrap; align-items:center; }
    #xDevBar .dev-path { display:flex; gap:6px; flex:1; min-width:260px; }
    #xDevBar .dev-path input { flex:1; min-width:0; }
    #xDevMsg { margin-top:6px; font-size:12px; color:var(--mut); }
    .dev-badge { display:inline-block; font-size:10px; font-weight:700; padding:1px 5px; border-radius:4px; background:var(--acc); color:#fff; margin-left:6px; vertical-align:middle; }
  `;
  document.head.appendChild(style);

  // Tombol di header + tombol massal
  const extBtn = document.createElement('button');
  extBtn.className = 'sec'; extBtn.id = 'extBtn'; extBtn.textContent = '🧩 Ekstensi';
  (() => { const b = document.querySelector('#backupBtn'); b.parentNode.insertBefore(extBtn, b); })();
  const bulkBtn = document.createElement('button');
  bulkBtn.className = 'sec'; bulkBtn.textContent = '🧩 Ekstensi';
  bulkBtn.onclick = () => openExt();
  document.querySelector('.bulk').appendChild(bulkBtn);

  // Dialog
  const dlg = document.createElement('dialog');
  dlg.id = 'dlgExt';
  dlg.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:10px">
      <h3 style="border:0;margin:0;font-size:16px">🧩 Ekstensi</h3>
      <div style="display:flex;align-items:center">
        <label class="dev-tog"><input type="checkbox" id="xDev"> Mode Developer</label>
        <button class="sec" id="xClose">✕</button>
      </div>
    </div>
    <div class="mut" id="xScope" style="margin-top:4px"></div>
    <div id="xDevBar">
      <div class="dev-row">
        <button id="xLoadDir" type="button">📂 Load Unpacked (Folder)</button>
        <button class="sec" id="xLoadZip" type="button">📦 Upload .ZIP / .CRX</button>
        <div class="dev-path">
          <input id="xPath" placeholder="Atau tempel path folder lokal (mis. C:\\ext\\my-ext)…">
          <button class="sec" id="xLoadPath" type="button">Muat Path</button>
        </div>
        <input type="file" id="xDirIn" webkitdirectory directory multiple style="display:none">
        <input type="file" id="xZipIn" accept=".zip,.crx" style="display:none">
      </div>
      <div id="xDevMsg">Pilih folder ekstensi yang berisi <b>manifest.json</b>, upload file <b>.zip/.crx</b>, atau tempel path folder lokal.</div>
    </div>
    <div class="cols">
      <div class="col">
        <h4>Cari &amp; pasang</h4>
        <input id="xQ" placeholder="Cari ekstensi, atau tempel URL/ID Chrome Web Store…" style="width:100%;margin-bottom:8px">
        <div class="list" id="xCat"></div>
      </div>
      <div class="col">
        <h4>Terpasang di Profile Manager</h4>
        <div class="list" id="xInst"></div>
      </div>
    </div>
    <div class="note" style="margin-top:12px">Ekstensi suntik dashboard dan ekstensi yang dipasang langsung di profil bisa jalan <b>bersamaan</b> (Start &amp; Login Manual). Bila ekstensi yang sama sudah terpasang langsung di profil, versi langsung yang dipakai (tidak disuntik duplikat). Update ekstensi tidak menghapus akun/data ekstensi maupun cookies profil. Ekstensi dipasang ke profil lewat tombol <b>Terpilih</b> atau <b>Semua</b>. Profil yang sedang berjalan: Stop lalu Start agar ekstensi aktif.</div>`;
  document.body.appendChild(dlg);

  let exts = [], cat = [];
  const hue2 = (s) => { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };
  const icon = (e) => e.icon ? `<img class="xic" src="${e.icon}">` : `<span class="xic" style="background:hsl(${hue2(e.name)} 55% 45%)">${esc(e.name.slice(0, 2).toUpperCase())}</span>`;
  const isInst = (id) => exts.some((e) => e.id === id);

  function setDevMode(on) {
    $('#xDev').checked = !!on;
    $('#xDevBar').classList.toggle('on', !!on);
    try { localStorage.setItem('pm_ext_dev', on ? '1' : '0'); } catch (e) {}
  }
  setDevMode((() => { try { return localStorage.getItem('pm_ext_dev') === '1'; } catch (e) { return false; } })());
  $('#xDev').addEventListener('change', (ev) => setDevMode(ev.target.checked));

  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => {
        const res = String(fr.result || '');
        resolve(res.includes(',') ? res.split(',').pop() : res);
      };
      fr.onerror = () => reject(new Error('Gagal membaca file: ' + file.name));
      fr.readAsDataURL(file);
    });
  }

  function setDevStatus(msg, isErr) {
    const el = $('#xDevMsg');
    el.textContent = msg;
    el.style.color = isErr ? 'var(--bad, #f87171)' : 'var(--mut)';
  }

  $('#xLoadDir').onclick = () => { $('#xDirIn').value = ''; $('#xDirIn').click(); };
  $('#xLoadZip').onclick = () => { $('#xZipIn').value = ''; $('#xZipIn').click(); };

  $('#xDirIn').addEventListener('change', async (ev) => {
    const rawFiles = [...(ev.target.files || [])].filter((f) => {
      const rp = String(f.webkitRelativePath || f.name).replace(/\\/g, '/');
      return !rp.startsWith('.git/') && !rp.includes('/.git/');
    });
    if (!rawFiles.length) return;
    const btn = $('#xLoadDir');
    btn.disabled = true;
    try {
      setDevStatus(`Membaca ${rawFiles.length} file dari folder…`);
      const files = [];
      for (const f of rawFiles) {
        files.push({ path: f.webkitRelativePath || f.name, data: await fileToBase64(f) });
      }
      setDevStatus(`Mengunggah ${files.length} file ke Profile Manager…`);
      const ext = await api('/api/extensions/local-files', 'POST', { files });
      setDevStatus(`Berhasil memuat "${ext.name}" (v${ext.version || '-'}).${ext.reusedId ? ' ID lama dipakai ulang, data/akun ekstensi di profil dipertahankan.' : ''}`);
      await load();
    } catch (e) {
      setDevStatus(e.message || String(e), true);
    } finally {
      btn.disabled = false;
    }
  });

  $('#xZipIn').addEventListener('change', async (ev) => {
    const f = ev.target.files && ev.target.files[0];
    if (!f) return;
    const btn = $('#xLoadZip');
    btn.disabled = true;
    try {
      setDevStatus(`Mengekstrak ${f.name}…`);
      const data = await fileToBase64(f);
      const ext = await api('/api/extensions/local-zip', 'POST', { filename: f.name, data });
      setDevStatus(`Berhasil memuat "${ext.name}" (v${ext.version || '-'}).${ext.reusedId ? ' ID lama dipakai ulang, data/akun ekstensi di profil dipertahankan.' : ''}`);
      await load();
    } catch (e) {
      setDevStatus(e.message || String(e), true);
    } finally {
      btn.disabled = false;
    }
  });

  async function loadFromPath() {
    const dir = $('#xPath').value.trim();
    if (!dir) { setDevStatus('Isi path folder ekstensi terlebih dahulu.', true); return; }
    const btn = $('#xLoadPath');
    btn.disabled = true;
    try {
      setDevStatus('Memuat ekstensi dari folder lokal…');
      const ext = await api('/api/extensions/local-path', 'POST', { dir });
      $('#xPath').value = '';
      setDevStatus(`Berhasil memuat "${ext.name}" (v${ext.version || '-'}).${ext.reusedId ? ' ID lama dipakai ulang, data/akun ekstensi di profil dipertahankan.' : ''}`);
      await load();
    } catch (e) {
      setDevStatus(e.message || String(e), true);
    } finally {
      btn.disabled = false;
    }
  }
  $('#xLoadPath').onclick = loadFromPath;
  $('#xPath').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); loadFromPath(); } });

  async function load() {
    [exts, cat] = await Promise.all([api('/api/extensions'), cat.length ? cat : api('/api/extensions/catalog')]);
    render(); renderProf(editing);
  }
  function render() {
    $('#xScope').textContent = `Profil dicentang: ${selected.size} · Total profil: ${profiles.length}`;
    const q = $('#xQ').value.trim(), ql = q.toLowerCase(), idm = q.match(/[a-p]{32}/);
    let html = '';
    if (idm && !cat.some((c) => c.id === idm[0])) {
      html += `<div class="xrow"><span class="xic" style="background:var(--acc)">ID</span><div class="xnm"><b>Pasang dari Chrome Web Store</b><span class="mut">${idm[0]}</span></div>
        ${isInst(idm[0]) ? '<span class="mut">Terpasang</span>' : `<button data-inst="${idm[0]}">Install</button>`}</div>`;
    }
    const rows = cat.filter((c) => !ql || idm || c.name.toLowerCase().includes(ql) || c.desc.toLowerCase().includes(ql));
    html += rows.map((c) => `<div class="xrow"><span class="xic" style="background:hsl(${hue2(c.name)} 55% 45%)">${esc(c.name.slice(0, 2).toUpperCase())}</span>
      <div class="xnm"><b>${esc(c.name)}</b><span class="mut">${esc(c.desc)}</span></div>
      ${isInst(c.id) ? '<span class="mut">Terpasang</span>' : `<button data-inst="${c.id}">Install</button>`}</div>`).join('');
    if (!rows.length && !idm) html += '<div class="empty">Tidak ada di daftar. Cari di Chrome Web Store lalu tempel URL/ID-nya di kotak pencarian.</div>';
    $('#xCat').innerHTML = html;
    $('#xInst').innerHTML = exts.length ? exts.map((e) => `<div class="xrow wrap">${icon(e)}
      <div class="xnm"><b>${esc(e.name)}${e.local ? '<span class="dev-badge">DEV</span>' : ''}</b><span class="mut">v${esc(e.version || '')} · dipakai ${profiles.filter((p) => (p.extensions || []).includes(e.id)).length} profil${e.sourcePath ? ` · ${esc(e.sourcePath)}` : ''}</span></div>
      <div class="xbtns">
        <button class="ok" data-act="add-sel" data-id="${e.id}">+ Terpilih</button>
        <button class="ok" data-act="add-all" data-id="${e.id}">+ Semua</button>
        <button class="sec" data-act="rm-sel" data-id="${e.id}">− Terpilih</button>
        <button class="sec" data-act="rm-all" data-id="${e.id}">− Semua</button>
        ${e.local ? '' : `<button class="sec" data-act="update" data-id="${e.id}" title="Unduh versi terbaru dari Chrome Web Store; akun/data ekstensi & cookies profil tidak dihapus">↻ Update</button>`}
        ${e.sourcePath ? `<button class="sec" data-act="reload" data-id="${e.id}">↻ Reload</button>` : ''}
        <button class="bad" data-act="del" data-id="${e.id}">Hapus</button>
      </div></div>`).join('') : '<div class="empty">Belum ada ekstensi terpasang.</div>';
  }

  dlg.addEventListener('click', async (ev) => {
    const b = ev.target.closest('button'); if (!b) return;
    try {
      if (b.dataset.inst) {
        b.disabled = true; b.textContent = 'Mengunduh…';
        await api('/api/extensions', 'POST', { id: b.dataset.inst });
        await load(); return;
      }
      const id = b.dataset.id, act = b.dataset.act; if (!act) return;
      if (act === 'update') {
        b.disabled = true; b.textContent = 'Mengunduh…';
        const ext = await api('/api/extensions', 'POST', { id });
        setDevStatus(`Ekstensi "${ext.name}" diperbarui ke v${ext.version || '-'}. Akun/data ekstensi & cookies profil tetap.`);
      } else if (act === 'del') {
        if (!await askConfirm('Hapus ekstensi ini dari dashboard dan semua profil?\n\nData/akun ekstensi di folder profil TIDAK ikut terhapus, dan cookies profil tetap. Pasang lagi ekstensi yang sama untuk memakai datanya kembali.')) return;
        await api(`/api/extensions/${id}`, 'DELETE');
      } else if (act === 'reload') {
        b.disabled = true; b.textContent = 'Reload…';
        const ext = await api(`/api/extensions/${id}/reload`, 'POST');
        setDevStatus(`Berhasil reload "${ext.name}" (v${ext.version || '-'}).`);
      } else {
        const all = act.endsWith('all'), ids = all ? profiles.map((p) => p.id) : [...selected];
        if (!ids.length) { alert('Centang profil dulu di daftar utama.'); return; }
        await api('/api/profiles/extensions', 'POST', { ids, [act.startsWith('add') ? 'add' : 'remove']: [id] });
      }
      await refresh(); await load();
    } catch (e) { alert(e.message); await load(); }
  });
  $('#xQ').oninput = render;
  $('#xClose').onclick = () => dlg.close();
  extBtn.onclick = () => openExt();
  window.openExt = async () => { $('#xQ').value = ''; dlg.showModal(); try { await load(); } catch (e) { alert(e.message); } };

  // Bagian "Ekstensi" di dialog edit profil
  const sec = document.createElement('div');
  sec.className = 'full'; sec.innerHTML = '<h3 style="margin:10px 0 8px">Ekstensi</h3><div id="profExt"></div>';
  const host = $('#profExtHost');
  if (host) host.appendChild(sec);
  else { const form = $('#form'); form.insertBefore(sec, form.querySelector('.row')); }
  function renderProf(id) {
    const box = $('#profExt'); if (!box) return;
    const p = profiles.find((x) => x.id === id);
    if (!p) { box.innerHTML = '<span class="mut">Simpan profil dulu, lalu pilih ekstensi.</span>'; return; }
    if (!exts.length) { box.innerHTML = '<span class="mut">Belum ada ekstensi terpasang. Klik 🧩 Ekstensi di atas untuk menambah.</span>'; return; }
    const on = new Set(p.extensions || []);
    box.innerHTML = exts.map((e) => `<label><input type="checkbox" data-px="${e.id}" ${on.has(e.id) ? 'checked' : ''}> ${esc(e.name)}${e.local ? '<span class="dev-badge">DEV</span>' : ''}</label>`).join('');
  }
  $('#profExt').addEventListener('change', async (ev) => {
    const cb = ev.target.closest('[data-px]'); if (!cb || !editing) return;
    try { await api('/api/profiles/extensions', 'POST', { ids: [editing], [cb.checked ? 'add' : 'remove']: [cb.dataset.px] }); await refresh(); }
    catch (e) { alert(e.message); }
  });
  const origEdit = window.edit;
  window.edit = async (id) => {
    try { exts = await api('/api/extensions'); } catch (e) {}
    await origEdit(id); renderProf(id);
  };
})();