// Pembagian proxy massal: sesuai negara profil + 1 proxy untuk X profil.
//
// Murni (tanpa I/O) supaya bisa dites terpisah dan dipakai server sebagai
// penegak aturan (bukan cuma pratinjau di UI):
// - matchCountry ON: profil hanya dapat proxy yang negaranya sama persis
//   (kode ISO hasil normalisasi). Negara tanpa proxy -> profil dilewati
//   dan dilaporkan, TIDAK PERNAH dikasih proxy negara lain.
// - perProxy (X): satu proxy diisi sampai X profil dulu, baru pindah ke
//   proxy berikutnya di negara yang sama. Proxy habis -> sisa profil
//   dilaporkan belum kebagian; X tidak pernah dilampaui diam-diam
//   (mau dipakai lebih banyak, naikkan X-nya).
// - matchCountry OFF: perilaku lama (berurutan tanpa peduli negara),
//   tetap dibatasi X profil per proxy.
//
// Input:
//   profiles: [{id, name, country}]  (country sudah dinormalisasi pemanggil,
//                                     '' = negara tidak diketahui)
//   proxies:  [{country, type, ...}] (country hasil cek; '' = belum diketahui,
//                                     type 'ISP'|'DC'|'' untuk ringkasan)
//   opts:     {matchCountry, perProxy}
// Output:
//   { assignments: [{profileId, proxyIndex}],
//     skipped: [{profileId, name, country, reason}],
//     summary: [{country, profiles, assigned, proxiesUsed, typeLabel, fill}] }
//     fill = jumlah profil per proxy terpakai, mis. [5, 2] untuk 7 profil.
function assignProxies(profiles, proxies, opts) {
  const matchCountry = !opts || opts.matchCountry !== false;
  let perProxy = Math.floor(Number(opts && opts.perProxy) || 1);
  if (!(perProxy >= 1)) perProxy = 1;
  if (perProxy > 50) perProxy = 50;

  const assignments = [];
  const skipped = [];
  const summary = [];

  const typeLabelOf = (usedIdx) => {
    const types = [...new Set(usedIdx.map((i) => String((proxies[i] && proxies[i].type) || '').toUpperCase())
      .map((t) => (t === 'MOBILE' ? 'ISP' : t)).filter(Boolean))];
    return types.join('+');
  };

  if (!matchCountry) {
    let pi = 0, used = 0;
    const usedIdx = [], fill = [];
    for (const p of profiles) {
      if (pi >= proxies.length) {
        skipped.push({ profileId: p.id, name: p.name || p.id, country: p.country || '', reason: 'proxy habis (naikkan "1 proxy untuk X profil" atau tambah proxy)' });
        continue;
      }
      assignments.push({ profileId: p.id, proxyIndex: pi });
      if (!usedIdx.includes(pi)) { usedIdx.push(pi); fill.push(0); }
      fill[fill.length - 1]++;
      if (++used >= perProxy) { pi++; used = 0; }
    }
    summary.push({
      country: '', profiles: profiles.length,
      assigned: assignments.length, proxiesUsed: usedIdx.length,
      typeLabel: typeLabelOf(usedIdx), fill,
    });
    return { assignments, skipped, summary };
  }

  // Kelompokkan profil per negara (urutan negara = kemunculan pertama),
  // proxy per negara hasil cek (urutan tetap sesuai daftar pilihan user).
  const profByCountry = new Map();
  for (const p of profiles) {
    const cc = String(p.country || '').toUpperCase();
    if (!profByCountry.has(cc)) profByCountry.set(cc, []);
    profByCountry.get(cc).push(p);
  }
  const proxyByCountry = new Map();
  proxies.forEach((px, i) => {
    const cc = String((px && px.country) || '').toUpperCase();
    if (!cc) return; // negara proxy belum diketahui -> tidak dipakai mode sesuai negara
    if (!proxyByCountry.has(cc)) proxyByCountry.set(cc, []);
    proxyByCountry.get(cc).push(i);
  });

  for (const [cc, profs] of profByCountry) {
    const idxs = cc ? (proxyByCountry.get(cc) || []) : [];
    let pi = 0, used = 0, assigned = 0;
    const usedIdx = [], fill = [];
    for (const p of profs) {
      if (pi >= idxs.length) {
        skipped.push({
          profileId: p.id, name: p.name || p.id, country: cc,
          reason: !cc ? 'negara profil tidak diketahui'
            : idxs.length ? `proxy ${cc} habis (naikkan "1 proxy untuk X profil" atau tambah proxy ${cc})`
            : `tidak ada proxy negara ${cc}`,
        });
        continue;
      }
      assignments.push({ profileId: p.id, proxyIndex: idxs[pi] });
      if (!usedIdx.includes(idxs[pi])) { usedIdx.push(idxs[pi]); fill.push(0); }
      fill[fill.length - 1]++;
      assigned++;
      if (++used >= perProxy) { pi++; used = 0; }
    }
    summary.push({
      country: cc, profiles: profs.length, assigned,
      proxiesUsed: usedIdx.length, typeLabel: typeLabelOf(usedIdx), fill,
    });
  }
  return { assignments, skipped, summary };
}

module.exports = { assignProxies };
