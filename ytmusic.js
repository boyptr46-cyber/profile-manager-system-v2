// Modul YouTube Music (v124, perintah Noah 1 Jan 2027): logika murni
// platform musik per profil + dua daftar terpisah (Manda Mendoan dan
// Han Feng Tenzu). Tanpa akun/login: pemutaran dari pencarian publik
// music.youtube.com. File ini tidak menyentuh DOM/jaringan supaya bisa
// dites lokal; ekstensi yt-music-lock memakai aturan yang sama.
'use strict';

const MUSIC_PLATFORMS = ['spotify', 'ytmusic'];
const YT_LISTS = ['manda', 'han'];

// Profil lama tanpa field = Spotify (perilaku lama tidak berubah).
const normMusicPlatform = (v) => (v === 'ytmusic' ? 'ytmusic' : 'spotify');
const normYtList = (v) => (v === 'han' ? 'han' : 'manda');

// v131 (perintah Noah): profil bersih blank, tidak ada URL musik
// otomatis menyantol. URL otomatis hanya bila Noah eksplisit
// menetapkan platform (musicAutoUrl true) atau menyalakan ekstensi
// platform itu ON. Profil lama tanpa kedua field = perilaku lama.
function musicAutoUrlAllowed(profile, platform) {
  if (!profile) return false;
  const ext = platform === 'ytmusic' ? profile.extYtMusic : profile.extSpotify;
  if (ext === true || profile.musicAutoUrl === true) return true;
  if (profile.musicAutoUrl === false || ext === false) return false;
  return true;
}

const cleanText = (v, max) => String(v == null ? '' : v).trim().replace(/\s+/g, ' ').slice(0, max || 160);
const cleanSongs = (arr, max) => [...new Set((Array.isArray(arr) ? arr : [])
  .map((x) => cleanText(x, 160)).filter(Boolean))].slice(0, max || 50);

// Daftar bawaan dari spesifikasi Noah: Manda = playlist artis,
// Han = 4 single dicari satu-satu lewat pencarian YT Music.
const DEFAULT_YT_MUSIC = {
  enabled: true,
  manda: { artist: 'Manda Mendoan', playlistUrl: '' },
  han: {
    artist: 'Han Feng Tenzu',
    songs: [
      'White Dragon is Dead',
      'Red Dragon Is Comeback',
      'Black Dragon Revolution',
      'Life For 4000 Weekly',
    ],
  },
};

function normYtMusic(v) {
  const src = v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  const manda = src.manda && typeof src.manda === 'object' ? src.manda : {};
  const han = src.han && typeof src.han === 'object' ? src.han : {};
  let playlistUrl = cleanText(manda.playlistUrl, 500);
  // Hanya URL playlist/artis YT Music yang diterima; selain itu kosong
  // (jatuh ke pencarian artis), jangan navigasi ke alamat sembarang.
  if (playlistUrl && !/^https:\/\/music\.youtube\.com\/(playlist|browse|channel)\b/i.test(playlistUrl)) {
    playlistUrl = '';
  }
  const hanSongs = cleanSongs(han.songs, 50);
  return {
    enabled: src.enabled !== false,
    manda: {
      artist: cleanText(manda.artist, 120) || DEFAULT_YT_MUSIC.manda.artist,
      playlistUrl,
    },
    han: {
      artist: cleanText(han.artist, 120) || DEFAULT_YT_MUSIC.han.artist,
      songs: hanSongs.length ? hanSongs : [...DEFAULT_YT_MUSIC.han.songs],
    },
  };
}

// Daftar yang berlaku untuk satu profil; list Spotify dan YT Music
// terpisah total, daftar Manda dan Han juga tidak dicampur.
function ytListFor(settings, listId) {
  const s = normYtMusic(settings);
  return normYtList(listId) === 'han'
    ? { id: 'han', kind: 'singles', artist: s.han.artist, songs: [...s.han.songs] }
    : { id: 'manda', kind: 'artist-playlist', artist: s.manda.artist, playlistUrl: s.manda.playlistUrl, songs: [] };
}

const ytSearchUrl = (query) => 'https://music.youtube.com/search?q=' + encodeURIComponent(cleanText(query, 200));
const ytSongQuery = (title, artist) => cleanText(`${title} ${artist}`, 200);

