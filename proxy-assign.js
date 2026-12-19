// Pembagian proxy massal: sesuai negara profil, otomatis merata.
//
// Murni (tanpa I/O) supaya bisa dites terpisah dan dipakai server sebagai
// penegak aturan (bukan cuma pratinjau di UI):
// - matchCountry ON: profil hanya dapat proxy yang negaranya sama persis
//   (kode ISO hasil normalisasi). Negara tanpa proxy -> profil dilewati
//   dan dilaporkan, TIDAK PERNAH dikasih proxy negara lain.
// - Proxy yang diceklis dibagi otomatis & semerata mungkin ke profil
//   terpilih, berurutan per kelompok negara. Tidak ada opsi jumlah profil
//   per proxy: proxy >= profil = 1 proxy per profil (sisa proxy tidak
//   dipakai); proxy < profil = dibagi rata, mis. 11 profil + 4 proxy
//   = 3+3+3+2. Semua profil kebagian selama ada minimal 1 proxy cocok.
// - matchCountry OFF: sama, tapi satu kelompok tanpa peduli negara.
//
// Input:
//   profiles: [{id, name, country}]
//   proxies:  [{country, type, ...}]
//   opts:     {matchCountry}  (perProxy lama diabaikan)
// Output:
//   { assignments: [{profileId, proxyIndex}],
//     skipped: [{profileId, name, country, reason}],
//     summary: [{country, profiles, assigned, proxiesUsed, proxiesUnused,
//                typeLabel, fill}] }
//     fill = jumlah profil per proxy terpakai, mis. [3, 3, 3, 2].
function assignProxies(profiles, proxies, opts) {
  const matchCountry = !opts || opts.matchCountry !== false;
  const assignments = [];
  const skipped = [];
  const summary = [];

  const typeLabelOf = (usedIdx) => {
    const types = [...new Set(usedIdx.map((i) => String((proxies[i] && proxies[i].type) || '').toUpperCase())
      .map((t) => (t === 'MOBILE' ? 'ISP' : t)).filter(Boolean))];
    return types.join('+');
  };

  // Bagi profs ke idxs (indeks proxy) semerata mungkin, berurutan.
  const distribute = (profs, idxs, cc, noProxyReason) => {
    const usedIdx = [], fill = [];
    let assigned = 0;
    if (!idxs.length) {
      for (const p of profs) {
        skipped.push({ profileId: p.id, name: p.name || p.id, country: cc, reason: noProxyReason });
      }
    } else {
      const base = Math.floor(profs.length / idxs.length);
      const rem = profs.length % idxs.length;
      let at = 0;
      idxs.forEach((proxyIndex, k) => {
        const take = base + (k < rem ? 1 : 0);
        if (!take) return; // proxy diceklis lebih banyak dari profil: sisa tidak dipakai
        for (let j = 0; j < take; j++) {
          assignments.push({ profileId: profs[at++].id, proxyIndex });
          assigned++;
        }
        usedIdx.push(proxyIndex);
        fill.push(take);
      });
    }
    summary.push({
      country: cc, profiles: profs.length, assigned,
      proxiesUsed: usedIdx.length, proxiesUnused: idxs.length - usedIdx.length,
      typeLabel: typeLabelOf(usedIdx), fill,
    });
  };

  if (!matchCountry) {
    distribute(profiles, proxies.map((_, i) => i), '', 'tidak ada proxy yang dipilih');
    return { assignments, skipped, summary };
  }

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
    distribute(profs, idxs, cc,
      !cc ? 'negara profil tidak diketahui' : `tidak ada proxy negara ${cc}`);
  }
  return { assignments, skipped, summary };
}

module.exports = { assignProxies };
