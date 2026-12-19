# Profile Manager Versi 2 (Profil Versi 2)

Repo `profile-manager-system-v2` — duplikat `profile-manager-system` yang direnovasi.
Dashboard kini berbranding **Profile Manager Versi 2** dengan header terkelompok
dan toolbar aksi massal yang rapi. Semua opsi tampilan lama tetap ada dan bisa dikombinasikan:
8 tema warna (Dark, Light, Ocean, Purple, Forest, Sunset, Midnight, Rose) dan
5 tata letak (Tabel Klasik, Ringkas/Compact, Kartu Grid, Sidebar Negara, Minimalis)
lewat tombol 🎨 Tampilan. Di dialog yang sama ada **✏️ Edit Tata Letak Header**: posisi bar statistik (kiri/tengah), 1 atau 2 baris, ukuran huruf statistik, tampil/sembunyi chip negara & tombol Update, dan warna banner update (hijau/kuning) — langsung berlaku, tersimpan di browser ini, ada tombol Reset.
Dialog Edit Profil/Profil Baru memakai **5 tab** di atas: Umum, Browser & Fingerprint,
Proxy & Jaringan, Ekstensi & Data, dan Timer & Lainnya. Semua field lama ada di salah
satu tab; tombol Simpan/Batal selalu terlihat di footer dan Simpan membaca semua tab.
Jalankan di Windows/RDP: klik dua kali `run.bat`. Sekali klik saja: bila
Node.js belum terpasang, `run.bat` mengunduh Node.js LTS portable resmi
dari nodejs.org ke folder `.node/` (tanpa admin/installer), lalu memasang
paket npm dan Chromium Playwright (`npx --yes`, prompt dijawab otomatis).
Bila Node.js/paket/Chromium sudah terpasang, langkah itu dilewati.
Aplikasi terbuka sebagai jendela sendiri; menutup jendela mematikan server.
Bila ada error, jendela `run.bat` tidak menutup sendiri dan langkahnya
dicatat di `run.log` di folder aplikasi (kirim file itu untuk dibantu cek);
log server ada di `data\server.log`.

## Renovasi v2

1. **Data anti-rusak**
   - `data/profiles.json` dan file cookies ditulis atomik (file sementara + rename),
     jadi crash di tengah penulisan tidak merusak data lama.
   - Setiap perubahan isi membuat backup rotasi bertimestamp di `data/backups/`
     (10 terakhir disimpan). Bila `profiles.json` rusak, server otomatis memulihkan
     dari backup terbaru yang valid.
2. **Auto-update aman**
   - `update.js` kini menunjuk repo v2 ini dan **tidak lagi menerapkan update otomatis**:
     bila ada versi baru, muncul prompt konfirmasi di konsol run.bat (ketik `y`).
     Konsol non-interaktif = update dilewati. `PM_UPDATE=1` selalu setuju,
     `PM_UPDATE=0`/`SKIP_UPDATE=1` selalu lewati.
   - Sebelum update diterapkan, versi lama dibackup ke `data/update-backup/<timestamp>/`
     (3 terakhir). Folder `data/` dan `node_modules/` tidak disentuh update.
   - **Rollback:** jalankan `node update.js --rollback` di folder aplikasi untuk kembali
     ke versi sebelum update terakhir (data profil/cookies tidak berubah).
   - **Tombol ⬆ Update aplikasi di dashboard** (header): cek versi terbaru
     GitHub tanpa tutup-buka aplikasi. Cek berkala diam-diam (saat dashboard
     dibuka + tiap 45 menit): **tidak ada update = tidak ada notifikasi**;
     tombolnya **abu-abu** bila sudah terbaru; ada update = banner satu baris
     **hijau lembut** `⬆ Update tersedia ke versi X` dengan tombol
     **[Update sekarang] [Nanti]** dan tombol header disembunyikan selama
     banner tampil (cukup banner saja). Update hanya dianggap ada bila versi
     remote lebih tinggi — commit berbeda dengan versi sama tidak memunculkan
     banner. (Nanti menyembunyikan banner untuk versi
     itu, muncul lagi bila ada versi lebih baru). Klik manual tombolnya
     memberi tahu bila sudah terbaru. Bila ada update, muncul konfirmasi
     dulu (tidak pernah update diam-diam),
     lalu update diterapkan dengan backup yang sama, server **restart
     otomatis**, dan dashboard terbuka lagi sendiri. Restart menutup profil
     yang sedang berjalan — cookies-nya disimpan dulu dan profil itu
     **dibuka lagi otomatis satu per satu** oleh server baru, tapi streaming
     terputus sesaat; jumlah profil berjalan disebut di dialog konfirmasi.