// ---- State tombol player: baca dulu, klik hanya bila belum sesuai ----
// Shuffle YT Music: aria-pressed="true" = ON. Sudah ON = jangan klik
// (klik lagi justru mematikan).
function shuffleAction(state) {
  if (!state || state.found !== true) return 'wait';
  return state.on === true ? 'none' : 'click';
}
// Repeat YT Music berputar: off -> all -> one -> off. Target repeat
// all: off klik 1x, one klik 2x (one->off->all), all jangan klik.
function repeatAction(state) {
  if (!state || state.found !== true) return 'wait';
  if (state.mode === 'all') return 'none';
  if (state.mode === 'one') return 'click-twice';
  if (state.mode === 'off') return 'click';
  return 'wait'; // mode tidak terbaca: jangan asal klik
}
// Tebak mode repeat dari label tombol (Indonesia/Inggris/bahasa profil).
function repeatModeFromLabel(label) {
  const t = String(label || '').toLowerCase();
  if (!t) return null;
  if (/(repeat|ulang|ulangi|wiederholen|répéter|repetir).*(one|1|satu|ein|une|una)|one.*(repeat|ulang)/.test(t)) return 'one';
  if (/(repeat|ulang|ulangi|wiederholen|répéter|repetir).*(all|semua|alle|tout|todo)|all.*(repeat|ulang)/.test(t)) return 'all';
  if (/(repeat|ulang|ulangi|wiederholen|répéter|repetir)/.test(t)) return 'off';
  return null;
}

// ---- Watchdog paused: paused diputar lagi, playing jangan disentuh ----
function pausedAction(state) {
  const s = state || {};
  if (!s.hasQueue) return 'rebuild';
  if (s.playing) return 'none';
  if (s.paused) return 'play';
  return 'wait';
}

// ---- Melenceng: lagu berjalan di luar daftar = bangun ulang list ----
const normTitle = (t) => cleanText(t, 200).toLowerCase()
  .replace(/\s*[-–—|]\s*(official|video|audio|lyrics?|music video).*$/i, '')
  .replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim();

function titleInList(currentTitle, songs) {
  const cur = normTitle(currentTitle);
  if (!cur) return null; // belum terbaca, bukan bukti melenceng
  return (songs || []).some((song) => {
    const s = normTitle(song);
    return s && (cur === s || cur.includes(s) || s.includes(cur));
  });
}

// Keputusan penjaga per cek. confirmTicks: melenceng harus terbaca
// beruntun dulu (judul sempat berganti saat transisi lagu).
function guardDecision(state) {
  const s = state || {};
  if (!s.enabled) return { action: 'off', offTicks: 0 };
  if (s.building) return { action: 'building', offTicks: 0 };
  if (!s.hasQueue || s.queueEmpty) return { action: 'rebuild', offTicks: 0, reason: 'antrean kosong' };
  const inList = s.listKind === 'singles'
    ? titleInList(s.currentTitle, s.songs)
    : (s.currentArtist
      ? normTitle(s.currentArtist).includes(normTitle(s.artist)) || normTitle(s.artist).includes(normTitle(s.currentArtist))
      : null);
  if (inList === false) {
    const offTicks = (Number(s.offTicks) || 0) + 1;
    if (offTicks >= (Number(s.confirmTicks) || 2)) {
      return { action: 'rebuild', offTicks: 0, reason: 'melenceng dari daftar' };
    }
    return { action: 'confirm-off-list', offTicks };
  }
  if (s.paused && !s.playing) return { action: 'play', offTicks: 0 };
  return { action: 'none', offTicks: 0 };
}

module.exports = {
  MUSIC_PLATFORMS,
  YT_LISTS,
  DEFAULT_YT_MUSIC,
  normMusicPlatform,
  musicAutoUrlAllowed,
  normYtList,
  normYtMusic,
  ytListFor,
  ytSearchUrl,
  ytSongQuery,
  shuffleAction,
  repeatAction,
  repeatModeFromLabel,
  pausedAction,
  normTitle,
  titleInList,
  guardDecision,
};
