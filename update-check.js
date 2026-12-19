'use strict';
// Keputusan "ada update?" untuk tombol Update dashboard.
//
// Aturan: update tersedia bila
//  1. versi remote > versi lokal, ATAU
//  2. commit remote (main) berbeda dari commit lokal tercatat
//     (.last_commit, ditulis update.js setiap update diterapkan) dan
//     versi remote tidak lebih lama dari lokal.
// Aturan 2 penting karena raw CDN bisa basi sesaat setelah push:
// membaca versi lama (= lokal) padahal commit main sudah baru —
// dulu itu membuat dialog "Sudah versi terbaru (versi 30, commit
// <commit v31>)" dan update tidak pernah sampai ke user.
// Nag versi-sama dicegah karena setelah update diterapkan commit
// lokal tercatat = commit remote; selain itu server mencatat commit
// lokal bila isi server.js remote terbukti identik dengan lokal.
function decideUpdate({ localVersion, remoteVersion, localSha, latestSha }) {
  if (remoteVersion != null && remoteVersion > localVersion) return true;
  if (remoteVersion != null && remoteVersion < localVersion) return false;
  if (latestSha && localSha && latestSha !== localSha) return true;
  return false;
}
module.exports = { decideUpdate };