3. **Keamanan lokal**
   - Token sesi digenerate acak setiap server start (tanpa PIN harian). Halaman UI lokal
     menerima cookie `HttpOnly; SameSite=Strict`; endpoint `/api/*` dan `/extfiles/*`
     menolak request tanpa cookie itu atau dengan Origin asing (anti-CSRF/DNS-rebinding,
     melengkapi cek Host yang sudah ada). Setelah server restart, muat ulang halaman UI.
   - **🔐 Kunci password dashboard** (opsional): buat di dialog 🎨 Tampilan
     (bagian Password Dashboard) atau klik tombol 🔓 di header. Bila
     terpasang, semua aksi penting (update, hapus, aksi massal,
     Start/Stop/Login, set proxy, backup/restore, edit profil, pengaturan,
     tata letak, ekstensi, rotasi) butuh password — ditegakkan di server,
     bukan cuma UI; melihat dashboard/statistik tetap bebas. Sekali dibuka
     berlaku 15 menit, tombol header 🔒/🔓 untuk kunci sekarang. Hash
     scrypt+salt di `data/dashboard-lock.json` (tidak ikut git/backup).
     Lupa password: tutup aplikasi, hapus file itu, buka lagi.
   - Password proxy (termasuk yang tertanam di URL proxy) dan nilai cookies dienkripsi
     at-rest AES-256-GCM. Kunci digenerate sekali di mesin ini dan disimpan **di luar**
     folder aplikasi: `~/.profile-manager/secret.key` (bisa diubah lewat env
     `PM_SECRET_KEY_FILE`). Data lama plaintext tetap terbaca dan otomatis terenkripsi
     pada penyimpanan berikutnya.
   - **Penting:** jangan hapus file kunci itu — tanpa kunci, password/cookies terenkripsi
     tidak bisa dibaca. Saat pindah RDP, gunakan fitur Backup/Restore di aplikasi
     (file backup berisi data terdekripsi agar bisa dipindah; simpan file backup dengan
     aman), atau salin folder `data/` **beserta** file kuncinya.
4. **Paket kecil**
   - `.gitignore` menutup `profiles.json`, cookies, backup, file kunci/token, dan file
     sementara agar rahasia tidak ter-commit.
   - Deteksi geo tidak lagi memakai HTTP (ip-api.com) — sekarang HTTPS
     (ipapi.co dan ipwho.is).

## Catatan

- File backup hasil tombol "Backup" berisi password proxy dan cookies login dalam
  bentuk terbaca (untuk portabilitas antar-RDP): simpan dengan aman, jangan di-commit.
- Menutup aplikasi otomatis menyimpan cookies dan menutup semua profil.

## Pilihan browser

Profil bisa memakai salah satu dari 6 browser Chromium umum: **Chrome, Edge,
Brave, Opera, Opera GX, Vivaldi**.

- Pilihan per profil ada di Edit Profil → tab **Browser & FP**. Opsi
  "Ikuti default" memakai browser default global (selector **Browser default**
  di header dashboard, tersimpan di `data/settings.json`; bawaan: Chrome).
  Profil lama tanpa pilihan browser otomatis ikut default.
- Browser terdeteksi otomatis dari path install standar Windows
  (`Program Files`, `Program Files (x86)`, `%LOCALAPPDATA%`) dan registry
  App Paths. Browser yang tidak terinstall tampil abu-abu "(tidak terinstall)"
  dan tidak bisa dipilih.
- Start dan Login Manual memakai browser pilihan profil (semua flag profil,
  proxy, fingerprint, dan ekstensi tetap dipakai). Bila browser pilihan tidak
  ditemukan, Start fallback ke browser default, lalu Chrome, lalu Chromium
  bawaan Playwright. Login Manual tidak fallback: install dulu browsernya
  atau pilih yang lain.
- Catatan: Chrome dengan ekstensi tetap memakai Chromium bawaan Playwright
  (perilaku lama, agar ekstensi/Widevine jalan); Edge memakai channel `msedge`;
  Brave/Opera/Opera GX/Vivaldi memakai executable aslinya. Opera & Opera GX
  berbagi nama executable `opera.exe`, jadi deteksinya murni dari folder
  install (`Programs\Opera` vs `Programs\Opera GX`).
- Pilihan browser ikut tersimpan di Backup/Restore.

## Kunci browser per profil (🔒)

Agar profil yang login akun (mis. Google) di Chrome tidak pernah terbuka di
Edge/browser lain:

- **Login Manual otomatis mengunci**: browser yang dipilih saat Login Manual
  menjadi kunci profil (`browserLock`). Contoh: login Google manual pakai
  Chrome → profil terkunci Chrome.
- Tombol **🔓/🔒** di daftar profil dan di Edit Profil → Browser & FP untuk
  mengunci ke browser efektif saat ini atau membuka kunci (dengan konfirmasi).
