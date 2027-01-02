'use strict';
// v125: helper anti-bot murni (tanpa efek samping) agar bisa dites lokal.
function jitterMs(base, spread, rng) {
  const r = typeof rng === 'function' ? rng() : Math.random();
  const b = Math.max(0, Number(base) || 0), s = Math.max(0, Number(spread) || 0);
  return Math.round(b + (Math.min(0.999999, Math.max(0, r)) * 2 - 1) * s);
}
function humanClickDelayMs(rng) { return 250 + Math.round((typeof rng === 'function' ? rng() : Math.random()) * 950); }
const OS_NAME = { windows: 'Windows', mac: 'macOS', linux: 'Linux', android: 'Android', ios: 'iPhone (iOS)' };
function osMismatch(profileOs, hostOs) {
  const p = String(profileOs || ''), h = String(hostOs || '');
  if (!p || !h || p === h) return null;
  return { profileOs: p, hostOs: h, mobile: p === 'android' || p === 'ios',
    message: `⚠ Profil mengaku ${OS_NAME[p] || p} di komputer ${OS_NAME[h] || h}: font, emoji, scrollbar, dan sensor asli bisa bertabrakan dan mudah terdeteksi bot. Pakai OS komputer ini untuk profil Chrome.` };
}
// Profil baru < 24 jam: pengingat pemanasan, bukan blokir.
function warmupStatus(profile, nowMs) {
  const created = Date.parse(profile && profile.createdAt || '');
  if (!Number.isFinite(created)) return null;
  const ageMs = (nowMs || Date.now()) - created;
  if (ageMs < 0 || ageMs >= 24 * 3600 * 1000) return null;
  return { ageMinutes: Math.floor(ageMs / 60000), message: '🌱 Profil baru: pemanasan dulu — browsing wajar beberapa menit, jangan langsung login + aktivitas penuh di menit pertama.' };
}
// Prelude dedicated worker: samakan navigator dengan halaman utama.
function workerPrelude(cfg) {
  const c = cfg || {};
  return `(function(){try{var NAV=Navigator.prototype;var def=function(k,v){if(v===undefined||v===null||v==='')return;try{Object.defineProperty(NAV,k,{get:function(){return v;},configurable:true,enumerable:true});}catch(e){}};`
    + `def('hardwareConcurrency',${JSON.stringify(Number(c.cores) || null)});`
    + `def('deviceMemory',${JSON.stringify(c.mem == null ? null : Number(c.mem))});`
    + `def('platform',${JSON.stringify(c.platform || null)});`
    + `def('language',${JSON.stringify(c.locale || null)});`
    + `def('languages',${JSON.stringify(Array.isArray(c.languages) ? c.languages : null)});`
    + `def('webdriver',false);def('maxTouchPoints',${c.mobile ? 5 : 0});`
    + `def('vendor',${JSON.stringify(c.os === 'ios' ? 'Apple Computer, Inc.' : 'Google Inc.')});`
    + `}catch(e){}})();\n`;
}
// Tahan restore sesi Chromium: tab lama dibuka manual sesudah
// override Client Hints siap, bukan balapan saat launch.
function holdRestorePrefs(prefs) {
  const p = prefs && typeof prefs === 'object' ? prefs : {};
  p.session = { ...(p.session || {}), restore_on_startup: 5 };
  p.profile = { ...(p.profile || {}), exit_type: 'Normal', exited_cleanly: true };
  return p;
}
const WEBGPU_NOTE = 'WebGPU dimatikan sengaja: adapter aslinya membocorkan GPU komputer. Trade-off jujur — Chrome biasa punya navigator.gpu, ketiadaannya sendiri bisa terbaca situs cek fingerprint.';
module.exports = { jitterMs, humanClickDelayMs, osMismatch, warmupStatus, workerPrelude, holdRestorePrefs, WEBGPU_NOTE };
