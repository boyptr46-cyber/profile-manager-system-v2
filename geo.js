'use strict';
// v133: konsensus geo beberapa sumber (perintah Noah nomor 2).
// Kasus nyata: satu sumber membaca IP LT, proxy/YouTube membaca DE.
// Satu bacaan beda tidak boleh memblokir Start; yang memblokir hanya
// semua sumber sepakat negara lain (perlu override satu klik Noah)
// atau proxy mati/kosong (fail-closed, di server.js).
const norm = (v) => String(v || '').trim().toUpperCase().slice(0, 2);

// readings: [{source, ok, country, timezone, city, lat, lon, ip, isp, ipType, error}]
// expected: negara proxy terpasang (boleh kosong).
function decideGeo(readings, expected) {
  const exp = norm(expected);
  const list = (Array.isArray(readings) ? readings : []).map((r) => ({
    ...r, country: norm(r && r.country), ok: !!(r && r.ok && norm(r.country)),
  }));
  const ok = list.filter((r) => r.ok);
  if (!ok.length) return null;
  const votes = {};
  for (const r of ok) votes[r.country] = (votes[r.country] || 0) + 1;
  const countries = Object.keys(votes);
  const disagreement = countries.length > 1;
  // Semua sumber yang menjawab sepakat satu negara lain dari proxy.
  const allAgreeOther = !!exp && !disagreement && countries[0] !== exp;
  let chosen;
  if (exp && votes[exp]) chosen = exp; // ada sumber membenarkan label proxy: pakai negara proxy
  else chosen = countries.slice().sort((a, b) => votes[b] - votes[a] || countries.indexOf(a) - countries.indexOf(b))[0];
  const matching = ok.filter((r) => r.country === chosen);
  const best = matching.find((r) => r.lat != null && r.lon != null) || matching[0] || ok[0];
  // Timezone mayoritas di antara bacaan negara terpilih.
  const tzVotes = {};
  for (const r of matching) if (r.timezone) tzVotes[r.timezone] = (tzVotes[r.timezone] || 0) + 1;
  const timezone = Object.keys(tzVotes).sort((a, b) => tzVotes[b] - tzVotes[a])[0] || '';
  const bacaan = list.map((r) => r.ok ? `${r.source}: ${r.country}` : `${r.source}: gagal`).join(' · ');
  let warning = '';
  if (allAgreeOther) warning = `Semua sumber geo sepakat IP ${countries[0]}, proxy seharusnya ${exp} (${bacaan}). Start ditahan sampai Noah klik "Tetap pakai ${countries[0]}" di profil, atau ganti proxy.`;
  else if (disagreement) warning = `Sumber geo beda bacaan (${bacaan}); dipakai ${chosen}${exp && chosen === exp ? ' mengikuti proxy' : ' hasil konsensus'}. Start tetap jalan.`;
  return {
    ip: best.ip, country: chosen, city: best.city || '', lat: best.lat != null ? best.lat : null,
    lon: best.lon != null ? best.lon : null, timezone, isp: best.isp || '', ipType: best.ipType || '',
    geoReadings: list.map((r) => ({ source: r.source, ok: r.ok, country: r.country || '', error: r.ok ? '' : String(r.error || 'gagal').slice(0, 120) })),
    geoDisagreement: disagreement, geoAllAgreeOther: allAgreeOther,
    geoExpected: exp, geoWarning: warning,
  };
}

// Ketidakcocokan untuk UI/Start: hard hanya bila semua sepakat beda
// dan belum di-override Noah untuk negara itu.
function geoMismatch(profile, result) {
  if (!profile || !profile.proxyServer || !result || !result.ok || result.direct) return null;
  const expected = norm((profile.proxyGeo && profile.proxyGeo.country) || profile.country || '');
  const seen = norm(result.country);
  if (!seen || !expected || seen === expected) {
    return result.geoWarning ? { seen, expected, kind: 'beda-bacaan', hard: false, warning: result.geoWarning, readings: result.geoReadings || [] } : null;
  }
  if (result.geoAllAgreeOther) {
    const overridden = norm(profile.geoOverrideCountry) === seen;
    return { seen, expected, kind: 'sepakat-beda', hard: !overridden, overridden, warning: result.geoWarning || `Semua sumber geo sepakat IP ${seen}, proxy seharusnya ${expected}.`, readings: result.geoReadings || [] };
  }
  return { seen, expected, kind: 'beda-bacaan', hard: false, warning: result.geoWarning || `Sumber geo beda bacaan; dipakai ${seen}, proxy ${expected}. Start tetap jalan.`, readings: result.geoReadings || [] };
}

module.exports = { decideGeo, geoMismatch };