- Selama terkunci: Start dan Login Manual **selalu** memakai browser kunci,
  mengabaikan pilihan per profil dan browser default global; selector browser
  di Edit Profil nonaktif; chip profil menampilkan 🔒.
- Bila browser kunci tidak terinstall, Start/Login Manual **gagal dengan pesan
  jelas** (tidak diam-diam fallback ke browser lain). Install browser itu
  atau buka kunci dulu.
- Kunci ikut tersimpan di Backup/Restore dan clone profil. Profil lama tanpa
  kunci berperilaku seperti sebelumnya.

## Statistik dashboard & warna negara aktif

- Tepat di bawah judul/header, **rata kiri 2 baris**, ada bar kecil:
  baris 1 **Profil aktif: 12/91 • CPU 45% • RAM 62% (12,4/20,0 GB)**,
  baris 2 chip jumlah profil aktif per negara
  (mis. `DE 5`, `FR 3`, titik warna kecil — tanpa emoji bendera yang di
  Windows tampil sebagai huruf dobel). CPU/RAM adalah beban seluruh
  mesin/VM tempat aplikasi jalan, diperbarui tiap 4 detik; di atas 85%
  angkanya berwarna peringatan.
- Tiap negara berwarna beda tapi lembut/tidak mencolok. Negara tampil
  berwarna bila minimal 1
  profilnya aktif — walau profil lain di negara itu mati — dan abu-abu
  bila tidak ada yang aktif. Warna yang sama dipakai di chip statistik,
  pill negara (angka aktif/total), judul grup, dan badge negara di baris
  profil. Nama negara yang tertulis beda/typo (mis. `sweeden`) otomatis
  digabung ke kodenya (`SE`) — normalisasi ini berlaku menyeluruh di
  server (load/save/restore/Pindah negara), jadi pill, grup, filter,
  statistik, dan rotasi menyatu (mis. `SE 9` + `sweeden 10` = `SE 19`)
  dan data lama tersimpan sebagai kode ISO. Aksi massal **Pindah
  negara** tetap tersedia untuk koreksi manual.
- Negara kosong (0 profil) bisa dihapus dari daftar lewat tombol
  **✕** di pill-nya atau **🗑 Hapus negara** di judul grup (dengan
  konfirmasi); profil tidak pernah ikut terhapus. Negara yang
  masih ada profilnya tidak bisa dihapus sebelum profilnya
  dipindahkan.

## Auto refresh dashboard

- Tombol **🔄 Auto refresh: ON/OFF** + pilihan interval **5/10/30/60 detik**
  di header dashboard. Pengaturan tersimpan di `data/settings.json`
  (bawaan: ON, 10 detik) dan ikut Backup/Restore.
- Saat aktif, daftar/status profil dan deteksi browser terinstall diperbarui
  berkala tanpa reload halaman. Indikator di header menampilkan hitung mundur
  dan jam refresh terakhir.
- Refresh **jeda otomatis** saat dialog/modal terbuka atau saat sedang fokus
  mengetik/memilih di input, lalu lanjut setelahnya — edit form tidak diganggu.

## Hapus History + cache per profil (🧹)

Tombol **🧹 History** di daftar profil menghapus **history + cache profil
itu saja**, setelah konfirmasi. Login tetap aman.

- **Dihapus:** file `History` (+journal), `Visited Links`, `Top Sites`,
  `Shortcuts`, dan folder cache (`Cache`, `Code Cache`, `GPUCache`,
  `DawnCache`/`GrShaderCache`/`ShaderCache`, `Service Worker/CacheStorage`
  & `ScriptCache`, `blob_storage`, `Media Cache`) di dalam folder profil
  (`data/profiles/<id>`, termasuk subfolder `Default/` bila ada).
- **Tidak dihapus:** cookies/login, bookmark, password/autofill
  (`Login Data`, `Web Data`), ekstensi, `Local Storage`/`Session Storage`,
  `IndexedDB`, `Preferences`, dan `Favicons` (sengaja dipertahankan agar
  ikon bookmark tetap tampil).
- Profil yang sedang terbuka (Start/Login Manual/timer aktif) ditolak:
  tutup profil dulu. File yang terkunci browser di luar aplikasi dilaporkan
  per file, file lain tetap dihapus, dan UI menampilkan berapa MB yang
  dibebaskan.

## Fingerprint (perbaikan konsistensi)

Prinsipnya tetap: **tiap profil beda** (seed sendiri, random saat profil baru /
🎲 Acak) dan **stabil tiap Start** (seed tersimpan; tidak diacak ulang saat
Start). Yang diperbaiki adalah hal yang tidak masuk akal / bocor:

- **User-Agent + Client Hints dari browser yang benar-benar jalan** dan versi
  executable terinstall-nya (bukan versi Chrome terbaru dari internet).
  Fallback browser ikut mengubah UA; Chrome+ekstensi yang memakai Chromium
  bawaan Playwright tidak lagi mengaku Google Chrome di Client Hints.
- **RAM terbaca situs maksimal 8 GB** (Chrome asli memotong `deviceMemory`
  di 8; iOS tidak punya `deviceMemory`). Generator acak memakai kelas
  perangkat (entry/main/high) agar core/RAM/GPU/layar berkorelasi realistis.
  Profil lama dinormalisasi saat Start tanpa mengubah seed-nya.
- **Canvas + audio noise halus** turunan seed besar: stabil dan sama pada
  panggilan berulang (`toDataURL`/`toBlob`/`getImageData`/`OffscreenCanvas`,
  AnalyserNode/AudioBuffer/OfflineAudioContext), tanpa mengubah canvas asli.
  Di profil **Brave** noise buatan dimatikan (andalkan farbling Brave).
- **Media devices / driver sound:** `enumerateDevices` menampilkan jumlah
  mic/speaker/kamera profil dengan label generik OS (mis. "Microphone
  (Realtek(R) Audio)") — nama driver asli PC tidak dibocorkan, dan label hanya
  muncul setelah izin seperti Chrome asli. `getUserMedia` **tidak disentuh**,
  jadi kamera/mic asli tetap bisa dipakai; setelah izin diberikan, situs yang
  membandingkan label `enumerateDevices` dengan track `getUserMedia` masih
  bisa melihat perbedaan nama perangkat.
- **Screen selaras** resolusi profil (`availWidth/Height`, `colorDepth`,
  DPR, `outerWidth/Height`); zoom memakai CDP page-scale, bukan CSS.
- **WebGL** parameter mengikuti kelas GPU yang diakui; **WebGPU dimatikan**
  (`--disable-features=WebGPU`) agar GPU asli tidak bocor.
- **Normalisasi** battery, connection, voices, permissions, storage,
  `navigator.language`; fonts juga dijaga di `measureText`.
- **Prefix [nama profil] di judul tab kini opsional** (bawaan mati, ada
  checkbox di Edit Profil → Browser & FP) karena terlihat oleh situs.
  Flag `--test-type` dan autoplay paksa dihapus.
- **Login Manual konsisten dengan Start:** UA, bahasa (geo IP), policy
  WebRTC, dan ukuran jendela yang sama.
- **Tanpa infobar unsupported flag:** flag
  `--disable-blink-features=AutomationControlled` tidak dipakai lagi karena
  memicu banner "You're using an unsupported command-line flag" di
  Chrome/Edge/Brave/Opera/Vivaldi. `navigator.webdriver` tetap `false`:
  `--enable-automation` bawaan Playwright diabaikan dan patch init script
  fingerprint tetap dipasang (frame utama & iframe; worker native `false`
  selama `--enable-automation` tidak dipakai). Login Manual juga bebas
  banner. Verifikasi: Start profil Edge/Chrome — tidak ada infobar di bawah
  address bar; di console situs tes, `navigator.webdriver` terbaca `false`.
- **WebRTC:** policy `disable_non_proxied_udp` berlaku juga mode direct
  (bukan hanya saat proxy); mode block juga menutup worker klasik.

Catatan: profil iOS tetap pada dasarnya rapuh (engine Chromium desktop
mengaku iPhone); untuk akun penting pakai profil Windows/Android.

### Format proxy, protokol HTTP/SOCKS5, dan cek ms

Proxy bisa di-copas dalam berbagai urutan format (contoh dummy), aplikasi
mengenali mana host:port dan mana username/password:

- `1.2.3.4:8080:user:pass` — host:port:user:pass
- `1.2.3.4:8080:pass:user` — urutan user/pass ambigu; saat **Cek proxy + ms**
  aplikasi mencoba urutan pertama, lalu tertukar bila gagal, dan menyimpan
  urutan yang berhasil
- `user:pass:1.2.3.4:8080` — user:pass:host:port
- `socks5://user:pass@host:port`, `user:pass@host:port`, `host:port`
- Host boleh IPv4 atau hostname; pemisah boleh titik dua, koma, titik koma,
  tab, spasi, atau pipa. Format yang tidak dikenali ditolak dengan pesan jelas.

Di Edit Profil → Proxy & Jaringan ada pilihan protokol **HTTP / SOCKS5 /
Otomatis** (teks copas yang mengandung `socks5://` otomatis memilih
SOCKS5). Hasil parse terdeteksi (host, port, username, password tersamar)
tampil di bawah kolom sebelum disimpan. Cek menguji **HTTP dan SOCKS5
sekaligus** dan menampilkan ms keduanya, mis. `HTTP 630 ms ⚡ · SOCKS5
850 ms`, plus IP keluar, negara/kota, dan ISP/DC. ⚡ = protokol yang
dipakai: pada **Otomatis** yang berhasil & tercepat; bila HTTP/SOCKS5
dipilih manual, protokol itu yang menentukan berhasil/gagal dan yang lain
hanya pembanding (gagal di satu protokol tampil ❌ di protokol itu saja).

**Set proxy massal** (Aksi Massal): tempel banyak baris proxy (mis. 30),
tiap baris langsung tampil sebagai baris yang bisa **diceklis untuk memilih
proxy mana yang dipakai** — sebelum atau sesudah **Cek ms**, dengan tombol
**Semua / Kosongkan / Hanya yang berhasil** dan penghitung "Dipilih X dari Y
proxy untuk N profil". Bawaan semua terpilih; setelah cek, yang gagal
otomatis tidak terpilih (ceklis manualmu tetap dipertahankan saat cek ulang).
**Terapkan** mengecek ms proxy pilihan saja lalu membaginya ke profil
terpilih (diblokir bila tidak ada yang dipilih); proxy yang gagal cek tidak
disimpan tanpa persetujuan. Pembagiannya mengikuti dua pengaturan di dialog:
**🌍 Sesuaikan negara profil** (bawaan ON) — profil hanya dapat proxy yang
negaranya sama persis (profil DE ← proxy DE, SG ← SG, tidak tercampur;
negara proxy diketahui dari hasil cek), negara tanpa proxy dilewati dan
dilaporkan namanya, tidak pernah dikasih proxy negara lain; dan **1 proxy
untuk X profil** (isi 1–50, mis. 5 atau 10) — satu IP dipakai bareng X
profil di negara yang sama sebelum pindah proxy berikutnya, proxy habis =
sisa profil dilaporkan belum kebagian (naikkan X bila mau dipakai lebih
banyak, X tidak dilampaui diam-diam). Pratinjau pembagian per negara tampil
di bawah daftar setelah **Cek ms**, mis. `DE 7 profil ← 2 proxy ISP
(proxy #3 → DE-01..DE-05 · proxy #7 → DE-06..DE-07) | GB 2 profil ← 0
proxy, dilewati`, dan ringkasan yang sama muncul setelah Terapkan. Tombol
**🏠 Hanya ISP** / **🖥 Hanya DC** memilih satu tipe saja (kadang butuh
ISP, kadang DC). Proxy tempelan juga bisa **disimpan ke daftar proxy
tersimpan** (panel 📦 di dialog, terpisah grup ISP / DC / Belum dicek,
tersimpan lokal di `data/proxy-pool.json` dengan password terenkripsi,
tidak ikut backup/git) dan dimuat lagi kapan saja tanpa tempel ulang;
yang belum dicek pindah grup otomatis setelah Cek ms. Daftar yang sama juga
bisa dibuka dari tombol **📦 Daftar Proxy** di header dashboard tanpa
memilih profil dulu (tempel → Cek ms → ceklis → 💾 Simpan terpilih/semua,
lihat hitungan per negara, cari/filter host/negara/tipe, muat/hapus per
proxy/grup). Tombol **Batal / Cek ms / Terapkan** ada di **atas dialog**
(sebelah judul) dan di bawah, selalu kelihatan tanpa scroll. Hasil cek tampil
rapi satu baris per proxy: `✅ #1  HTTP 630 ms ⚡  SOCKS5 850 ms  🇸🇬 SG
DC  host:port` (ms kedua protokol berwarna: hijau <500, kuning 500–1000,
oranye >1000; ⚡ = protokol terpakai, garis hijau = proxy tercepat),
dengan ringkasan berhasil/gagal/rata-rata ms protokol terpakai di atasnya; urutan hasil tetap
sesuai urutan input dan username/password proxy tidak ditampilkan. Password proxy tetap terenkripsi at-rest dan tidak pernah
ditampilkan plaintext. Proxy lama tanpa pilihan protokol dianggap HTTP.

**Pengaman wajib proxy (anti bocor IP):** ceklis **🛡 Wajib proxy** di Edit
Profil → Proxy & Jaringan, **bawaan ON** — termasuk profil lama, hasil
restore backup lama, dan profil restore cookie yang proxy-nya kosong
(field tidak ada = ON). Selama wajib proxy ON dan proxy kosong, profil
**tidak bisa dibuka sama sekali**: Start manual, Start massal (dilewati +
dilaporkan namanya), timer, rotasi negara, restart clean RAM, dan Login
Manual semua diblokir server-side dengan pesan jelas; baris profil
menampilkan **⚠ proxy kosong — Start diblokir**. Profil yang memang mau
Direct: matikan ceklis itu. Di dialog **Set proxy massal** ada ceklis yang
sama untuk profil terpilih. Proxy terisi tapi **mati/habis masa aktif**
juga tidak pernah fallback ke Direct: Start massal mengecek proxy dulu
(paralel 5 sekaligus, timeout 8 detik/profil) dan melewati yang mati,
sedangkan Start manual/timer/rotasi/clean RAM mengecek lewat deteksi geo
melalui proxy sebelum browser dibuka — gagal = Start diblokir, browser
tidak dibuka, IP asli tidak bocor. Kill switch yang menghentikan profil
karena proxy mati juga menghapus timer-nya, jadi tidak hidup lagi sendiri.

### Profil fresh + proxy langsung dituduh bot

Sebagian penyebabnya dari kode dan sudah dikurangi: flag otomasi Playwright
yang tak lazim dibuang (`--enable-automation`, popup-blocker mati,
phishing-detection mati, metrics-only, dll), first-run/default-browser/
search-engine-choice tidak muncul, UA sesuai engine, timezone-bahasa-GPS
mengikuti IP proxy (Start gagal bila geo gagal, bukan diam-diam mismatch),
WebRTC tidak membocorkan IP asli/lokal, dan tab pemulihan dibuka berurutan
bukan serentak.

Faktor **di luar kode** yang tidak bisa dihilangkan dari aplikasi ini:

- **Reputasi IP proxy**: IP datacenter/hosting, IP yang dipakai banyak orang,
  atau IP yang pernah dipakai spam hampir selalu ditandai bot/captcha oleh
  Google dkk, sebagus apa pun fingerprint-nya. Proxy residential/mobile yang
  bersih jauh lebih menentukan daripada fingerprint.
- **Profil tanpa riwayat**: profil fresh tidak punya history, cookies lama,
  bookmark, atau sesi login bertahap seperti pengguna nyata. Akun/profil baru
  yang langsung melakukan aksi sensitif wajar dicurigai; pemanasan bertahap
  (browsing normal beberapa hari) adalah faktor perilaku, bukan kode.
- **Jejak CDP/Playwright** (mis. `Runtime.enable`) tidak bisa dihilangkan
  sepenuhnya selama browser dikendalikan Playwright.
- Kecepatan/ pola aksi (klik sangat cepat, banyak akun dari IP sama) juga
  sinyal perilaku di sisi situs.

### Monitor RAM & RAM guard (mode Ringan / Bertahap / Penuh)

Streaming lama (mis. Spotify) membuat RAM tab Chromium membesar terus.
Dashboard menampilkan **RAM per profil berjalan + RAM puncak** sesi ini di
kolom Status (pohon proses browser profil itu), **bergerak seperti Task
Manager**: ter-update tiap ±2,5 detik dengan transisi angka halus
(angka saja, tanpa grafik), terpisah dari Auto
refresh dashboard (tetap bergerak walau Auto refresh OFF; jeda saat dialog
edit terbuka). Agar CPU RDP tidak terbebani, server memakai satu query
ringan untuk semua profil berjalan per sampel dan hanya memetakan ulang
pohon proses tiap ±15 detik. RAM puncak direset saat Start manual — pakai
angka puncak itu untuk menganalisa bengkaknya di berapa, lalu isi batas
sendiri.

**Metrik RAM:** di Windows memakai **Private Working Set** per proses
(`Win32_PerfFormattedData_PerfProc_Process.WorkingSetPrivate`), metrik
yang sama dengan kolom Memory Task Manager per grup proses, dijumlah
hanya untuk pohon proses profil itu (browser pribadi di luar profil tidak
ikut). Angka lama yang menjumlah `WorkingSetSize` mentah menghitung
shared pages antar-proses Chromium berulang sehingga membengkak jauh di
atas Task Manager — **angka sekarang akan lebih kecil dan mendekati Task
Manager, jadi batas RAM lama mungkin perlu diturunkan/disesuaikan**.
Di Linux/macOS metriknya RSS dari `ps` (shared pages ikut terhitung,
angkanya cenderung lebih besar dari Private Working Set).

**Batas RAM angka manual:** global di header (input MB bebas **256–16384**,
padanan GB tampil di sampingnya; bawaan 2048 MB) dan override per profil di
Edit Profil → Timer & Lainnya (kosong = ikut global). Tidak terpaku pilihan
0,5–8 GB lagi.

**Popup setting di Aksi Massal:** tombol **🧠 RAM Guard** di bar Aksi
Massal membuka popup ON/OFF + mode + batas MB dengan tombol **Simpan**,
cakupannya bisa profil terpilih (checkbox), semua profil (override per
profil, termasuk opsi ikuti global/hapus override), atau global default;
bila tidak ada profil terpilih, popup membuka cakupan global. Popup,
header, dan Edit Profil memakai sumber data yang sama (global di
settings, override di profil), simpan langsung berlaku tanpa restart
aplikasi. Header dipertahankan sebagai akses ON/OFF cepat global.

**Pilihan mode** (global di header, override per profil; bawaan **Bertahap**,
setting lama tanpa mode otomatis Bertahap dengan batas lama tetap). RAM guard
bawaan tetap **nonaktif** sampai dinyalakan. Aksi hanya bila RAM melewati
batas terus-menerus ±30 detik (sampel 2,5 detik tidak membuat guard
sensitif terhadap lonjakan sesaat):

- **Ringan** — refresh tab streaming/aktif saja; profil/browser **tidak
  ditutup**, timer/looping tidak disentuh sama sekali, beban prosesor kecil.
  Tab dengan dialog terbuka/form terisi dilewati. Cooldown 3 menit.
- **Bertahap** — refresh tab dulu; bila cek berikutnya RAM masih di atas
  batas, baru restart bersih. Paling tidak mengganggu kefungsian profil.
- **Penuh** — langsung restart bersih: URL tab & cookies disimpan, browser
  ditutup rapi (kill pohon proses hanya bila tutup timeout 15 detik),
  **cache saja** dibersihkan (history/cookies/login tidak disentuh), profil
  Start lagi (browser terkunci/fingerprint/proxy sama), tab dibuka kembali.
  Paling bersih, tapi prosesor berat sesaat dan streaming terputus/reload.

Pengaman: cooldown restart 10 menit, maks 3 restart/jam dan maks 6 aksi
guard/jam, tidak bertindak saat Login Manual, Stop membatalkan restart,
kegagalan dicatat di dashboard tanpa loop. Aksi terakhir (mode, waktu, RAM
sebelum) tampil di kolom Status.

Koordinasi **timer looping** tidak berubah: restart penuh/bertahap hanya di
dalam periode nyala yang sama, fase jeda/off tidak dihidupkan di luar
jadwal, sisa waktu dan hitungan looping tidak direset, restart dilewati bila
timer sebentar lagi mematikan profil. Mode Ringan tidak menyentuh timer.

⚠ Refresh/restart memuat ulang tab: streaming bisa terputus dan pekerjaan
belum tersimpan di tab itu bisa hilang (form terisi dideteksi dan dilewati
di mode Ringan/Bertahap tahap pertama).

### Timer acak buka/tutup (menit)

Di Edit Profil → Timer & Lainnya dan popup ⏱ Timer (per profil /
Aksi Massal) ada isian manual dalam **menit** (boleh desimal, mis.
0.5): **Random buka dari–sampai** dan **Random tutup dari–sampai**.
Bawaan **0–0 = mati**, perilaku lama tidak berubah sampai diisi.

Jeda acak ditambahkan ke durasi dasar timer: profil ditutup
sesudah Nyala + acak tutup, dan nyala lagi sesudah Jeda + acak
buka. Tiap profil mengundi angka sendiri di dalam range-nya, jadi
buka/tutup menyebar dan tidak serentak. Range yang sama dipakai
**Start/Stop massal** sebagai jeda sebelum aksi (dieksekusi
berurutan sesuai waktu jatuh tempo); Start/Stop manual satu profil
tetap langsung dan membatalkan jeda massal yang pending. Jeda yang
terpilih tampil di kolom Status (🎲 acak X mnt / hitung mundur
buka-tutup acak). Setting ikut tersimpan, ter-clone, dan masuk
Backup/Restore (backup lama tanpa field ini terbaca 0–0).

### Makro Spotify Web (non-pause, artis follow+like, auto play clean RAM)

Tiap profil punya ceklis **Auto ON Makro** di barisnya. Mencentang
membuka popup untuk memilih makro mana saja yang aktif; tombol 🎵 di
baris profil membuka popup yang sama, dan tombol **🎵 Makro** di
**Aksi Massal** menerapkannya ke profil terpilih atau semua profil
sekaligus (isian artis di popup massal kosong = artis tiap profil
tetap). Pilihan makronya:

- **Non-pause** — bila Spotify Web ke-pause, makro menekan tombol
  play lagi (dicek berkala, ada jeda agar tidak klik beruntun).
  Pause manual pun akan di-play lagi selama makro ini ON.
- **Masukin artis & lagu** — isian artis bisa satu atau banyak,
  dipisah koma / baris baru (mis. `manda mendoan, han feng tenzu`),
  diisi di popup atau Edit Profil → Timer & Lainnya, plus **jumlah
  lagu per artis** yang di-like (1–10, bawaan 5 lagu teratas).
  Makro mengunjungi halaman tiap artis satu-satu, menekan **Follow**
  bila belum follow (tidak pernah unfollow), me-like lagu teratasnya
  (yang sudah di-like tidak di-unlike), lalu membuka **Lagu yang
  Disukai** dan menekan Play. Alur penuh ini jalan saat Start dan
  bila daftar artis / jumlah lagu diubah.
- **Auto play habis clean RAM** — sesudah RAM guard me-refresh tab
  (mode Ringan/Bertahap) atau restart bersih (Bertahap/Penuh),
  makro langsung play dari **Lagu yang Disukai** bila daftar artis
  tidak berubah sejak alur penuh terakhir selesai, jadi clean RAM
  tidak mengulang kunjungan halaman artis. Bila makro artis OFF,
  makro cukup menekan play lagi pada tab yang ada.

- **Shuffle + Looping ON** — makro memastikan Shuffle aktif dan
  Repeat = **repeat all** (looping konteks, bukan repeat one) saat
  play dimulai, dan mengeceknya ulang berkala; bila berubah mati
  atau jadi repeat one, makro memperbaikinya. Tombol tidak
  ditemukan = dicatat di Status, play tetap jalan. Ceklis ini
  **bawaan ON** untuk profil yang makronya sudah aktif; hilangkan
  ceklisnya di popup/Edit Profil bila tidak mau.
- **Daftar lagu untuk di-like (opsional)** — isian di popup makro
  dan Edit Profil: satu lagu per baris, format `Judul Lagu` atau
  `Judul Lagu - Nama Artis` (satu baris dipisah koma juga bisa).
  Bila diisi, makro mencari tiap lagu, memilih hasil yang judulnya
  paling cocok (dan artisnya, bila disebut), lalu Like bila belum
  di-like — menggantikan like top lagu per artis. Bila kosong,
  perilaku lama tetap: like lagu teratas per artis (bawaan 5).
  Urutannya: follow artis → like daftar lagu/top-N → Lagu yang
  Disukai → Shuffle+Looping ON → Play. Hasil per lagu (ketemu+
  like / sudah like / tidak ketemu) tercatat di log & Status.

Play dibuat tahan lambat: browser dibuka dengan kebijakan autoplay
tanpa klik manual (`--autoplay-policy=no-user-gesture-required`),
dan makro mencoba play sampai ±80 detik dengan jeda membesar
(header Lagu yang Disukai → baris lagu pertama → tombol play bar
bawah), mengecek ulang keadaan sesudah tiap klik agar tidak
mem-pause yang sudah jalan, menutup banner cookie, dan me-reload
halaman sekali bila player tidak muncul. Status per profil
menampilkan ▶ play terkonfirmasi / ⏳ mencoba play / ⚠ gagal play
+ alasannya, atau ⚠ Spotify belum login.

Syaratnya profil sudah login Spotify Web (Login Manual tidak
menjalankan makro). Bila belum login, artis/lagu tidak ditemukan,
atau tombol tidak ditemukan, makro dilewati/dilaporkan dan
alasannya tampil di kolom Status. Bawaan makro lain OFF
(Shuffle+Looping bawaan ON seperti di atas).

## Ekstensi: suntik dashboard + pasang langsung

- Ekstensi yang disuntik dari dashboard (tombol 🧩 Ekstensi) dan ekstensi
  yang dipasang langsung di profil dari Web Store bisa jalan **bersamaan**
  saat Start maupun Login Manual.
- Bila ekstensi yang sama (ID sama) sudah terpasang langsung di profil,
  versi langsung yang dipakai dan suntikannya dilewati agar tidak duplikat.
  Data/akun ekstensi sama-sama tersimpan di folder profil.
- **Update ekstensi aman:** tombol ↻ Update (Store), Reload (lokal dari
  path), atau upload ulang ZIP/folder ekstensi lokal yang sama hanya
  mengganti file kode ekstensi. Storage ekstensi di profil
  (`Local Extension Settings`, IndexedDB ekstensi) dan cookies akun situs
  tidak dihapus. Upload ulang ekstensi lokal dengan nama sama memakai ulang
  ID lama agar akun di dalamnya tidak mulai dari nol.
- Menghapus ekstensi dari dashboard melepasnya dari semua profil, tetapi
  data ekstensi di folder profil tidak ikut terhapus; pasang lagi ekstensi
  yang sama untuk memakai datanya kembali.
- **Backup data ekstensi:** dialog Backup/Restore punya centang
  "Sertakan data ekstensi" (bawaan aktif). Backup lalu membawa folder
  ekstensi dashboard + storage ekstensi tiap profil, sehingga pindah RDP
  akun/wallet/2FA ikut terbawa. File backup seperti itu **sangat sensitif**
  (berisi wallet/2FA dan cookies): simpan aman, jangan dibagikan/di-commit.
  Seed phrase wallet tetap wajib disimpan di luar aplikasi.
- Catatan: Chrome dengan ekstensi suntik memakai Chromium bawaan Playwright
  (agar ekstensi/Widevine jalan); browser lain memakai executable aslinya.

## Log update

Ringkasan semua update per tanggal ada di [CHANGELOG.md](CHANGELOG.md).
