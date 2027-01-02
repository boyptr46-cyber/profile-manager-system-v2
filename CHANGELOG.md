# Log Update — Profile Manager Versi 2

Catatan ringkas update aplikasi. Bila butuh tahu apa yang berubah dan cara
pakainya, lihat file ini. Tanggal memakai waktu Indonesia (WIB).

## 2027-01-02

### Konsensus geo, beda bacaan tidak memblokir (v133)
- Perintah Noah nomor 2 (tanpa tombol Whoer): kasus IP terbaca LT
  padahal proxy/YouTube DE.
- detectGeo bertanya 3 sumber paralel lewat proxy sama: ipapi.co,
  ipwho.is, geojs; konsensus mayoritas, negara proxy dipakai bila
  ada sumber membenarkannya. Timezone/locale/GPS ikut negara terpilih.
- Beda bacaan antar sumber = peringatan kuning menyebut bacaan tiap
  sumber, Start tetap jalan (termasuk kill-switch/auto-ganti proxy).
- Semua sumber sepakat negara lain = peringatan keras, Start ditahan
  sampai Noah klik "Tetap pakai XX" satu kali, tersimpan per profil.
- Proxy mati/kosong tetap fail-closed.

### Kualitas profil anti-bot (v132)
- Perintah Noah pilihan 4 atas audit kualitas profil; dikerjakan
  di atas v131, tanpa akses RDP.
- Client Hints: restore sesi ditahan, tab lama dibuka manual
  sesudah override UA metadata siap.
- Dedicated worker dipatch prelude fingerprint konsisten.
- OS beda host peringatan keras + pill; profil baru pill pemanasan.
- Ekstensi: jeda klik acak, cek/sinkron berjitter.
- WebGPU trade-off ditulis jujur di dashboard.


### Profil baru blank, tidak auto URL Spotify (v131)
- Perintah Noah: profil baru kenapa auto URL ke Spotify padahal
  sudah bersih, harusnya blank tidak ada perintah URL masuk profil.
- Penyebab: platform default profil baru Spotify dan Kunci
  Shuffle+Loop+Play global ON, jadi Start memaksa tab pertama ke
  beranda Spotify walau ekstensi profil OFF.
- Perbaikan: profil baru musicAutoUrl OFF eksplisit, Start blank
  (about:blank). URL musik otomatis hanya bila Noah mengisi URL
  awal, menetapkan platform eksplisit, atau menyalakan ekstensi
  platform itu ON. Profil lama tidak diubah diam-diam.

## 2027-01-02

### Profil baru bersih, ekstensi default OFF (v130)
- Perintah Noah: pas pembuatan profil kenapa ekstensi Spotify auto
  aktif, harusnya profil bersih tidak ada settingan menyantol.
- Penyebab: toggle kosong dianggap ikut platform, dan profil baru
  platform-nya Spotify, jadi Spotify Ext terbaca ON.
- Perbaikan: profil baru default Spotify Ext OFF dan YT Musik Ext
  OFF eksplisit. Ekstensi hanya dipasang bila dinyalakan ON.
  Profil lama tidak diubah diam-diam.

## 2027-01-02

### Tombol ON/OFF ekstensi per profil (v129)
- Perintah Noah: di tiap profil ada tombol ON/OFF ekstensi Spotify
  dan ON/OFF ekstensi YT Music. Profil auto memasang ekstensi yang
  ON saat Start, yang OFF tidak dipasang.
- Default toggle kosong mengikuti platform musik profil, jadi
  perilaku lama tidak berubah. Berlaku Start berikutnya.

## 2027-01-02

### Password/Tampilan/+Profil sejajar Backup, area bawah luas (v128)
- Perintah Noah: tombol Password, Tampilan, dan + Profil baru
  disejajarkan sebaris dengan Backup/Restore dan Rotasi Grup di
  menu global, header lebih padat rapi, area profil bawah lebih
  luas (lebar maksimum 1680px).
- Tampilan saja: setting, angka, toggle, dan handler tidak berubah.

## 2027-01-02

### Timer Global & Stop Semua ke atas, Ekstensi bawah hilang (v127)
- Perintah Noah: Timer Global dan Stop Semua dipindah dari sub menu
  Aksi Massal ke menu global atas. Tombol Ekstensi di sub menu
  bawah dihilangkan dari tampilan; tombol Ekstensi di menu global
  atas tetap ada.
- Tampilan saja: setting, angka, toggle, dan handler tidak berubah.

## 2027-01-02

### Mode Ringan sejajar RAM Guard, tombol Kontrol Spotify/YT Musik (v126)
- Perintah Noah: Mode Ringan dipindah sebaris rapi dengan RAM Guard
  di menu global. Tombol "🎧 Spotify" menjadi "🎧 Kontrol Spotify"
  dan "▶ YouTube Music" menjadi "▶ Kontrol YT Musik", termasuk
  judul panelnya.
- Tampilan saja: setting, angka, toggle, dan handler tidak berubah.

## 2027-01-02

### Menu global rapi: 1 tombol Spotify, kontrol YT Music di tombolnya (v125)
- Perintah Noah: kontrol Spotify yang berceceran di menu global
  (Kunci Shuffle+Loop+Play, Play ulang paused, Follow Artis)
  dikemas menjadi 1 tombol "🎧 Spotify" yang membuka panel
  berisi ketiganya. Kontrol YouTube Music tetap di dalam tombol
  "▶ YouTube Music" (daftar Manda/Han), tidak berceceran.
- Setting, angka, dan toggle tidak berubah; tombol lama dipindah
  utuh ke panel, handler sama. Tambah kemasan, bukan ganti.

## 2027-01-01

### YouTube Music tanpa akun, modul terpisah dari Spotify (v124)
- Perintah Noah: pindah dari Spotify ke YouTube Music tanpa akun,
  1 dashboard dengan modul Spotify dan YT Music terpisah, list
  terpisah, tiap profil memilih platformnya.
- Tombol dashboard baru "▶ YouTube Music": dua daftar terpisah —
  Manda Mendoan (1 profil, playlist artis, play/shuffle/repeat
  all) dan Han Feng Tenzu (1 profil, 4 single dicari satu-satu
  lewat pencarian YT Music lalu antrean/play/shuffle ON/repeat
  all ON). Ceklis profil lalu tetapkan: Spotify / YT Manda /
  YT Han. Berlaku pada Start berikutnya.
- Ekstensi bawaan baru YouTube Music Lock disuntik otomatis ke
  semua profil tanpa load manual; Spotify Lock diam di profil
  YT Music dan sebaliknya. Profil YT Music mendarat di
  music.youtube.com tanpa login, tab Spotify lama tidak dibuka.
- Shuffle/repeat dibaca state-nya dulu: yang sudah ON/all tidak
  diklik. Paused diputar lagi. Melenceng dari daftar (2x cek)
  antrean dibangun ulang. Fase/status/gagal tampil di tombol
  kecil di halaman YT Music, tidak diam.
- 1 proxy 1 profil tetap seperti sebelumnya. Proxy untuk
  YT Music belum teruji live; uji di RDP: update dari GitHub,
  restart profil sekali, tetapkan 1 profil YT Manda dan
  1 profil YT Han, Start, cek antrean + shuffle/repeat ON.

## 2026-12-31

### Buka/refresh lewat beranda dulu, baru Liked Songs (v123)
- Permintaan Noah: refresh radar ke beranda
  https://open.spotify.com/ dulu lalu ke Liked Songs, karena
  langsung Liked Songs terkadang blank atau "something wrong".
- Profil Start (Lock ON) sekarang mendarat di beranda sebagai tab
  pertama; sesudah beranda termuat ekstensi meneruskan ke Liked
  Songs sekali, lalu klik tombol hijau + lock seperti biasa.
  Kembali ke beranda manual di tengah sesi tidak dibounce.
- Refresh radar diam/blank dan reload watchdog iklan juga lewat
  beranda dulu, bukan reload halaman Liked Songs yang macet itu.
- Cara pakai: update dari GitHub, restart profil sekali agar
  ekstensi v123 masuk.

### Radar diam/blank auto refresh (v122)
- Permintaan Noah: harus ada radar kalau tidak jalan/blank/tidak
  ada suara play, auto refresh, jangan diam ketika ekstensi sudah
  berjalan atau macet.
- Radar mengecek tiap 10 detik: lagu benar-benar main dibuktikan
  progress bergerak. Diam/blank/macet melewati ambang (blank 25
  detik, diam 40 detik) sesudah klik Play/tarik biasa gagal ->
  auto refresh. Tombol gembok menampilkan tanda radar saat diam.
- Aman: Lock OFF atau makro Follow Artis jalan = radar diam,
  iklan dipegang watchdog iklan, lagu main normal tidak diganggu,
  cooldown refresh 60 detik dan batas 5x beruntun lalu jeda.
- Cara pakai: update dari GitHub, restart profil sekali agar
  ekstensi v122 masuk.

### Awal buka profil langsung klik hijau + lock (v121)
- Laporan Noah: awal buka profil looping/shuffle disable, ekstensi
  tidak merespon, harus klik tombol hijau manual; sesudah diklik
  lalu close-buka lagi berfungsi.
- Penyebab: label tombol hijau bahasa profil (mis. Jerman
  "Lieblingssongs abspielen", kata play di belakang) tidak terbaca,
  jadi tombol hijau dilewati. Sekarang data-testid play-button +
  hijau + besar cukup bukti, label semua bahasa dikenali, dan
  belum ada lagu = diam harus diklik.
- Cek beruntun singkat di awal buka (1,5-16 detik) lalu kembali
  10 detik hemat RAM, supaya shuffle/loop yang tadinya disabled
  langsung terkunci sesudah lagu termuat. Sinkron dashboard yang
  menggantung tidak lagi membuat ekstensi diam selamanya.
- Cara pakai: update dari GitHub, restart profil sekali agar
  ekstensi v121 masuk.

### Watchdog iklan semua bahasa, stuck langsung next/reload (v120)
- Laporan Noah: iklan Spotify bahasa Jerman ("Werbung") stuck
  di ujung (0:30/0:30), tidak next, watchdog tidak jalan.
- Penyebab: deteksi iklan cuma mengenali Advertisement/Iklan,
  jadi iklan profil bahasa lain tidak pernah dikenali. Sekarang
  kata iklan semua bahasa profil dikenali (Werbung, Publicidad,
  Publicite, Annuncio, Reclame, Reklam, dll) dari now-playing,
  judul tab, dan metadata.
- Eskalasi dipercepat: iklan beku/di ujung >20 detik dicoba
  tombol Next sekali, masih beku >40 detik reload (dulu 75
  detik, jeda reload 5 menit -> 2 menit). Klik Play iklan pause
  gagal 2x juga eskalasi reload, tidak berputar selamanya.
  Iklan normal yang progress-nya jalan tidak diganggu.
- Cara pakai: update dari GitHub, restart profil sekali agar
  ekstensi v120 masuk.

### Auto cek ekstensi 10 detik, hemat RAM (v119)
- Permintaan Noah: auto cek ekstensi 10 detik, tidak membebani RAM.
- Ekstensi Kunci Shuffle+Loop+Play dulu mengecek tiap 3 detik dan
  sinkron on/off tiap 5 detik di tiap profil. Sekarang keduanya
  10 detik. Cek pertama tetap 1,5 detik sesudah halaman termuat,
  jadi profil baru Start tetap langsung play dan terkunci.
- Kerja berulang tiap cek juga dikurangi: tombol gembok hanya
  disentuh bila teksnya berubah, dan cache daftar Liked Songs
  hanya ditulis/dibaca ulang bila isinya berubah (dulu
  parse+tulis localStorage tiap cek di semua profil).
- Akibat jujurnya: reaksi ekstensi paling lambat sekitar
  10-20 detik (mis. lagu melenceng ditarik balik, shuffle/loop
  yang lepas dikunci ulang), bukan lagi 3-6 detik. Fungsi tidak
  ada yang dihilangkan.
- Cara pakai: update dari GitHub, restart profil sekali agar
  ekstensi v119 masuk.

### Penjaga Liked Songs semua halaman + label IP proxy (v118)
- Permintaan Noah: penjaga jalan di semua halaman Spotify, lagu
  melenceng langsung ditarik balik tanpa nunggu beres, dan IP
  proxy dilabeli di ekstensi dekat ikon gembok.
- Dulu penjaga hanya menilai di halaman Liked Songs; di beranda
  lagu melenceng tidak ditarik. Sekarang daftar Liked Songs
  di-cache tiap halaman itu terbuka, jadi di halaman mana pun
  lagu di luar daftar terdeteksi melenceng dan ditarik balik
  (pindah ke Liked Songs lalu play dari sana) dalam hitungan
  detik. Lagu Liked yang diputar dari album/pencarian tidak
  ditarik; cache belum lengkap diverifikasi dulu di halaman
  Liked Songs sebelum menarik.
- Tombol gembok ekstensi sekarang menampilkan label proxy profil
  ini (negara + host:port, protokol di tooltip) supaya terlihat
  proxy yang mana. Username/password proxy tidak ditulis ke
  ekstensi. Label mengikuti proxy saat profil Start; switch
  proxy berlaku Start berikutnya seperti sebelumnya.
- Cara pakai: update dari GitHub, restart profil sekali agar
  ekstensi v118 masuk.

### Switch HTTP/SOCKS5 semua proxy, setting tersimpan (v117)
- Permintaan Noah: semua proxy bisa switch SOCKS5 atau HTTP,
  lalu settingannya disimpan.
- Di Daftar Proxy tiap proxy tersimpan sekarang ada switch
  HTTP | SOCKS5 | Auto, plus tombol Semua HTTP / Semua SOCKS5 /
  Semua Auto. Klik = langsung tersimpan per proxy, dan semua
  profil yang memakai proxy itu ikut berubah protokolnya
  (berlaku Start berikutnya bila profil sedang jalan).
- Proxy tempelan baru juga punya switch per baris; pilihan itu
  dipakai saat Cek proxy, Save, dan Terapkan ke profil.
- Pilihan manual tidak ditimpa cek otomatis/cek kesehatan:
  proxy yang diset SOCKS5 tetap SOCKS5 walau HTTP lebih cepat,
  sampai user sendiri yang switch. Auto = yang berhasil tercepat.
- Cek ms tetap menampilkan HTTP dan SOCKS5 sekaligus untuk
  perbandingan, sesuai protokol tersimpan tiap proxy.
- Cara pakai: update dari GitHub, buka Daftar Proxy, klik
  HTTP/SOCKS5/Auto di baris proxy. Tidak perlu restart server.


### Mode Ringan banyak profil seperti GoLogin (v116)
- Permintaan Noah: profil dimodifikasi ringan seperti GoLogin,
  tanpa menghilangkan fungsi, tanpa jadi terdeteksi, dan bisa
  dikembalikan ke pengaturan awal bila banyak trouble.
- Tombol dashboard baru "🪶 Mode Ringan: ON/OFF" (bawaan ON).
  OFF = kembali persis pengaturan awal mulai Start berikutnya;
  data, cookie, dan profil yang sedang jalan tidak disentuh.
- Yang diringankan hanya beban latar yang tidak terlihat situs:
  mode background sesudah tutup, crash reporter, aplikasi bawaan,
  hang monitor, prompt repost, upload metrik, service autorun,
  cache disk/media per profil dibatasi 64 MB, proses renderer
  dibatasi + per-situs, pelaporan domain reliability dan ping
  auditing mati, cache halaman belakang/hints optimasi/saran feed
  tab baru/hitung oklusi jendela mati.
- TIDAK diubah: User-Agent, fingerprint, bahasa, WebGL/GPU,
  cookie, ekstensi, Widevine/DRM, sync, translate, cast,
  safe browsing, autofill. Chrome asli tetap dipakai (bukan
  Chromium "test"), ekstensi tetap masuk otomatis.
- Beban server dikurangi: cookie berkala 15 detik dan tidak
  ditulis ulang bila isinya sama, monitor RAM efektif 5 detik
  (discovery 30 detik) selama Mode Ringan ON.
- Cara pakai: update dari GitHub, restart profil agar flag ringan
  masuk. Bila trouble, klik Mode Ringan jadi OFF lalu Start ulang
  profilnya; tidak perlu hapus data apa pun.


### Ms cek proxy realistis (v115)
- Laporan Noah: proxy yang sama di GoLogin tampil ~250 ms dan
  speedtest ping 304 ms, tapi daftar proxy Profile Manager
  menampilkan 2754-6369 ms.
- Penyebab: ms lama = total request HTTPS geo (ipapi + cek silang
  datacenter) lewat proxy, bukan latensi proxy-nya.
- Sekarang ms = waktu koneksi TCP ke server proxy (2 percobaan,
  ambil tercepat), seperti Check Proxy GoLogin. Geo tetap dicek
  untuk IP/lokasi, tapi tidak ikut dihitung ke ms.
- Cara pakai: update dari GitHub, lalu Cek proxy lagi agar angka
  ms tersimpan terbarui.

### Penjaga melenceng Liked Songs diperbaiki (v114)
- Laporan Noah (screenshot): Liked Songs 12 lagu, lagu yang main
  tidak ada di daftar, shuffle mati, Lock ON, tapi penjaga
  melenceng v113 gagal menarik balik.
- Penyebab 1: tombol hijau lagi berlabel Pause (lagu salah sedang
  main), jadi klik tombol hijau cuma mem-pause lagu salah itu,
  bukan memulai Liked Songs; putaran berikutnya lagu salah jalan
  lagi. Sekarang tarik-balik: tombol hijau Play diklik (memulai
  Liked Songs), tombol hijau Pause berarti klik tombol play salah
  satu baris Liked Songs (acak) supaya context pindah ke Liked
  Songs. Catatan Noah: tombol hijau itu meneruskan lagu, jadi
  jangan asal klik bila lagu masih di daftar -- keadaan di jalur
  tetap nol klik, dibuktikan harness.
- Penyebab 2: Smart Shuffle aktif menyisipkan lagu rekomendasi
  bukan Liked Songs dan labelnya terbaca shuffle ON, jadi tidak
  pernah dimatikan. Sekarang Smart Shuffle dikenali dan
  diturunkan ke shuffle biasa (smart -> off -> on).
- Deteksi melenceng diperkuat: judul lagu dari mediaSession
  dibandingkan ke judul baris (cadangan bila link track
  now-playing tidak terbaca), daftar kecil (<=30 lagu) yang
  barisnya belum termuat semua karena virtual list kini dugaan
  melenceng sesudah 3 putaran berturut, dan hitungan konfirmasi
  tidak lagi direset kedipan render. Jeda tarik-balik 60 -> 25
  detik.
- Penanda ekstensi naik: dataset.pmSpotifyLock=v114, manifest
  ekstensi 1.5.0.
- Cara pakai: update dari GitHub, lalu restart profil sekali agar
  ekstensi v114 masuk. Uji live di RDP Noah belum terkonfirmasi.

### Restore pages auto-tutup, profil langsung Liked Songs, on/off sinkron ekstensi (v113)
- Laporan Noah (screenshot): notif "Restore pages? Chrome didn't
  shut down correctly" muncul di browser profil; minta auto-close
  di ekstensi, profil terbuka langsung masuk
  https://open.spotify.com/collection/tracks, dan on/off yang
  sinkron di ekstensi.
- Restore pages: dialog itu UI Chrome, bukan halaman web, jadi
  ekstensi tidak bisa mengklik tutupnya. Dicegah munculnya dari
  akarnya: sebelum Start/Login Manual profil ditandai keluar
  bersih di Preferences (exit_type Normal + exited_cleanly) dan
  launch mengirim --disable-session-crashed-bubble +
  --hide-crash-restore-bubble. Hasilnya notif tidak muncul lagi,
  bukan ditutup sesudah muncul.
- Profil langsung Liked Songs: bila Kunci Shuffle+Loop+Play ON,
  tab pertama profil yang Start dipaksa ke
  https://open.spotify.com/collection/tracks (walau sesi Chrome
  memulihkan tab lain); tab riwayat/URL awal lain tetap dibuka
  sesudahnya. Lock OFF = perilaku lama.
- On/off sinkron: ekstensi bawaan sekarang SELALU disuntik ke
  semua profil; yang di-on/off adalah aksinya. Keadaan dibaca
  live dari dashboard tiap 5 detik (endpoint khusus
  /ext-sync/spotify-lock, hanya boolean enabled, Origin dibatasi
  persis open.spotify.com), dan ada tombol kecil "🔒 Lock:
  ON/OFF" di halaman Spotify yang mengubahnya balik. Mengubah
  toggle di dashboard ATAU di ekstensi langsung berlaku di semua
  profil yang jalan tanpa restart. OFF = ekstensi diam total,
  tidak klik apa pun.
- Penanda ekstensi naik: dataset.pmSpotifyLock=v113, manifest
  ekstensi 1.4.0.
- Cara pakai: update dari GitHub, lalu restart profil sekali agar
  ekstensi v113 masuk; sesudah itu on/off sinkron tanpa restart.
  Uji live di RDP Noah belum terkonfirmasi.

### Label "test" di browser profil dihilangkan, profil kembali Chrome asli (v112)
- Laporan Noah: profil ada label test terus di browser profil dan
  profil tidak jalan, karena ada ekstensi.
- Penyebabnya ketemu: label "test" itu Chrome for Testing, yaitu
  Chromium bawaan Playwright. Kode lama memaksa profil Chrome yang
  memakai ekstensi suntik pindah ke Chromium bawaan itu (karena
  Chrome asli >=137 mengabaikan --load-extension). Sejak v107
  ekstensi bawaan Kunci Shuffle+Loop+Play selalu disuntik ke semua
  profil, jadi SEMUA profil Chrome kena label test terus-menerus
  dan tidak jalan seperti Chrome asli (cookie/Widevine tidak
  konsisten dengan Login Manual).
- Perbaikan: profil Chrome tetap memakai Chrome ASLI terinstall
  (channel chrome), terkunci maupun tidak. Ekstensi suntik dimuat
  ke Chrome asli sesudah browser jalan lewat CDP
  Extensions.loadUnpacked (--enable-unsafe-extension-debugging),
  dengan --load-extension + DisableLoadExtensionCommandLineSwitch
  dimatikan sebagai cadangan. Login Manual Chrome memakai cadangan
  yang sama. Kegagalan memuat satu ekstensi tidak menggagalkan
  Start; profil tetap jalan dan kegagalannya dicatat di log server.
  Chromium bawaan hanya dipakai bila tidak ada browser asli sama
  sekali terinstall.
- Penanda ekstensi naik: dataset.pmSpotifyLock=v112, manifest
  ekstensi 1.3.0.
- Cara pakai: update dari GitHub, lalu restart profil. Label test
  hilang karena browsernya Chrome asli lagi. Uji live di RDP Noah
  belum terkonfirmasi.

### Tombol hijau Liked Songs jadi patokan play (v110)
- Laporan Noah: v109 tetap tidak bisa play. Patokannya tombol
  hijau Play Liked Songs: ekstensi menargetkan ke sana ketika
  diam/stay atau terdeteksi melenceng, baru play dan lock
  shuffle/loop.
- Penyebab v109 masih gagal: lagu lama masih terbaca ada dan
  label player bar "Pause" basi (progress --:--) membuat
  ekstensi mengira sedang main, jadi tombol hijau tidak pernah
  diklik. Label tombol hijau juga tidak selalu "Play Liked
  Songs", bisa cuma "Play"/"Pause" generik.
- Perbaikan: tombol hijau header dikenali dari data-testid
  play-button + latar hijau + ukuran besar, tombol baris lagu
  dilewati. Di halaman Liked Songs, tombol hijau berlabel Play
  = diam/stay dan langsung diklik apa pun kata player bar,
  lalu shuffle/loop dikunci putaran berikutnya. Mengaku
  playing tapi progress beku >15 detik / posisi --:-- juga
  ditargetkan ke tombol hijau (jeda 60 detik). Melenceng dari
  Liked Songs tetap ditarik ke tombol hijau yang sama.
- Uji harness DOM lolos: keadaan screenshot (Play generik +
  Pause basi) tombol hijau terklik, playing Liked Songs tombol
  hijau tidak disentuh dan shuffle dikunci, tombol baris lagu
  dilewati, belum ada lagu tombol hijau terklik.
- Profil perlu di-restart sesudah update agar ekstensi v110
  masuk. Uji live di RDP Noah belum terkonfirmasi.

### Ekstensi Kunci Shuffle+Loop+Play diperbaiki (v109)
- Laporan Noah: ekstensi tidak work — screenshot Liked Songs,
  shuffle mati, lagu tidak jalan. Penyebabnya ketemu di kode:
  belum ada lagu termuat membuat tombol player bar disabled
  (abu-abu, progress --:--), dan ekstensi langsung `return`
  bila tombol play/pause tidak terbaca, SEBELUM sempat mengklik
  tombol Play hijau Liked Songs. Jadi dari keadaan diam total
  ekstensi tidak pernah mengklik apa pun; ia hanya bekerja bila
  lagu sudah jalan sendiri.
- Perbaikan: tidak ada lagi early-return itu. Belum ada lagu
  termuat -> Play hijau Liked Songs diklik (toleran bahasa
  locale), label play/pause basi tidak dipercaya, yang dijaga
  hanya mediaSession yang benar-benar playing. Sesudah lagu
  mulai, shuffle/repeat yang tadinya disabled jadi enabled dan
  diklik ON di putaran cek berikutnya.
- Penjaga jalur Liked Songs (perintah Noah 31 Des 2026): lagu
  yang main patokannya ada di daftar Liked Songs dan context
  pemutarannya masih Liked Songs. Bila melenceng keluar jalur
  terbukti (seluruh daftar termuat dan lagu yang main tidak ada
  di dalamnya, atau context now-playing menunjuk playlist/album/
  artis lain dan lagunya tidak ada di baris termuat) selama 2
  putaran cek berturut, ekstensi klik Play hijau Liked Songs
  menarik pemutaran kembali (jeda tarik 60 detik), lalu shuffle/
  loop dikunci ulang. Daftar panjang yang belum termuat semua
  tidak ditebak melenceng, dan lagu Liked yang main lewat album
  ditunggu sampai lagu berikutnya keluar daftar. Penjaga ini
  bekerja saat halaman Liked Songs terbuka di profil.
- Penanda diagnostik `dataset.pmSpotifyLock=v109` di halaman
  Spotify membuktikan content script termuat.
- Uji harness DOM 5 skenario lolos: keadaan screenshot (Play
  hijau terklik), label Pause basi, lagu paused + shuffle/repeat
  mati (ketiganya terklik), playing + semua ON (tidak disentuh),
  transisi penuh diam -> Play -> shuffle/repeat ON. Penjaga jalur
  diuji 11 skenario lolos: di jalur tidak disentuh, melenceng
  ditarik di putaran ke-2 lalu shuffle dikunci ulang, daftar
  panjang belum termuat tidak ditarik, context album/artis
  ditarik, lagu salah yang paused tidak di-resume, di luar
  halaman Liked Songs tidak ditarik, jeda tarik 60 detik jalan.
- Profil perlu di-restart sesudah update agar ekstensi v109
  masuk. Uji live di RDP Noah belum terkonfirmasi.

### Makro Play dihapus, ekstensi yang menjaga (v108)
- Perintah Noah: tombol 🎵 Makro Play dan 🛑 Disable Makro
  dihapus dari dashboard, fungsi makro Play di server dihapus
  total (endpoint, status per profil, pemicu saat Start dan
  sesudah refresh tab RAM Guard).
- Menjaga Play/shuffle/looping sekarang tugas ekstensi
  🔒 Kunci Shuffle+Loop+Play saja. Ekstensi ditambah: bila belum
  ada lagu termuat dan halaman Liked Songs terbuka, tombol Play
  hijaunya diklik supaya musik mulai (pengganti klik awal makro).
- Audit tabrakan makro vs ekstensi: Makro Play sebenarnya tidak
  bertabrakan (label tombol dicek ulang atomik saat klik, makro
  tidak menyentuh shuffle/repeat), tapi makro Follow Artis bisa
  terganggu klik player bar ekstensi (menu like tertutup) atau
  reload watchdog iklan. Sekarang ekstensi diam selama Follow
  Artis jalan di tab itu, dan Play ulang paused melewati profil
  yang Follow Artis-nya sedang jalan.
- Setting lama macroPlay di settings.json diabaikan, tidak error.
  Profil perlu di-restart agar ekstensi versi baru masuk.

## 2026-12-30

### Kunci Shuffle+Loop+Play Spotify + watchdog iklan stuck (v107)
- Ekstensi bawaan baru `extensions-builtin/spotify-lock` disuntik
  otomatis ke semua profil saat Start (tombol dashboard
  "🔒 Kunci Shuffle+Loop+Play", bawaan ON). Shuffle yang mati
  diklik ON, repeat dikunci di repeat-all (looping), lagu paused
  diklik Play lagi. Yang sudah ON/playing tidak disentuh, jeda
  antar-klik agar tidak berputar.
- Watchdog iklan stuck: iklan yang pause >10 detik diklik Play,
  iklan beku tanpa progress >75 detik di-reload sekali (jeda
  reload 5 menit). Iklan normal yang jalan tidak diganggu.
- Perubahan ON/OFF berlaku sesudah profil di-restart (ekstensi
  dimuat saat profil Start).

## 2026-12-27

### Teks petunjuk Follow Artis disederhanakan (v106)
- Petunjuk dialog Follow Artis diganti teks pendek yang mudah
  dipahami: artis saja yang di-follow, judul + artis yang di-like,
  tempel satu baris per lagu "Judul Lagu - Nama Artis".
- Fungsi, parser, dan perlindungan anti-unlike tidak berubah.

### Audit Simpan/Jalankan Follow Artis (v105)
- Laporan Noah: tombol Simpan tidak menyimpan dan Jalankan tidak
  jalan. Jalur klik sampai server diaudit ulang: endpoint simpan
  menerima daftar hasil parse dan menulis ke settings, Jalankan
  mengirim daftar yang sama ke makro profil terpilih.
- Hasil Simpan/Jalankan sekarang tampil sebagai tulisan status di
  dalam dialog (toast bisa tertutup di belakang dialog): tersimpan
  berapa artis/lagu, gagal karena apa, atau profil terpilih belum
  Start. Simpan diverifikasi jumlahnya sama dengan daftar.
- Jalankan melaporkan profil yang benar-benar jalan vs yang belum
  Start dilewati, tidak lagi mengaku jalan padahal profil mati.
- Halaman dashboard tidak di-cache browser, jadi sesudah update
  tombol baru tidak tertimpa versi lama. Parser menerima tanda
  pisah "-", en dash, dan em dash.


### Parser Follow Artis format Judul - Artis (v104)
- Satu kolom Follow Artis sekarang menerima format tempel Noah
  "Judul Lagu - Nama Artis" per baris (pisah di " - " terakhir,
  artis kolaborasi "A, B" artis utamanya yang pertama), selain
  format lama "Nama Artis | Judul Lagu". Daftar tersimpan dibuka
  lagi dalam format Judul - Artis.


### Makro Follow Artis satu kolom + perbaikan like (v103)
- Laporan Noah: tombol Simpan di atas terus, daftar lagu
  dimasukkan tapi tidak ter-like, dan terlalu banyak kolom.
- Dialog Follow Artis sekarang SATU kolom teks besar: tempel
  per baris "Nama Artis | Judul Lagu", pengelompokan per artis
  otomatis, ringkasan "X artis, Y lagu" tampil langsung.
  Tombol Simpan + Jalankan selalu terlihat di bawah dialog
  (tidak lagi nempel di atas / terhalang daftar panjang).
- Akar lagu tidak ter-like: tempelan massal lama tidak ikut
  tersimpan bila tombol Kelompokkan belum diklik, dan pencarian
  lagu membuka halaman hasil umum (kartu teratas tanpa tombol
  Like baris). Sekarang daftar satu kolom selalu yang disimpan,
  pencarian lagu membuka halaman hasil lagu (/tracks), dan
  bila status tombol Like baris tidak pasti, makro mencoba
  menu "..." lagu (teks Save/Remove to Liked Songs tegas)
  sebelum menyerah. Anti-unlike v102 tetap berlaku.


### Makro Follow Artis anti-unlike (v102)
- Perbaikan laporan "terkadang jadi unlike": lagu yang sudah
  ter-like tidak diklik lagi. Status ter-like dideteksi dari
  beberapa sinyal (aria-checked/aria-pressed, label
  Remove/Hapus/Added/Ditambahkan, class aktif, ikon hijau).
- Bila status like tidak pasti, lagu dilewati tanpa klik supaya
  tidak unlike. Perlindungan sama untuk Follow artis (sudah
  Following / tidak pasti dilewati, tidak unfollow).
- Sesudah klik Like/Follow, status diverifikasi; bila ternyata
  kembali belum ter-like/belum follow, diklik sekali lagi untuk
  mengembalikan dan kejadiannya dicatat di log.

### Makro Follow Artis Spotify multi-artis (v101)
- Tombol baru di menu global: 🎤 Follow Artis. Dialognya berisi
  daftar artis lebih dari 1 (tambah/hapus baris), tiap artis
  punya daftar judul lagu satu per baris. Tempel massal juga
  bisa: satu baris "Nama Artis | Judul Lagu", artis yang sama
  dikelompokkan otomatis. Daftar tersimpan di setting.
- Alur per profil terpilih yang sedang Start: cari artis di
  pencarian Spotify, buka halaman artis, klik Follow (sudah
  Following dilewati), lalu cari tiap judul lagu artis itu dan
  klik Like/Simpan ke Liked Songs (sudah ter-like dilewati).
- Opsi acak urutan artis & lagu tiap profil (toggle, bawaan
  urutan sesuai daftar). Menunggu elemen siap untuk proxy ms
  besar, jeda manusiawi antar aksi, log per langkah Bahasa
  Indonesia tampil di status profil. Akun/cookies dan
  fingerprint tidak berubah.

## 2026-12-26

### Play ulang khusus paused (v100)
- Tombol baru di menu global: 🔁 Play ulang paused ON/OFF,
  bawaan OFF.
- ON: langsung cek sekali, lalu tiap 15 menit profil aktif yang
  Spotify-nya paused diklik Play sekali. Yang playing tidak
  disentuh sama sekali — label tombol menentukan klik, masih
  Play berarti klik, Pause berarti jangan klik.
- Shuffle/looping tidak diubah. Profil tanpa proxy tetap
  terblokir wajib proxy. Makro Play tetap seperti sekarang.
- Dashboard berubah sendiri tanpa refresh manual: perubahan
  nama/status/setting langsung tampil (penanda versi data +
  polling live diperbaiki, status launching ikut terkirim,
  request polling ada timeout anti-macat).

### Sub menu Aksi Massal freeze saat scroll (v99)
- Bar sub menu (Aksi Massal) sekarang benar-benar menempel
  (freeze/sticky) tepat di bawah menu global saat dashboard
  di-scroll ke bawah, tombolnya tetap terlihat dan bisa diklik.
  Sebelumnya ia menempel di 60px padahal menu global lebih
  tinggi, jadi tertutup dan kelihatan tidak ikut.
- Tinggi menu global diukur otomatis, jadi tetap pas walau
  tombol header membungkus 2-3 baris atau jendela diubah
  ukurannya. Layout Sidebar Negara juga diperbaiki supaya
  sub menu bisa menempel di layout itu.

### Pilihan negara di Daftar Proxy (v98)
- Kotak ketik "Cari host / negara" di dialog Daftar Proxy diganti
  dropdown pilihan negara: tinggal klik, tidak mengetik pakai
  keyboard. Opsi berisi 🌍 Semua negara + negara yang ada di
  daftar tersimpan (bendera, kode, nama, jumlah proxy), urut
  jumlah terbanyak.
- Memilih negara memfilter daftar ke negara itu saja (grup
  ISP/DC tetap tampil); Semua negara menampilkan semua lagi.
  Tombol Pilih yang belum dipakai mengikuti negara terpilih,
  dan filter otomatis kembali ke Semua negara bila negara
  terpilih sudah tidak ada di daftar.
- Dialog Daftar Proxy dikecilkan lagi (maks 900px / 94% lebar
  layar, bukan 1100px) dan dibuat ringkas supaya muat 1 layar
  tanpa scroll ke bawah; tombol header daftar tetap satu baris.

### Dialog Daftar Proxy dilebarkan (v97)
- Dialog proxy dibuat melebar (maks 1100px / 96% lebar layar)
  supaya tombol header daftar proxy muat satu baris dan baris
  proxy tidak sempit memanjang ke bawah. Daftar per grup lebih
  lega; tombol Batal / 🔍 Cek proxy / 💾 Save tetap di atas.

### Dialog Daftar Proxy lebih simpel, alur Cek → Save → pilih (v96)
- Tombol dialog Daftar Proxy dikurangi biar tidak membingungkan:
  tombol duplikat "Pilih semua ISP/DC" di header dan "Hapus grup"
  per grup dihapus, begitu juga "Hanya ISP/DC" di toolbar proxy
  baru ditempel. Yang tetap ada: Pilih yang belum dipakai,
  Kosongkan, Buang proxy mati, Hapus terpilih, Pilih semua per
  grup, hapus per baris (✕), Semua / Kosongkan / Hanya yang
  berhasil.
- Alur daftar proxy dibuat terbaca berurutan: tempel proxy baru →
  tombol atas 🔍 Cek proxy → 💾 Save ke daftar tersimpan → ceklis/
  pilih dari daftar yang sudah terscan. Catatan di atas daftar
  dipersingkat satu baris: terpilih · belum dipakai · dipakai ·
  mati.
- Proxy profil yang mati tetap auto-scan daftar proxy tersimpan
  yang sudah terscan untuk pengganti hidup negara & tipe sama
  bila ada, tidak pernah Direct. Setting dan data tidak berubah.

### Perbaikan audit tombol + Makro Play menunggu elemen (v95)
- Tombol Set Zoom, Set URL, dan RAM Guard massal yang sebelumnya
  mati kini hidup dengan dialognya; RAM Guard bisa disetel per
  profil terpilih (ikut global/ON/OFF, mode, batas MB).
- Jadwal timer profil `timerOn` dipulihkan saat server start
  (masuk fase jeda, tidak Start serentak), dan jadwal Start
  massal kini persisten melewati restart server.
- Hapus cookies profil tertutup kini juga menghapus cookie store
  browser di folder profil; export cookies yang basi/kosong
  memberi peringatan jujur, bukan diam-diam.
- Set Proxy massal hanya mengenai profil terlihat terpilih.
  Hasil async dialog Edit (simpan/cek proxy/acak fingerprint)
  tidak lagi bisa menulis ke profil lain. Launch/Login Manual
  ganda ditolak server, hapus profil saat membuka ditolak, dan
  tombol baris menunjukkan status membuka.
- Edit nama saja tidak mereset timer. Peringatan clone dan
  restore settings global ditampilkan, auto-refresh gagal
  simpan dikembalikan, checkbox Wajib proxy dihormati, pilihan
  proxy tempelan tidak hilang sesudah Cek ms, cek proxy di atas
  100 diberi pemberitahuan, dan sesi password bergeser dari
  aksi terakhir.
- Makro Play kini menunggu halaman dan Play Button benar-benar
  siap dan bisa diklik (bukan jeda tetap), menunggu iklan
  selesai dan bunyi terverifikasi, dengan batas attempt
  120 detik untuk proxy ber-ms besar. Langkah yang sedang
  ditunggu/timeout tampil di status profil dan tercatat di log.

### Perbaikan hasil audit error (v94)
- `package-lock.json` disinkronkan dengan `package.json`
  (nama `profile-manager-v2`, versi `2.0.0`) supaya `npm ci`
  tidak menolak karena nama/versi tidak cocok.
- Syarat Node dinyatakan jelas: `engines: node >=20` di
  `package.json`, jadi Node lama gagal dengan pesan yang jelas.
- Server punya penangkap error terakhir
  (`unhandledRejection`/`uncaughtException`): error di jalur
  jarang dicatat ke log dengan waktu dan stack, server tidak
  mati diam-diam, dan error berulang tetap tercatat.

## 2026-12-24

### Tombol Play jalan lagi (v93)
- Perbaiki regresi v92: profil yang tombolnya masih Play tapi
  mediaSession nyangkut "playing" sesudah dibuka ulang tidak lagi
  dianggap sudah bunyi, jadi Makro Play benar-benar klik Play lagi.
- Bukti bunyi sekarang label Pause di tombol player, atau
  progress/posisi bergerak tanpa label Play; lompatan posisi
  restore/seek bukan bukti bunyi. Status berhasil/tidak berhasil
  tetap mengikuti bunyi asli.
- Tombol player yang label bahasanya tidak dikenal tetap diklik
  (kecuali mediaSession bilang sedang jalan).

### Status Makro Play mengikuti bunyi asli (v92)
- Vonis **⚠ Makro Play tidak berhasil** tidak lagi nyangkut padahal
  profilnya sudah bunyi: cek badge berkala yang membuktikan lagu
  jalan (label Pause/mediaSession/progress bergerak) mengoreksi
  status jadi **✅ Makro Play berhasil**.
- Verifikasi sesudah klik Play diperpanjang (proxy lambat/
  buffering tidak divonis gagal dari jendela pendek), bacaan
  tidak terbaca bukan bukti gagal, dan profil yang sudah terbukti
  bunyi tidak diklik lagi.
- Error tidak menimpa status berhasil yang sudah terbukti bunyi.

### Makro Play terhubung ke RAM Guard (v91)
- Habis RAM Guard refresh tab (mode ringan/bertahap), bila tab
  Spotify ikut di-refresh dan Makro Play ON, Play diklik sekali
  lagi sampai bunyi — refresh menghentikan musik padahal profil
  tidak dibuka ulang.
- Restart penuh RAM Guard tetap membuka profil lagi dan Makro
  Play jalan seperti biasa.
- Pemicu yang datang saat attempt lain masih jalan diantrekan,
  tidak klik barengan (anti klik dobel/pause).

### Makro Play benar-benar klik Play (v90)
- Betulkan cek halaman Spotify yang selalu gagal sejak v87
  (sisa variabel yang ikut terhapus), sehingga Makro Play
  berhenti di "halaman Spotify belum siap" dan Play tidak
  pernah diklik. Sekarang halaman terbaca, Play diklik sekali,
  lalu ditunggu sampai benar-benar bunyi sebelum dinyatakan
  ✅ berhasil (proxy lambat tidak langsung divonis gagal).

### Keterangan Makro Play berhasil / tidak berhasil (v89)
- Status dashboard tiap profil sekarang menulis jelas:
  **✅ Makro Play berhasil** atau
  **⚠ Makro Play tidak berhasil: keterangan errornya**.
- Sedang berjalan tampil 🎵 Makro Play: sedang klik Play sekali…,
  dan sesudah Disable tampil 🛑 Makro Play: dimatikan.

### Makro Play saja + Disable paksa (v88)
- Makro dibuat lagi, tapi cuma satu: **🎵 Makro Play ON/OFF**
  global semua profil di menu global.
- ON cuma klik Play Button Spotify **sekali** per profil
  (sekali pakai, tidak looping, tidak ada perintah lain).
  Sudah play tidak diklik lagi.
- Kalau error, keterangannya tampil di kolom Status dashboard
  profilnya (⚠ Makro Play: ...).
- **🛑 Disable Makro** paksa: langsung diterapkan dan
  tersimpan, attempt yang lagi menunggu batal.

### Semua makro dihapus (v87)
- Semua yang berhubungan dengan makro dihapus dari aplikasi:
  Audit Makro, Sinkron Makro, Batalkan Makro, Stop Paksa Makro,
  Auto Play, Follow + Like list lagu, Shuffle + Looping, dan
  Penjaga — tombol, dialog, endpoint, mesin, dan setting-nya.
  Field makro lama di data profil/backup lama dibersihkan dan
  diabaikan saat restore.
- Fitur lain tetap: profil/proxy/fingerprint/timer/RAM guard,
  badge login/play (baca saja dari tab yang sudah terbuka),
  Save Aktivitas, dan Play Aktivitas (profil tersimpan
  dituntaskan satu-satu: yang running di-close lalu diaktifkan
  kembali, minimize, baru profil berikutnya).


### Stop Paksa Makro semua (v86)
- Tombol baru **🛑 Stop Paksa Makro** di menu global, di samping
  ⛔ Batalkan Makro. Bedanya: Batalkan mengosongkan antre dan
  perintah yang jalan berhenti di tahap berikutnya (watcher
  diam 60 detik); Stop Paksa menghentikan **semua makro yang
  lagi berjalan saat itu juga** — tahap/tidur yang lagi menunggu
  langsung diputus, antre dikosongkan, dan watcher Auto
  Play/Penjaga ditahan (tidak klik, tidak antre lagi) sampai
  perintah manual berikutnya: Sinkron Makro, Scan ulang,
  Simpan makro, Play Aktivitas, atau Start manual.
- **Profil tetap terbuka**, setting makro tidak berubah, musik
  yang sudah bunyi dibiarkan bunyi. Status profil berjalan
  menampilkan tanda `🛑 Makro distop paksa` selama ditahan.

### Play Aktivitas: profil running di-close lalu diaktifkan kembali (v85)
- Saat **▶ Play Aktivitas**, profil tersimpan yang sedang running
  tidak lagi dibiarkan jalan apa adanya: pada gilirannya profil
  itu di-close dulu (cookie disimpan, hitungan looping timer
  tidak direset), lalu diaktifkan kembali satu-satu dengan
  urutan v84 — Penjaga deteksi keluar Liked Songs, tarik balik
  bila keluar, masuk Liked Songs, shuffle + loop ON, play
  sampai bunyi — baru profil berikutnya.
- Profil running yang proxy-nya kosong (wajib proxy) tidak
  di-close: diblokir dan dilaporkan seperti sebelumnya, tidak
  ada fallback Direct.
- Sesudah perintah satu profil beres, jendelanya langsung
  di-minimize, baru lanjut profil berikutnya. Musik tetap
  jalan saat minimize; 👁 View membawanya kembali ke depan.
- **Sinkron Makro ada label progresnya**: tiap profil berjalan
  yang diantre Sinkron ditandai di Status dengan nomor urutnya,
  mis. `⏳ Sinkron 3/49 · antre`, yang sedang dikerjakan
  `🔍 Sinkron 3/49 · sedang dikerjakan`, yang beres
  `✅ Sinkron 3/49 · sudah` (gagal ⚠, dibatalkan ⛔). Di menu
  global, di samping tombol Sinkron Makro, tampil ringkasannya:
  profil mana yang sedang dikerjakan + berapa yang sudah/antre,
  jadi tidak perlu mencari-cari antrean mana yang berjalan.

### Play Aktivitas tuntaskan satu profil dulu (v84)
- **▶ Play Aktivitas** tidak lagi membuka profil tersimpan
  berurutan jeda 1-10 detik tanpa menunggu. Sekarang perjalanan
  satu profil dituntaskan dulu: buka profil, Penjaga deteksi
  dulu lagunya keluar dari Liked Songs
  (open.spotify.com/collection/tracks) atau tidak — keluar =
  tarik balik, tidak keluar = dibiarkan — lalu masuk Liked Songs,
  cek shuffle + loop menyala atau tidak lalu nyalakan dua-duanya,
  klik play sampai bunyi (progress terverifikasi), baru pindah
  profil berikutnya, sampai tuntas semua profil tersimpan.
- Profil yang sudah jalan ikut dituntaskan perjalanannya tanpa
  dibuka ulang. Profil gagal (belum login, play tidak bunyi,
  proxy mati) dicatat di Status lalu lanjut profil berikutnya.
- Status menampilkan posisi perjalanan, mis.
  `Play Aktivitas 3/49: cek Shuffle + Looping…`.
- **⛔ Batalkan Makro** dan **■ Stop Semua** menghentikan sisa
  rantai: profil berikutnya tidak dibuka lagi.
- Start massal utama tidak berubah (tetap jeda acak menit).


### Urutan Audit Makro dibetulkan + tombol Batalkan Makro (v83)
- Penjaga tidak lagi ✅ sebelum Play bunyi. Urutan audit sekarang:
  Play ditekan + progress terverifikasi bergerak dulu, baru
  Penjaga cek konteks Liked Songs. Play tetap tidak bunyi =
  Play ⚠ dan Penjaga ⚠ juga. Hasil audit tiap makro dicatat dari
  tahapnya sendiri, bukan satu vonis untuk semua.
- Tombol baru **⛔ Batalkan Makro** di menu global, sebelah
  Sinkron Makro: kosongkan antre audit/makro semua profil,
  perintah yang sedang jalan berhenti di tahap berikutnya.
  Setting makro tidak berubah; watcher otomatis diam 60 detik
  agar antre tidak langsung penuh lagi, perintah manual
  (Simpan/Sinkron/scan ulang) tetap boleh jalan kapan pun.

## 2026-12-23

### Klik badge proxy mati memunculkan kliennya (v82)
- Klik badge merah "proxy mati tanpa pengganti" sekarang
  benar-benar memunculkan profil/klien yang mati: filter negara
  dilepas ke Semua, grup negara yang terlipat dibuka, daftar
  hanya menampilkan profil bermasalah, dan layar digeser ke
  profil pertama. Baris profilnya juga berlabel
  `🔴 proxy mati tanpa pengganti`. Klik badge sekali lagi
  untuk menampilkan semua profil lagi.

### Tombol Makro Global jadi Audit Makro (v81)
- Tombol **🎵 Makro Global** di menu global diganti nama jadi
  **🧾 Audit Makro**, sesuai perannya: audit Chrome aktif
  satu-satu sesuai perintah. Judul dialog dan ceklis
  "Ikuti Audit Makro" di Edit Profil ikut diganti.
  Settingan dan cara kerjanya tidak berubah.

### Hasil audit semua makro tampil per profil (v80)
- Sesudah audit satu profil selesai, kolom Status menampilkan
  hasil semua makro yang dicek, mis.
  `🧾 Audit: ✅ Play · ✅ Follow+Like · ✅ Shuffle · ✅ Penjaga`.
  Makro yang gagal tampil ⚠. Perintah per ceklis mencatat
  makro itu saja, perintah penuh mencatat semua makro yang ON.

### Makro cek satu-satu, tampil di Status (v79)
- Perintah makro (Makro Global, Scan ulang, Sinkron Makro)
  sekarang mengecek Chrome yang aktif **satu-satu** sesuai
  perintah: satu profil selesai, baru lanjut profil berikutnya
  (sebelumnya maks 3 bersamaan).
- Kelihatan di kolom Status: profil yang sedang dicek tampil
  `🔍 Mengecek: <perintah>…`, yang menunggu tampil
  `⏳ Antre #<nomor> · cek satu-satu: <perintah>…`, selesai
  tampil hasil makronya.

### Timer ON/OFF masuk Timer Global (v78)
- Tombol **⏱ Timer ON/OFF** terpisah di sub menu digabung ke
  **⏱ Timer Global**: sekarang satu tombol saja, labelnya
  menunjukkan mode terakhir (mis. `Timer Global · ON`).
- Di dalam dialog Timer Global, toggle besar **Aktifkan timer**
  ON/OFF ada di atas, setting lengkapnya tetap di bawahnya
  (Cakupan All/negara, Nyala/Jeda, Looping, Random, riwayat).
- Bila hanya ON/OFF dibalik lalu Simpan, hanya timer
  hidup/mati yang berubah; angka tiap profil tidak ditimpa.
  Bila angka/cakupan diubah, setting lengkap kena cakupan
  seperti sebelumnya.
- Perbaikan v77 ikut ter-push: Play Aktivitas jeda acak
  1-10 detik, Start utama jeda acak menit.

## 2026-12-22

### Play Aktivitas langsung buka (v77)
- **▶ Play Aktivitas** (yang 49) sekarang membuka profil
  tersimpan berurutan dengan jeda acak 1-10 DETIK antar profil
  (bukan menit, bukan serentak): jadwal "Buka dalam ..." dan
  fase jeda timer profil tersimpan dibatalkan saat Play diklik,
  jadi tidak ada hitung mundur menit di Status.
- Start massal utama sebaliknya dipastikan selalu bergantian
  dengan jeda acak antar profil (Status "Buka dalam ..."
  tampil): Random timer profil dipakai bila disetting, bila
  Random masih 0-0 dipakai jeda acak bawaan 0,5–2,5 menit per
  profil, tanpa mengubah angka settingan timer profil.
- Profil yang sudah jalan dilewati, profil wajib proxy tanpa
  proxy tetap diblokir dan
  dilaporkan, setting terbaru tetap dipakai, timer sesudah
  terbuka tetap siklus nyala/jeda normal.

### Timer Global dikembalikan + mode ON/OFF cepat (v76)
- Settingan **⏱ Timer Global** dikembalikan seperti semula:
  Cakupan All/negara, ceklis **Aktifkan timer**, angka
  Nyala/Jeda, Looping, Random dari–sampai, dan riwayat terakhir.
  Simpan menerapkan setting lengkap ke cakupan; ceklis Edit
  Profil tiap profil ikut terceklist.
- Mode ON/OFF sekarang **ditambahkan** sebagai tombol cepat
  **⏱ Timer ON/OFF** di sub menu, bukan mengganti settingan.
  Sekali klik membalik timer cakupan terakhir dan menunjukkan
  keadaan terakhirnya (mis. `Timer ON · All`); angka
  nyala/jeda/looping/random profil tidak diubah sama sekali.
- Perbaikan timer hidup v75 dipertahankan: ON pada profil
  berhenti langsung jeda lalu nyala lagi sendiri, ON pada profil
  jalan langsung fase nyala, OFF menghentikan siklus.

### Stop Paksa + Stop Semua, Timer Global ON/OFF (v75)
- **■ Stop Paksa** di sub menu: profil yang diceklis sekali klik
  langsung berhenti bersamaan — tanpa jeda acak, tanpa berurutan
  satu-satu, tanpa dialog tambahan. Profil yang tidak diceklis
  tidak disentuh; jadwal/timer profil terpilih ikut batal.
- **■ Stop Semua** baru di sub menu: sekali klik (satu konfirmasi
  ringkas menyebut jumlahnya) paksa tutup semua profil yang
  berjalan/terjadwal sekaligus, tanpa menceklis satu-satu.
  Rotasi negara ikut dibatalkan agar tidak nyala lagi sendiri.
- Penutupan paralel; cookie disimpan cepat dulu sebisa mungkin,
  profil yang macet menutup tidak menahan profil lain. Start
  massal tetap jeda acak seperti sebelumnya.
- **Timer Global sekarang ON/OFF saja**: dialog hanya Cakupan
  (All / negara) + ceklis **Aktifkan timer**. Field angka
  dihapus dari dialog global; angka nyala/jeda memakai riwayat
  terakhir (belum ada riwayat = 720/180). Angka per profil tetap
  bisa diubah di Edit Profil.
- Perbaikan timer hidup: ON pada profil yang berhenti sekarang
  langsung masuk siklus jeda -> nyala lagi sendiri tanpa
  Stop-Start manual (dulu profil berhenti tidak dijadwalkan
  apa-apa, jadi ON terasa tidak work sedangkan OFF bekerja).

### Timer Global All / negara + riwayat ceklis (v74)
- Tombol **⏱ Timer Global** di sub menu (Aksi Massal) sekarang
  membuka dialog walau tidak ada profil dipilih. Di dialog ada
  pilihan **Cakupan: All** (semua profil) atau **negara tertentu**
  (negara yang benar-benar ada, tampil jumlah profilnya).
- Setting global terakhir disimpan sebagai **riwayat**: dialog
  dibuka lagi menampilkan ceklis **Aktifkan timer** + angka
  nyala/jeda persis seperti terakhir disetting (baris ringkas
  "Terakhir: All · ON · 720/180"), bukan kosong/OFF.
- Simpan menulis ke **semua profil dalam cakupan**: buka Edit
  Profil profil mana pun di cakupan itu, ceklis timernya
  terceklist dengan angka yang sama. Profil di luar cakupan tidak
  disentuh. Tidak diceklis = OFF untuk cakupan itu.
- Cakupan yang isinya campur ON/OFF: ceklis tampil tak tentu;
  simpan tanpa menyentuh ceklis tidak mematikan/menyalakan siapa
  pun, angka tetap diterapkan. Ganti cakupan di dialog menyesuaikan
  ceklis/angka dengan keadaan profil cakupan itu.
- Profil berjalan langsung menerapkan timer baru tanpa Stop-Start;
  simpan ulang mereset riwayat Looping: Nx seperti sebelumnya.
  Edit timer per profil tetap bisa dan tidak mengubah riwayat
  global. Riwayat ikut Backup/Restore; backup lama tetap terbaca.

### Makro Penjaga + zoom asli (v73)
- Ceklis makro ke-4 **🛡️ Penjaga** (sinkron Makro Global / sub
  menu / Edit Profil, ada 🔄 Scan ulang sendiri, ikut 🔄 Sinkron
  Makro; bawaan ON untuk profil makro lama). Patokan keluar
  jalur: konteks putar now-playing bukan Liked Songs, atau lagu
  yang play tidak ada di daftar like — harus terbaca 2x
  berturut-turut; iklan/konteks tidak terbaca tidak divonis.
- Tarik-balik cara manual: klik artis → putar di artis → klik
  Liked Songs → putar dari sana. Iklan ditunggu selesai, banner
  penawaran hanya ditutup tombol tutupnya, tombol play terhalang
  banner = klik lagu barisan ke-2, tombol Next tidak dipakai.
  Akhirnya diverifikasi: konteks Liked Songs, shuffle biasa ON,
  repeat all ON. Penjaga OFF = tidak ada deteksi sama sekali.
- **Zoom layar profil sekarang zoom asli Chrome**: set 75
  otomatis teraplikasi tiap profil dibuka (indikator titik tiga
  ikut 75%), profil berjalan langsung berubah saat diset.
  Persen bebas dibulatkan ke langkah Chrome terdekat
  (25/33/50/67/75/80/90/100/110/125/150/175/200) dan angka
  tersimpan = angka yang benar-benar dipakai. Tombol dialog
  Set Zoom pindah ke atas.

### Riwayat looping timer di Status (v72)
- Profil yang timernya aktif menampilkan ringkas di Status:
  `Jeda dalam … · Looping: Nx` (fase jeda: `Nyala lagi …`).
  Hitungan naik 1x tiap satu siklus penuh selesai
  (nyala → jeda → nyala lagi), mulai dari `Looping: 0x`.
- Hitungan persisten melewati restart/update aplikasi.
  Restart karena proxy mati, clean RAM, update, Play Aktivitas,
  atau Start manual tidak menaikkannya.
- Reset ke 0x saat timer dimatikan, pengaturan timer disimpan
  ulang (dialog Timer maupun Edit Profil), Stop manual, atau
  looping mencapai batasnya lalu OFF otomatis.

## 2026-12-20

### Status ringkas + Save Aktivitas + timer/Stop/zoom (v71)
- Kolom Browser dihilangkan; Fingerprint dipersempit, Status
  diperlebar. IP/Negara ringkas: ip · negara · ISP/DC · ms.
  Badge negara dobel di nama dihapus.
- Status hanya: waktu berjalan, jeda/nyala lagi, RAM x / y,
  notif makro sedang menjalankan apa, lalu notif makro selesai
  yang hilang sendiri. Teks proxy aktif/ms/keong di status hilang,
  proxy aktif tetap jalan.
- **💾 Save Aktivitas** menyimpan daftar profil yang sedang kebuka
  (acak negara), **▶ Play Aktivitas** menjalankannya lagi dengan
  setting terbaru (setting tidak ikut disimpan, tidak rollback).
- Timer dari Edit Profil langsung berlaku; fase nyala lagi memakai
  jalur Start penuh. Stop dibatasi waktu agar tidak menggantung.
- Zoom diperbaiki: cara lama (page-scale) tidak berpengaruh di
  desktop; sekarang zoom diterapkan sebagai device metrics
  (layout diskalakan seperti Ctrl +/-) dan sesi CDP tetap menempel.

### Sinkron Makro ceklis perintah + cakupan (v70)
- Tombol per perintah di menu global diganti satu tombol
  **🔄 Sinkron Makro**: ceklis perintah (⏯ Auto Play /
  🎤 Follow + Like / 🔀 Shuffle + Looping, bisa lebih dari satu),
  pilih cakupan (Negara ini / Profil tampil / Profil tercekis /
  Semua profil, lengkap dengan jumlahnya), lalu pencet **Sinkron**.
- Negara berisi 7 profil tidak perlu diceklis satu-satu: cakupan
  Negara ini / Profil tampil langsung mengambil semuanya, ada juga
  tombol **☑ Pilih semua negara ini**.
- Field perintah tercekis dari Makro Global ditulis ke profil
  cakupan saja; profil berjalan antre menjalankannya dengan status
  antrian terlihat, perintah OFF di Makro Global dilaporkan.

### Judul tab kembali normal + penjaga shuffle/liked/play (v69)
- Tanda ▶/⏸ [nama profil] di judul tab dan favicon inisial
  hijau/abu dihapus; tab Spotify normal lagi, ikon speaker Chrome
  jadi penanda jalan/tidak. Antrian makro maks 3 paralel, watcher
  ringan, timeout RDP, dan badge nama profil tombol View tetap.
- Penjaga konteks: lagu play di luar daftar like (Smart Shuffle/
  rekomendasi keluar) ditarik kembali meniru alur manual — ke artis
  daftar dulu (follow tetap), lalu Liked Songs, play dari sana,
  shuffle biasa + repeat all. Lagu benar tidak diganggu, cooldown
  5 menit. Repeat mati/repeat-one dan shuffle smart/off dicek
  berkala (60 dtk) dan dinyalakan lagi tanpa klik berulang.
- Tahap artis timeout keras (cari 45 dtk, follow 20 dtk per artis):
  stuck = dilewati, lanjut Liked Songs/list lagu/play, status tahap
  jelas. Daftar lagu hanya ditandai selesai sesudah verifikasi
  ulang Liked Songs lengkap; yang kurang dicari+like+cek ulang,
  status per lagu kurang. Akhir alur selalu verifikasi progress
  bergerak dari Liked Songs (3 putaran, anti-toggle) dan tahap
  Shuffle + Looping selalu dijalankan+diverifikasi sesudah play,
  gagal = coba lagi terbatas + status jelas. Parser status
  shuffle/repeat diperbaiki (aria-pressed/label semua bahasa/warna
  hijau/badge 1, sinyal bertentangan = ragu): sudah shuffle biasa
  + repeat all (termasuk dinyalakan manual) tidak diklik sama
  sekali, dibaca ulang sesaat sebelum klik. Status antrian terlihat
  per profil (antre nomor berapa, perintah + tahap apa, antre
  berikutnya, selesai/gagal), perintah manual/Sinkron prioritas,
  perintah tidak hilang dan tidak menunggu tanpa status; maks 3
  makro paralel tetap agar RDP ringan.

### Status play di judul tab (v68)
- Judul tab: ▶ [nama profil] lagu... bila jalan, ⏸ [nama profil]
  bila belum jalan/off, berubah live tiap 2 detik. Favicon tab
  inisial profil hijau saat jalan, abu saat off.

### Makro jalan di profil berjalan tanpa Stop-Start + ringan di RDP (v67)
- Antrian makro per profil: perintah Simpan/Sinkron per perintah/
  scan ulang tidak lagi saling menimpa timer; dedupe per perintah,
  prioritas Simpan/Sinkron. Maks 3 makro penuh jalan bersamaan,
  sisanya antre dengan status jelas — RDP CPU tua tidak dihantam
  semua profil sekaligus.
- Watcher lebih ringan (3 paralel, profil yang play dicek 10 detik,
  badge YouTube 15 detik) dan timeout tahap diperpanjang untuk
  proxy/RDP lambat; evaluate klik/shuffle/YouTube kini berbatas
  waktu agar makro tidak macet selamanya.
- Identitas jendela: judul tab [nama profil] bawaan ON, favicon tab
  berwarna + inisial profil, tombol View menampilkan badge nama
  profil besar 4 detik. Ikon taskbar Windows tetap ikon Chrome
  (Chromium tidak mendukung ikon jendela per profil secara andal).

## 2026-12-20

### Status play dashboard sinkron live tanpa refresh (v66)
- Badge play Spotify/YouTube/YT Music + login + status makro kini
  diperbarui sendiri tiap 2 detik in-place, tanpa refresh manual,
  tanpa mengganggu scroll/dialog/ceklis, tetap jalan walau Auto
  refresh OFF. Tidak perlu aplikasi .exe.
- Cek play server diparalelkan (6 profil sekaligus) agar status
  profil terakhir tidak basi berpuluh detik saat banyak profil.

### Tombol Sinkron Makro per perintah di menu global
- Di dashboard atas (sebelah 🎵 Makro Global) ada 🔄 Sinkron per
  perintah: ⏯ Auto Play, 🎤 Follow + Like, 🔀 Shuffle, dan Semua.
  Sekali klik menerapkan perintah itu dari Makro Global tersimpan
  ke semua profil dan menjalankannya di profil yang berjalan,
  dengan toast hasil sinkron. Simpan makro tetap seperti sebelumnya.

### Proxy mati diganti otomatis + proxy lambat tidak dihentikan
- Kill switch tidak lagi salah vonis: timeout cek diperpanjang,
  vonis mati hanya setelah gagal tegas berulang (3x) atau timeout
  berulang banyak (6x). Proxy lambat tapi hidup ditandai
  "🐌 Proxy lambat — tetap jalan", tidak dihentikan.
- Proxy benar-benar mati: profil ditutup, diganti otomatis ke proxy
  hidup dari Daftar Proxy negara sama (tipe ISP/DC sama bila ada,
  wajib lolos cek live), lalu Start lagi dengan timer/makro lanjut.
- Klik Start / Start massal / timer pada profil proxy mati juga
  mengecek dulu dan mengganti otomatis; tidak pernah fallback Direct.
- Tanpa pengganti: profil tetap berhenti, header menampilkan
  "🔴 X proxy mati tanpa pengganti" (klik untuk filter), dan dicoba
  lagi otomatis tiap 5 menit. Stop manual membatalkan coba lagi.

### Badge Makro ON/OFF + Makro Global di header
- Ceklis Auto ON Makro di baris profil diganti badge teks Makro ON /
  Makro OFF (🌐 bila mengikuti global), tersinkron dari setting makro
  global/submenu/Edit; ubah on/off lewat dialog makro, bukan ceklis baris.
- Tombol 🎵 Makro Global pindah ke header dashboard atas.
- Ekstensi tidak ada di header; tetap hanya di sub menu Edit Profil
  (tab Ekstensi & Data).

### Status play dibedakan Spotify vs YouTube
- Di sebelah nama profil tampil badge ringkas per layanan yang tab-nya
  terbuka: Spotify ▶/⏸, YouTube ▶/⏸, YT Music ▶/⏸ (deteksi dari
  tab yang sudah ada, tidak membuka tab baru).
- Notif header dibedakan hitungannya: "X Spotify tidak play ·
  Y YouTube pause", klik untuk lihat profil bermasalah saja.

### Notif profil tidak play di dashboard
- Header dashboard menampilkan indikator ringkas "🔴 X profil tidak
  play" hanya bila ada profil berjalan (Auto ON + Auto Play ON) yang
  tegas gagal play / Spotify belum login. Klik indikator untuk
  melihat profil bermasalah saja, klik lagi untuk semua.
- Baris profil bermasalah ditandai merah muda + tombol 🔄 Scan ulang
  Auto Play di samping 👁 View, jadi tidak perlu cari jendela Chrome
  di taskbar. Profil berhenti, makro OFF, dan yang sedang mencoba
  play/iklan tidak ditandai.

### Ukuran jendela + Zoom: dialog nilai tersimpan, pasangan valid
- Dialog Ukuran jendela, Resolusi, dan Set Zoom membuka nilai
  tersimpan profil terpilih (dulu selalu default 400x200 / ikut
  layar / 75%); bila berbeda-beda ditandai.
- Ukuran jendela harus pasangan lebar+tinggi valid atau kosong
  keduanya; satu sisi saja ditolak (dulu tersimpan sebelah lalu
  diam-diam tidak dipakai saat Start). Berlaku di Edit Profil,
  aksi massal, profil baru, dan restore.
- Jendela custom mematikan Ikuti layar desktop agar tidak bentrok.

### Timer per negara + Random tunggal
- Ganti filter negara melepas ceklis lama; aksi massal hanya kena
  profil terlihat yang terpilih, tidak bocor ke negara lain.
- Dialog Timer membuka nilai tersimpan profil terpilih; bila
  berbeda-beda ditandai.
- Random buka + Random tutup jadi satu Random dari-sampai untuk
  buka dan tutup; data lama dimigrasi.

## 2026-12-19

### Dialog makro simple, tanpa pembahasan
- Semua teks penjelasan di Makro Global, sub menu Makro, dan tab
  Makro Edit Profil dihapus: intro, deskripsi di bawah Auto Play /
  Follow + Like list lagu / Shuffle + Looping, hint Artis dan
  Daftar lagu, serta catatan simpan di bawah.
- Yang tersisa simple: judul, tombol Batal/Simpan di atas,
  Auto ON Makro, 3 ceklis + tombol Scan ulang, label Artis, dan
  label Daftar lagu untuk di-like dengan textarea-nya. Dialog jadi
  pendek dan rapi tanpa scroll. Perilaku makro dan sinkronisasi
  tidak berubah.

### Play/pause on-off dihentikan keras: satu perintah play per profil
- Penyebab rebutan yang ditemukan: watcher Auto Play bisa mengklik
  bersamaan dengan alur makro (simpan/scan ulang/clean RAM/login),
  tahap play yang timeout lewat pembungkus waktu tetap jalan di
  belakang lalu jalur berikutnya ikut mengklik, tombol footer
  generik bisa salah menunjuk shuffle/repeat, dan klik bisa
  berulang tanpa batas bila bukti playing tidak terbaca (deteksi
  bolak-balik lama tidak terpicu karena verdict tidak pernah
  berubah). Watcher juga belum memeriksa iklan.
- Sekarang **satu profil hanya satu perintah play aktif**: klik
  play/header/baris pertama memakai kunci per profil (jalur yang
  kalah dibatalkan, bukan antre), ensure play kedua dibatalkan,
  watcher tidak mengklik saat alur makro memegang perintah, dan
  tahap play tidak lagi ditinggal jalan di belakang sesudah timeout.
- **Tanda pause = kunci klik**: bukti playing apa pun (label pause
  bahasa apa pun, mediaSession, progress bergerak, judul tab lagu)
  menghentikan klik dan memulihkan anggaran klik. Simpan makro /
  scan ulang saat sudah playing selesai tanpa navigasi/klik.
- Bukti berhenti harus konsisten: **3 bacaan paused/player kosong
  dalam rentang ≥4 detik** (bukan 2 bacaan 1 detik), label tombol
  harus benar-benar tanda play saat diklik, cooldown sesudah klik
  20 detik, dan **anggaran keras maks 2 klik play per 5 menit**
  bila tidak ada bukti playing di antaranya — sesudah itu makro
  berhenti mengklik dengan status jelas; scan ulang manual
  Auto Play membuka anggaran lagi.
- **Iklan tidak pernah diklik** play/pause/header/baris, di semua
  jalur termasuk watcher.
- Catatan: ekstensi auto-play/auto-unpause lama di profil (bila
  masih aktif) adalah pengklik di luar aplikasi dan bisa tetap
  rebutan — matikan ekstensi itu, makro bawaan sudah menangani.

### Fingerprint dirapikan: bahasa, font, ClientRect konsisten
- **Bahasa mengikuti negara IP proxy di semua jalur** (Start, Login
  Manual, restart clean RAM, buka lagi sesudah update) dan untuk semua
  negara (DE, FR, GB, SG, SE, ID, dll): `navigator.language(s)`,
  header `Accept-Language`, `--lang` Chromium, dan bahasa tersimpan di
  folder profil (`intl.accept_languages`) sekarang satu sumber dari
  locale IP. Sebelumnya bahasa tersimpan profil lama bisa tertinggal
  (mis. id-ID) dan tab restore bisa termuat sebelum override bahasa
  terpasang, sehingga situs cek membaca "Language Anomaly".
- **Font hanya set OS profil**: profil Windows hanya mengaku font
  Windows wajar; font macOS/Linux dari data lama/restore tidak ikut.
  Perbaikan penting: pengukuran font yang tidak dimiliki kini memakai
  generic fallback yang memang ditulis (monospace/serif/sans-serif),
  bukan selalu sans-serif — cara lama membuat detector membaca font
  macOS/Linux sebagai terpasang di profil Windows (whoer: Fonts
  Windows+macOS+Linux).
- **ClientRect valid dan stabil**: noise sub-piksel sangat halus
  (maks ~0,01px), stabil per profil dan konsisten untuk rect yang
  sama, relasi DOMRect tetap benar (right-left=width dst), tidak
  menggeser layout/klik. Mengatasi "ClientRect Fingerprint Invalid".
- Seed/identitas profil tidak diubah massal. Catatan: proxy DC tetap
  terbaca sebagai koneksi server (mis. stack Linux di whoer) — itu
  sifat proxy-nya, tidak bisa dihilangkan aplikasi; yang bisa bersih
  hanya proxy ISP/residential. Sesudah update, Stop→Start profil lalu
  cek ulang whoer/todetect.

### Makro disederhanakan jadi 3 ceklis + scan ulang per ceklis
- Makro Spotify sekarang cuma 3 ceklis di semua tempat (🎵 Makro
  Global, sub menu 🎵 Makro, Edit Profil — tetap sinkron):
  1. **⏯ Auto Play** (pengganti Non-pause): cek tombol pause/play —
     tanda pause = lagu jalan, dibiarkan; tanda play = berhenti,
     ditekan play. Anti toggle on-off tetap. Sesudah clean RAM,
     Auto Play ini yang memastikan play bila ON.
  2. **🎤 Follow + Like list lagu**: hanya follow artis + like lagu
     dari daftar lagu (patokan isi Liked Songs tetap). Daftar
     kosong = follow saja.
  3. **🔀 Shuffle + Looping**: dicek 1x saja saat mulai play
     (patokan tanda pause), plain shuffle + repeat all, tidak
     dicek watcher berulang lagi.
- Dihapus: ceklis **Auto play habis clean RAM** dan field **Jumlah
  lagu per artis (1–10)** beserta like lagu teratas/top-N. RAM
  guard tetap ada (bukan makro).
- Tiap ceklis punya tombol **🔄 Scan ulang** manual (popup Makro,
  Makro Global, Edit Profil): profil berjalan langsung
  menjalankannya tanpa Stop-Start, status tahap/error jelas,
  batas waktu tiap tahap tetap. Ceklis yang masih OFF dilewati
  dengan keterangan (simpan dulu).
- Migrasi setting lama aman: Non-pause lama → Auto Play, Auto play
  habis clean RAM lama → Auto Play ON, jumlah lagu per artis lama
  diabaikan; backup lama tetap bisa di-restore.

### Makro tidak bengong sesudah follow: tiap tahap ada batas waktu
- Perbaikan bug makro berhenti di halaman artis sesudah follow dan
  tidak lanjut mencari list lagu. Penyebabnya satu tahap makro
  (buka artis/follow/cek halaman) bisa menggantung tanpa batas saat
  halaman/proxy lambat, sehingga tahap berikutnya tidak pernah
  mulai.
- Sekarang tiap tahap makro punya batas waktu: buka artis, follow,
  like lagu teratas, baca Liked Songs, cari tiap lagu di list,
  play, dan shuffle/looping. Tahap yang timeout/gagal dicatat
  sebagai masalah di status profil, lalu makro TETAP lanjut ke
  tahap berikutnya — follow gagal/tidak terverifikasi tetap lanjut
  cari list lagu, like yang belum, lalu play Liked Songs.
- Status profil menunjukkan tahap yang sedang jalan (membuka artis,
  follow selesai lanjut cek Liked Songs, mencari lagu, lanjut
  play), jadi tidak terlihat bengong tanpa keterangan.
- Tetap idempoten: tidak pernah unfollow/unlike, yang sudah
  follow/like dilewati. Tahap yang timeout tidak ditandai selesai,
  jadi dicoba lagi pada jalan berikutnya.

### Makro Global setara semua setting, sub menu Makro tidak kosong lagi
- Simpan 🎵 Makro Global kini berlaku ke SEMUA profil (tombol
  "Terapkan ke semua" dihapus, Simpan saja cukup) dan nilainya ditulis
  ke tiap profil, jadi sub menu 🎵 Makro, tab Makro di Edit Profil,
  dan ceklis Auto ON di baris profil selalu menampilkan nilai yang
  sama persis dengan Makro Global. Tidak perlu copy-paste lagi.
- Migrasi otomatis: makro global yang sudah tersimpan sebelum update
  ini langsung diterapkan ke semua profil saat aplikasi menyala.
- Sesudah Simpan makro (global, sub menu, Edit Profil, ceklis Auto
  ON), profil yang berjalan langsung menjalankan perintah baru di
  sesi yang sama — follow artis, lengkapi Liked Songs, play, plain
  shuffle + looping — tanpa Stop lalu Start. Status profil
  menunjukkan makro sedang menjalankan perintah baru; lagu yang
  sudah jalan tidak di-toggle. Profil berhenti berlaku saat Start
  berikutnya, profil belum login jalan otomatis sesudah login.
- Simpan di sub menu Makro dengan cakupan Semua profil ikut
  memperbarui Makro Global. Simpan satu/sebagian profil hanya mengubah
  profil itu (lepas dari global, diberi label jelas); mematikan ceklis
  Auto ON satu profil meminta konfirmasi khusus profil itu.

### Restore mode lengkapi: tanda tanya dilengkapi, yang ter-setting tidak ditimpa
- Restore kini menggabung, bukan melewati/menimpa: profil yang cocok
  (ID sama, atau nama+negara sama) mempertahankan persis field yang
  sudah ter-setting (proxy, fingerprint/seed, timer, makro, negara,
  GPS, cookie); hanya field kosong/belum ter-setting yang dilengkapi
  dari file restore.
- Profil hasil restore yang fingerprint-nya belum ter-setting
  ("? core · ? GB") otomatis dilengkapi fingerprint wajar yang unik
  per profil (seed berbeda tiap profil, kombinasi core/RAM/resolusi
  acak), termasuk alias field backup lama (cores/memory/screenWidth
  dll). Restore ulang tidak mengubah identitas yang sudah ter-setting.
- Laporan restore: ditambah X profil baru, dilengkapi Y profil,
  dilewati Z karena sudah ter-setting.
- Dialog pengaturan tanpa scroll: tombol Simpan/Terapkan/Batal selalu
  terlihat di header atas sticky (Makro Global, Makro, Timer,
  Backup/Restore, Edit Profil, Set/Daftar Proxy, dan dialog lain),
  isi dipadatkan (font/jarak kecil, penjelasan dipersingkat, pilihan
  makro dua kolom) supaya muat satu layar sebisa mungkin. Tidak ada
  tombol duplikat di bawah.


### Makro tidak lagi oprek on-off saat lagu sudah jalan
- Satu bukti lagu jalan saja cukup untuk makro berhenti mengklik:
  label Pause (semua bahasa locale profil, mis. Pausa/Pausar),
  mediaSession playing, progress/posisi bergerak, atau judul tab
  memuat lagu yang sedang termuat. Label Pause dengan progress
  beku tidak lagi memicu klik/reload.
- Klik play hanya sesudah paused terkonfirmasi 2 bacaan konsisten
  berjarak (player kosong juga 2 bacaan untuk tombol header/baris
  pertama). Status tidak jelas = tunggu dan baca lagi, tidak klik
  tebak. Klik dicek ulang atomik di elemen tombol sesaat sebelum
  klik, jadi label yang berubah jadi Pause tidak ikut terklik.
- Satu klik per percobaan + cooldown 12 detik sesudah klik sebelum
  klik berikutnya. Pola play/pause bolak-balik dalam waktu singkat
  terdeteksi sebagai toggle: makro berhenti mengklik profil itu
  5 menit dengan status jelas, bukan terus oprek.
- Shuffle/looping: sudah plain shuffle + repeat all = tidak klik;
  status mode tidak terbaca (unknown) = tidak klik + cooldown,
  dihormati di semua jalur termasuk watcher.

### Privasi IP: pilihan Proxy/Direct eksplisit, backup per negara, restore tidak menimpa
- Mode koneksi profil kini pilihan eksplisit di Edit Profil:
  **🛡 Proxy** (bawaan, aman) vs **⚠ Direct — IP asli PC/RDP
  terbaca**. Direct hanya aktif bila dipilih sendiri dengan
  konfirmasi peringatan; tidak pernah jadi bawaan/fallback dari
  restore, impor, clone, Set proxy, edit, timer, atau Cek IP.
  Mode belum dipilih/proxy kosong = Start dan Cek IP menunggu
  pilihan, bukan jalan direct diam-diam.
- Cek IP profil wajib lewat proxy profil itu. Proxy kosong/gagal
  tidak pernah fallback direct dan tidak mengubah label negara,
  GPS, timezone, atau bahasa profil. Hasil scan direct lama pada
  profil wajib proxy/negara luar dibersihkan dari tampilan.
- Bila IP keluar terbaca negara berbeda dari proxy terpasang,
  baris profil menampilkan peringatan merah dan kill switch
  menghentikan profil berjalan (2x ketidakcocokan tegas, cookies
  disimpan). Kolom IP menampilkan jelas **via proxy** vs
  **direct ⚠ IP asli** vs **mode belum dipilih ⚠**.
- **Backup per negara**: dialog Backup/Restore punya pilihan
  negara (Semua negara / negara yang ada + jumlah profil /
  Tanpa Negara). File hanya berisi profil negara itu (+ cookies,
  data ekstensi, proxy yang dipakai profil itu), nama file
  mengandung kode negara + tanggal, format sama dan bisa
  di-restore lagi. Password dashboard tetap berlaku.
- **Restore tidak pernah menimpa profil yang sudah ada**: ID atau
  nama yang sama dilewati dan dilaporkan (ditambah X, dilewati Y
  karena sudah ada); proxy, cookie, dan setting profil lama —
  termasuk profil Singapura yang sudah dipasangi proxy — utuh.
- **Diagnosa gagal play spesifik**: status tidak lagi tebakan umum.
  Makro membedakan iklan sedang jalan (ditunggu selesai, batas
  waktu diperpanjang), dialog/banner menghalangi (ditutup
  otomatis), Liked Songs kosong, error playback Spotify (teks
  toast ditampilkan), lagu termuat tapi progress macet (reload
  sekali), tombol play tidak ditemukan/nonaktif, tab tidak fokus,
  dan IP tidak sesuai negara akun — yang terakhir berhenti cepat
  dengan pesan "pasang proxy <negara>" tanpa klik play berulang
  80 detik. Play terkonfirmasi kini mensyaratkan progress/posisi
  bergerak atau mediaSession playing, bukan label Pause saja.
- **Tombol 👁 View** di baris profil berjalan: jendela Chrome
  profil itu dibawa ke depan (restore bila minimize, fokus, tab
  Spotify aktif) dan judul tab diberi prefix [nama profil] agar
  dikenali di taskbar/Alt-Tab; profil baru bawaan prefix judul ON.
  Profil berhenti tidak menampilkan tombol View. View ikut
  password dashboard bila terpasang.
- **Baris profil lebih rapi**: ikon History, 🎵 makro, ⏱ timer
  (dan kunci browser) tidak lagi tampil di baris profil — semuanya
  masuk dialog **Edit Profil** tab **⏱ Timer, Makro & History**
  (bagian Timer, Makro Spotify, dan 🧹 Hapus History + Cache;
  kunci browser di tab Browser & Fingerprint). Baris profil
  tinggal Start/Stop, 👁 View, 🔑 Login, Auto ON Makro, dan Edit.
  Fungsi dan syaratnya sama (History hanya saat profil tertutup),
  password dashboard tetap berlaku. Popup makro/timer massal di
  Aksi Massal tidak berubah.

### Audit menyeluruh: bugfix keamanan, proxy sinkron, tombol duplikat
- Keamanan: jalur API huruf kapital (mis. `/API/BACKUP`) tidak lagi
  bisa melewati sesi + kunci password. Password proxy tidak lagi
  dikirim/ditampilkan ke dashboard (placeholder ••••••, password lama
  dipertahankan bila tidak diubah) dan username proxy ikut
  terenkripsi di disk. File data rusak dikarantina
  (`*.corrupt-<waktu>`) bukan ditimpa kosong; file kunci password
  rusak = dashboard tetap terkunci (hapus file untuk reset).
- Tombol Ekstensi, Import Chrome, dan Rotasi Grup tampil lagi
  (sebelumnya crash diam-diam). Toast/pesan error kini tampil di
  atas dialog. Hapus negara memakai dialog aplikasi. Tombol Simpan
  ganda di Edit Profil dihilangkan; simpan tidak bisa dobel dan
  error tampil. Hitungan terpilih menampilkan terlihat vs di
  negara lain.
- Profil seragam: impor Chrome mengikuti makro global + wajib
  proxy; clone dapat fingerprint baru dan peringatan bila profil
  berjalan; Login Manual mem-backup cookie lama dan memblokir
  proxy mati seperti Start; ganti/hapus cookie mereset state
  makro/badge; Stop saat profil dibuka membatalkan Start; rotasi
  dan buka-lagi-habis-update lewat jalur Start resmi; label
  negara/GPS mengikuti geo live saat Start.
- Makro: verifikasi follow tidak bisa unfollow; label tombol
  bahasa DE/FR/SE/dll dikenali; cooldown shuffle dihormati;
  autoplay habis clean RAM hanya bila opsinya ON.
- Proxy sinkron: hasil cek swapped/protokol dari daftar tersimpan
  persisten; label Dipakai persis host:port+username; Cek IP
  memperbarui negara/GPS profil tanpa duplikat pool; Direct
  membersihkan metadata proxy lama; Terapkan massal menyimpan
  ms/health; hitungan mati tidak dobel; pencarian pool reset dan
  cocok nama negara.
- Backup kini membawa daftar proxy tersimpan + pengaturan RAM
  Guard; restore menormalisasi field dan membersihkan cookie lama
  bila backup tidak membawa cookie profil itu. Update lebih aman:
  ZIP per-commit, hanya fast-forward, tidak membunuh Node aplikasi
  lain, berhenti bila port masih dipakai server lama.


### Makro global + edit proxy sinkron daftar tersimpan
- Tombol **🎵 Makro Global** di Aksi Massal: satu pengaturan makro
  (Auto ON, non-pause, artis, daftar lagu untuk di-like, jumlah lagu
  per artis, shuffle+looping) untuk semua profil pengikut global,
  tersimpan di `data/settings.json` dan ikut Backup/Restore.
  Dialog menampilkan berapa profil mengikuti global vs pengaturan
  sendiri. **Simpan** hanya mengubah pengikut global (yang berjalan
  langsung menjalankan makro baru); **Terapkan ke semua profil**
  (dengan konfirmasi jumlah profil) menjadikan semua profil
  pengikut global. Pertama kali dibuka, makro global diisi dari
  pengaturan makro aktif yang paling umum; profil lama tidak
  ditimpa diam-diam dan tetap pengaturan sendiri sampai user
  menerapkan ke semua atau mencentang **Ikuti makro global** di
  Edit Profil → Timer & Lainnya. Profil baru/restore otomatis
  mengikuti global. Baris profil pengikut ditandai 🌐. Mengubah
  makro global/terapkan semua kena kunci password dashboard.
- Edit Profil → Proxy & Jaringan kini punya **Pilih dari daftar
  proxy tersimpan** (grup ISP/DC/Belum dicek, negara, ms, label
  Dipakai/Belum dipakai/Mati, ada pencarian). Memilih satu mengisi
  proxy profil dari daftar; kredensial tidak ditampilkan (diambil
  server-side). Sebaliknya proxy manual yang disimpan di Edit
  Profil otomatis masuk/ter-update di daftar tersimpan yang sama
  (dedupe host:port+username, info negara/ISP-DC/ms/health dari
  cek terakhir ikut), begitu pula proxy hasil Set proxy massal dan
  hasil Cek IP profil. Mengedit proxy memperbarui entri yang sama,
  bukan duplikat; memilih Direct/mengosongkan proxy profil tidak
  menghapusnya dari daftar tersimpan.
- SERVER_VERSION 48.

### Ceklis lepas otomatis sesudah Pindah negara
- Sesudah aksi massal Pindah negara berhasil, ceklis profil yang
  baru dipindah dilepas otomatis dan hitungan "profil dipilih"
  serta tombol aksi massal langsung menyesuaikan. Alur filter
  negara → ceklis semua → pindah ke negara lain kini berakhir
  tanpa ada yang terceklis. Profil yang gagal dipindah tetap
  terceklis supaya kelihatan.
- SERVER_VERSION 47.

### Validasi login Spotify dengan bukti halaman akun
- Login Spotify kini divalidasi berlapis: tautan profil pengguna
  (/user/…) di header/nav/menu akun = bukti login. Bila tampilan
  campur/tidak pasti, atau sebelum memvonis belum login, aplikasi
  membuka tab latar sementara ke Liked Songs — halaman yang hanya
  bisa diakses akun login. Termuat sebagai Liked Songs = login ✓;
  dialihkan ke halaman login = belum login -; timeout/tidak
  dikenal = belum pasti ? dan dicek lagi otomatis.
- Tab cek ditutup sesudah validasi, tab yang sedang play tidak
  disentuh, dan nama/email/ID akun serta token/cookie tidak
  dibaca/disimpan (cukup ada/tidak ada). Validasi dibatasi sekali
  per profil per 2 menit agar tidak berat untuk banyak profil.
- SERVER_VERSION 46.

### Deteksi login Spotify tidak salah vonis
- Profil ber-cookie yang halamannya lambat/consent banner tidak lagi
  langsung divonis "belum login": status login dipastikan dulu dengan
  cek berulang ~40 detik (reload sekali hanya bila halaman kosong/
  tidak dikenal; halaman login/captcha tidak diganggu). Tanda login
  dan tombol login dikenali dalam berbagai bahasa (avatar/menu akun,
  player, Log in/Masuk/Anmelden/dll).
- Hasilnya dibedakan: login terdeteksi → makro jalan; belum login
  tegas berulang → status "cookie kedaluwarsa / sesi habis, login
  ulang" + badge Spotify -; belum pasti (halaman tidak termuat/
  proxy lambat) → status "belum bisa dipastikan, akan dicek lagi"
  dan makro dicoba lagi otomatis, bukan gagal permanen. Keberadaan
  cookie saja tidak dianggap login, nilai cookie tidak dibaca.
- Login manual di profil berjalan tetap memicu makro otomatis tanpa
  Stop→Start.
- Audit jalur cookie restore→Start: cookie restore kini dinormalisasi
  penuh sebelum disimpan/di-inject (expirationDate, sameSite
  no_restriction, hostOnly, __Host-), jendela kecil tidak lagi
  membuka Spotify sebelum cookie masuk, halaman yang terlanjur
  termuat dimuat ulang sesudah inject, dan cookie restore yang
  kedaluwarsa/gagal inject tidak terhapus dari file oleh simpan
  berkala. Cookie yang memang kedaluwarsa di sisi Spotify tetap
  harus login ulang — itu bukan bug inject.
- SERVER_VERSION 45.

### GPS, timezone & bahasa mengikuti IP proxy
- Sesudah Terapkan proxy berhasil (tersimpan/tempel baru, massal/1
  profil, termasuk beda negara yang disetujui, juga simpan dari
  Edit Profil), GPS profil diset ke lokasi IP proxy: koordinat
  kota dari hasil cek geo bila ada, disimpan juga di daftar proxy.
  Bila hanya negara yang diketahui, dipakai koordinat ibu kota
  sebagai perkiraan (ditandai "perkiraan ibu kota" di toast dan
  Edit Profil). Lokasi proxy tidak diketahui → GPS lama tetap.
- Timezone dan locale/bahasa browser ikut negara proxy
  (GB→en-GB, DE→de-DE) supaya IP, GPS, timezone, dan bahasa
  selaras — sinyal yang tidak selaras memicu deteksi bot. WebRTC
  tetap lewat proxy (UDP non-proxy dimatikan) kecuali user sendiri
  memilih mode "Biarkan" di Edit Profil.
- Profil yang sedang berjalan: perubahan berlaku saat Start
  berikutnya, tidak di-restart paksa. Saat Start, GPS/timezone/
  bahasa tetap dicek ulang dari IP live; GPS tersimpan jadi
  cadangan bila cek live tidak memberi koordinat.
- SERVER_VERSION 44.

### Label negara profil mengikuti IP proxy
- Sesudah Terapkan proxy berhasil, label negara profil berubah
  mengikuti negara IP proxy yang dipakai (dinormalisasi,
  UK/English→GB), termasuk bila proxy beda negara dipasang
  dengan persetujuan. Badge, grup, filter, dan ringkasan
  langsung mengikuti; toast menyebut negara barunya.
- Negara proxy tidak diketahui → label lama tetap. Bahasa,
  timezone, dan nama profil tidak diubah.
- SERVER_VERSION 43.

### Negara "English"/"UK" menyatu jadi GB
- Profil/proxy yang negaranya tersimpan sebagai nama bahasa
  ("English", "UK", "Inggris", "en-GB") kini dinormalisasi jadi
  **GB** di label, grup, filter, dan pencocokan proxy Sesuaikan
  negara — tidak ada grup UK/English terpisah, dan proxy GB
  langsung cocok tanpa pindah negara manual.
- Varian bahasa negara lain juga menyatu: German/Deutsch→DE,
  French/Français→FR, Swedish/Svenska→SE, Singapore→SG,
  Indonesian/Bahasa Indonesia→ID. Kode "en" saja tidak dipetakan
  (ambigu).
- SERVER_VERSION 42.

### Perbaikan Terapkan Set proxy + tombol hanya di atas
- Tombol Batal / Cek ms / Terapkan di dialog Set proxy dan
  Daftar Proxy kini hanya ada di atas (duplikat di bawah
  dihilangkan).
- Terapkan kini selalu memberi umpan balik yang kelihatan:
  status proses di bawah header dialog, lalu hasil akhir
  (berapa profil terpasang, berapa dilewati + alasannya).
  Sebelumnya pesan hasil/gagal tampil sebagai toast yang
  tertutup dialog, sehingga klik Terapkan terasa tidak
  berfungsi — terutama bila proxy yang diceklis negaranya
  beda dengan profil dan 🌍 Sesuaikan negara profil ON:
  kini alasannya dijelaskan dan ditawarkan memasang juga
  (Sesuaikan negara dimatikan untuk penerapan itu saja)
  atau memilih proxy negara yang sama.
- Ceklis 🌍 Sesuaikan negara profil dipindah ke atas, di
  atas daftar proxy, lengkap dengan negara profil terpilih,
  supaya tidak tersembunyi di bawah scroll. Proxy terpilih
  yang tersembunyi oleh kolom pencarian tetap ikut
  Terapkan dan kini diberi keterangan.
- SERVER_VERSION 41.

### Baris profil lebih bersih: catatan cookie bundle disembunyikan
- Catatan otomatis "Cookie bundle … | negara dari geolocation
  cookie: …" tidak lagi ditampilkan di bawah nama profil, jadi
  baris profil lebih pendek/bersih. Jumlah cookie 🍪 tetap tampil
  ringkas, catatan manual tetap tampil, dan catatan asli tetap ada
  di Edit Profil (data tidak dihapus).
- SERVER_VERSION 40.

### Format badge akun: Spotify ✓ · YouTube ✓ · YT Music -
- Badge akun di sebelah nama profil kini memakai format ringkas
  per layanan: **✓** bila akun login, **-** bila belum login,
  **?** bila belum diketahui, mis. `Spotify ✓ · YouTube ✓ ·
  YT Music -`. Warna lembutnya tetap: hijau login, oranye belum,
  abu-abu belum diketahui.
- SERVER_VERSION 39.

### Badge akun YouTube & YouTube Music per profil
- Di sebelah nama profil kini ada tiga badge kecil sebaris badge
  negara: **🎧** Spotify, **▶ YT** YouTube, **♪ YTM** YouTube
  Music. Hijau lembut = akun terdeteksi sudah login, oranye lembut =
  belum login, abu-abu = belum diketahui; arahkan kursor ke badge
  untuk nama layanan + waktu cek terakhir. Bar statistik menampilkan
  ringkasan login/belum ketiganya (`🎧 x/y ▶ x/y ♪ x/y`).
- Deteksi YouTube/YT Music hanya dari tab yang memang sudah terbuka
  di domain itu pada profil berjalan (cek ringan tiap 15 detik, makro
  OFF sekalipun). Aplikasi tidak membuka tab baru / navigasi paksa
  hanya untuk cek badge, jadi profil yang tidak pernah membuka
  YouTube badge-nya tetap belum diketahui sampai tab YouTube/YT
  Music dibuka sekali di profil itu.
- Status terakhir disimpan persisten per profil (ikut
  Backup/Restore, clone mulai dari belum diketahui), jadi profil
  berhenti tetap kelihatan. Email/nama akun tidak
  ditampilkan/disimpan.
- SERVER_VERSION 38.

### Badge akun Spotify per profil
- Di sebelah nama profil (sebaris badge negara) kini ada badge
  kecil: **🎧 Login**
  (hijau lembut, akun Spotify terdeteksi sudah login), **🎧 Belum
  login** (oranye lembut), atau **🎧 ?** (belum diketahui). Bar
  statistik juga menampilkan ringkasan `🎧 X login · Y belum`.
- Profil berjalan dideteksi live dari tab Spotify-nya, makro OFF
  sekalipun (deteksi ringan tiap 15 detik, makro tidak dijalankan).
  Status terakhir disimpan persisten per profil, jadi profil
  berhenti tetap kelihatan sesudah restart; arahkan kursor ke badge
  untuk waktu cek terakhir. Ikut Backup/Restore, clone profil mulai
  dari belum diketahui. Email/nama akun tidak ditampilkan/disimpan.
- Jendela Login Manual adalah browser eksternal tanpa akses
  halaman, jadi badge-nya memakai status terakhir dan diperbarui
  saat profil di-Start berikutnya.
- SERVER_VERSION 37.

### Patokan makro: isi Liked Songs sebenarnya
- Mode daftar lagu spesifik kini membaca **Liked Songs**
  (`/collection/tracks`, termasuk virtual scroll secukupnya) sebagai
  patokan, bukan cuma ingatan aplikasi: lengkap = langsung play tanpa
  scan like; kurang = lengkapi judul yang belum ada saja; kosong =
  isi sesuai daftar perintah. Lagu ekstra dibiarkan, tidak pernah
  unlike.
- State persisten tetap melewati follow artis bila setting sama dan
  tetap jadi patokan mode top-N; tapi bila Liked Songs ternyata
  kurang (mis. unlike manual), yang kurang dilengkapi juga.
- Liked Songs gagal dibaca (belum login/halaman tidak termuat) tidak
  dianggap kosong: scan like dilewati, tidak ditandai selesai.
- Login manual di profil berjalan kini terdeteksi otomatis: sesudah
  halaman Spotify stabil ~6 detik, alur makro penuh jalan sendiri di
  sesi yang sama (follow, lengkapi Liked Songs, play) — tidak perlu
  Stop lalu Start lagi. Sekali per transisi login; gagal = cooldown
  2 menit, maks 3x. Mengaktifkan/mengubah setting makro saat profil
  berjalan juga langsung menjalankan alur. Makro OFF = tidak jalan.
- SERVER_VERSION 36.

### Makro tidak scan like berulang
- Scan follow+like makro Spotify kini ditandai selesai secara
  **persisten per profil** (signature setting: mode like, daftar
  artis, daftar lagu, jumlah lagu per artis). Setting sama = buka
  profil langsung ke Lagu yang Disukai + play, tanpa scan lagi
  (tahan restart server). Setting berubah = scan sekali lagi.
- Lagu spesifik yang tidak ketemu dicatat di state agar tidak scan
  ulang terus; gagal login/artis tidak ketemu/follow-like gagal
  tidak ditandai selesai. State ikut Backup/Restore, clone profil
  tidak mewarisinya.
- Tombol kecil **🔄 Scan ulang makro** di Edit Profil → makro dan
  popup 🎵 Makro untuk reset manual (kena password lock).
- SERVER_VERSION 35.

### Shuffle biasa, bukan Smart Shuffle
- Makro Shuffle+Looping kini menargetkan **Shuffle biasa ON**, bukan
  Smart Shuffle. Penyebab sebelumnya: label "Enable Smart Shuffle"
  (artinya shuffle biasa sedang ON) terbaca sebagai OFF sehingga
  makro mengklik sekali lagi dan masuk Smart Shuffle.
- State tombol dibaca sebagai 3-state (off / biasa / smart, label
  EN+ID); klik hanya bila off atau smart, dibaca ulang tiap klik,
  maks 4 klik, berhenti + cooldown 60 detik bila state tidak
  berubah/tidak dikenal. Looping (repeat all) tidak berubah.
- SERVER_VERSION 34.

### Baris profil ringkas: RAM + waktu saja
- Kolom status tiap profil kini hanya menampilkan status
  Berjalan/Berhenti, RAM, dan waktu/countdown **hanya bila timer
  di-setting/aktif** (termasuk jeda acak massal). Ringkasan makro,
  nama artis, "play terkonfirmasi", "Non-pause", kill switch aktif,
  dan riwayat restart RAM tidak lagi memenuhi baris.
- Peringatan penting tetap tampil: proxy kosong (Start diblokir),
  proxy mati/kill switch menghentikan profil, gagal play + alasan,
  Spotify belum login, dan error RAM.
- Padding baris tabel diperkecil agar daftar profil lebih pendek.
- SERVER_VERSION 33.

### Cek update 30 detik + deteksi commit (perbaikan update tidak sampai)
- Cek update diam-diam kini **langsung** saat dashboard dibuka dan saat
  jendela kembali fokus (tanpa jeda menit), lalu **poll tiap 30 detik**
  — tombol kuning "Update tersedia" muncul nyaris seketika. Cek yang
  bersamaan digabung jadi satu request.
- Perbaikan bug dialog "Sudah versi terbaru (versi 30, commit
  <commit v31>)": raw CDN yang basi membaca versi lama membuat update
  tidak pernah ditawarkan. Sekarang commit main diambil dari info/refs
  git (tanpa rate-limit, tidak basi), server.js dibaca raw pada commit
  itu, dan update tersedia bila **versi remote > lokal ATAU commit
  remote berbeda dari commit lokal tercatat**. Commit lokal dicatat
  otomatis bila isi server.js identik dengan remote (mis. setelah
  update manual ZIP), jadi tidak ada nag versi-sama.
- SERVER_VERSION 32.

### Cek update lebih sering + proxy mati + anti-duplikat
- Cek update diam-diam kini saat dashboard dibuka, **tiap 5 menit**, dan
  saat jendela kembali fokus (maks 1×/menit) — tombol kuning "Update
  tersedia" muncul cepat setelah ada versi baru.
- Proxy tersimpan punya status kesehatan dari hasil Cek ms. Membuka
  **📦 Daftar Proxy** otomatis mengecek semua proxy tersimpan (maks
  1×/5 menit): yang gagal ditandai **🔴 Mati** (+ nama profil bila masih
  dipakai), muncul notifikasi, dan tombol **🗑 Buang proxy mati (n)**
  membuangnya sekali klik setelah konfirmasi. Tidak ada penghapusan
  otomatis. Proxy mati tidak ikut tombol Pilih semua / Pilih yang belum
  dipakai.
- **Anti-duplikat** di semua jalur (tempel, simpan, daftar tersimpan,
  Terapkan) berdasarkan host:port+username: tempelan yang sama/sudah
  tersimpan dilewati dengan catatan "♻ n duplikat dilewati", daftar
  tidak pernah menampilkan proxy yang sama dua kali, penggabungan
  mempertahankan info terbaik/terbaru (hidup, tipe, negara, ms terkecil).
- SERVER_VERSION 31.

### Tanda proxy yang sudah digunakan + banner update dihapus
- **Banner update dihapus** sama sekali. Tombol **Update** di header kini
  **selalu tampil**: abu-abu "⬆ Update aplikasi" bila sudah terbaru,
  **kuning terang bertitik** "⬆ Update tersedia (versi X)" bila ada versi
  baru. Opsi warna banner & tampil/sembunyi tombol Update di Edit Tata
  Letak ikut dihapus.
- Di dialog **Set proxy** dan **📦 Daftar Proxy**, tiap proxy tersimpan ada
  label **🟠 Dipakai X profil** (+ nama profil, baris agak redup) atau
  **🟢 Belum dipakai**, dihitung dari setting proxy profil saat ini
  (cocok host:port+username). Hitungan dipakai/belum tampil per grup dan
  di ringkasan dialog.
- Tombol **🟢 Pilih yang belum dipakai** menceklis hanya proxy kosong
  (mengikuti pencarian yang aktif). Proxy yang sudah dipakai tetap bisa
  diceklis untuk dipakai bareng lagi.
- SERVER_VERSION 30.

### Set proxy: pembagian otomatis merata, tanpa opsi tambahan
- Opsi **1 proxy untuk X profil** dihapus dari dialog Set proxy. Proxy yang
  diceklis langsung dibagi **otomatis semerata mungkin** ke profil terpilih
  (tetap sesuaikan negara): proxy lebih banyak dari profil = 1 proxy per
  profil, sisanya tidak dipakai; proxy lebih sedikit = dibagi rata
  (mis. 11 profil + 4 proxy = 3+3+3+2). Pratinjau menampilkan ringkasan
  per proxy → nama profil.
- SERVER_VERSION 29.

### Proxy disederhanakan: ceklis langsung, tanpa langkah perantara
- Dialog **Set proxy**: proxy tersimpan tampil langsung sebagai daftar
  ceklis terpisah grup **🏠 ISP / 🖥 DC / ❔ Belum dicek** (ceklis, negara,
  ms, host:port). Ceklis yang mau dipakai → **Terapkan** (tetap sesuaikan
  negara profil + 1 proxy untuk X profil). Tombol cepat **Pilih semua ISP /
  Pilih semua DC / Kosongkan**, pencarian host/negara.
- Proxy baru kini di bagian **➕ Tempel proxy baru** di bawah daftar:
  tempel → Cek ms, dengan opsi **Simpan otomatis ke daftar setelah Cek ms**
  (bawaan ON, hanya yang berhasil).
- Dialog **📦 Daftar Proxy**: daftar grup ceklis yang sama + tempel/cek/
  simpan proxy baru + hapus per proxy/grup/terpilih.
- Kunci password dashboard tetap berlaku untuk aksi proxy.
- SERVER_VERSION 28.

### Tombol Daftar Proxy mandiri + header compact
- Tombol **📦 Daftar Proxy** sendiri di header dashboard: buka daftar proxy
  tersimpan **tanpa memilih profil dulu** — tempel proxy, **Cek ms**
  (HTTP/SOCKS5, ISP/DC, negara), ceklis pilih, **💾 Simpan terpilih/semua**
  ke pool, lihat pool terpisah grup ISP / DC / Belum dicek plus hitungan
  **per negara**, cari/filter per host/negara/tipe, muat & hapus per
  proxy/grup. Dialog Set proxy massal tetap jalan seperti sebelumnya.
  Simpan/hapus/cek tetap kena kunci password dashboard seperti aksi penting
  lain.
- **Header dirapikan compact**: judul+subtitle kecil di kiri, tombol-tombol
  rapat 1–2 baris tanpa kotak grup/ruang kosong besar, padding header
  dipangkas, bar statistik tetap 2 baris kiri, pill negara baris sendiri.
  Edit Tata Letak tetap jalan.
- SERVER_VERSION 27.


### Kunci password dashboard (semua aksi penting)
- **🔐 Password Dashboard** (buat/ubah/hapus di dialog 🎨 Tampilan, atau klik
  tombol **🔓 Password: belum ada** di header): bila terpasang, **semua aksi
  penting** butuh password — update aplikasi, hapus profil, aksi massal,
  Start/Stop/Login Manual, set proxy & pool, pindah negara, clone, timer,
  makro massal, backup/restore (termasuk unduh backup/cookies), edit/buat
  profil, pengaturan (browser default, RAM guard), Edit tata letak,
  ekstensi, dan rotasi. Melihat dashboard & statistik tetap bebas.
  Penegakan di server (bukan cuma UI): aksi saat terkunci ditolak dan
  dashboard meminta password, lalu aksi diulang otomatis.
- Sekali password benar, dashboard **terbuka 15 menit** (dari aksi terakhir);
  tombol header menunjukkan 🔒 Terkunci / 🔓 Terbuka (sisa menit) dan bisa
  diklik untuk **kunci sekarang**. Password salah diperlambat dan 5× salah
  = tunggu 1 menit.
- Password tersimpan sebagai hash scrypt+salt di `data/dashboard-lock.json`
  (tidak ikut git/backup, tidak pernah ditampilkan lagi). Belum buat
  password = perilaku seperti sebelumnya.
- **Lupa password:** tutup aplikasi, hapus `data/dashboard-lock.json`,
  buka lagi. Tidak ada password backdoor.
- SERVER_VERSION 26.

### Banner update hijau + Edit tata letak header
- Perbaikan banner "Update tersedia ke versi 24 (sekarang versi 24)":
  update hanya dianggap ada bila versi remote **lebih tinggi** dari versi
  lokal; commit berbeda dengan versi sama tidak lagi memunculkan banner.
- Banner update sekarang **hijau lembut, satu baris ringkas**
  `⬆ Update tersedia ke versi X [Update sekarang] [Nanti]`, dan selama
  banner tampil tombol **Update aplikasi** di header disembunyikan (cukup
  banner saja). Tidak ada update = tidak ada banner, tombol abu-abu.
- **✏️ Edit Tata Letak Header** di dialog 🎨 Tampilan: posisi bar statistik
  kiri/tengah, 1/2 baris, ukuran huruf statistik kecil/sedang, tampil/
  sembunyi chip negara & tombol Update, warna banner hijau/kuning. Langsung
  berlaku (live preview), tersimpan di browser ini, ada tombol Reset.
- SERVER_VERSION 25.

### Perbaikan tombol Update aplikasi
- Klik **⬆ Update aplikasi** yang terasa "mengecek lalu batal": cek versi
  sekarang paralel dari GitHub API + raw dengan cache-bust (satu sumber
  gagal/rate-limit/cache basi tidak lagi menggagalkan seluruh cek), hasil
  "sudah versi terbaru" dan error tampil sebagai dialog yang jelas (bukan
  toast sekilas), error apply menampilkan alasannya.
- Helper restart gagal start = error terlihat dan server tidak keluar
  (dulu server bisa mati diam-diam); helper menunggu port bebas sebelum
  menimpa file.
- SERVER_VERSION 24.

### Bar statistik kiri 2 baris
- Bar **Profil aktif • CPU • RAM** kembali **rata kiri** di bawah judul,
  dibuat **2 baris rapi**: baris 1 profil aktif/CPU/RAM, baris 2 chip
  negara. Ruang kosong header dirapatkan (padding/gap lebih kecil).
  Tombol update tetap abu-abu bila terbaru, kuning bila ada update.
- SERVER_VERSION 23.

### Bar statistik di tengah + banner update kuning
- Bar **Profil aktif • CPU • RAM** + chip negara sekarang **di tengah**,
  tepat di bawah judul/header (tetap kecil, warna lembut, ikut sticky,
  wrap tetap rata tengah di layar sempit).
- Banner **Update tersedia** sekarang **kuning lembut** (teks gelap,
  mudah dibaca); tombol **⬆ Update aplikasi** ikut kuning selama ada
  versi baru. Tidak ada update tetap tanpa notifikasi.
- SERVER_VERSION 21.

### Tombol update abu-abu/kuning
- Tombol **⬆ Update aplikasi** **abu-abu** bila sudah versi terbaru,
  **kuning** (+ titik) hanya bila ada update tersedia.
- SERVER_VERSION 22.

### Pool ISP/DC, proxy sesuai negara, 1 proxy untuk X profil, tombol update
- **Daftar proxy tersimpan (pool)**: panel 📦 di dialog Set proxy massal,
  terpisah grup **ISP / DC / Belum dicek**, simpan terpilih/semua, muat per
  grup/semua, hapus per proxy/grup. Tersimpan lokal saja di
  `data/proxy-pool.json` (password terenkripsi, tidak ikut backup/git);
  hasil Cek ms otomatis memperbarui tipe/negara/ms entri pool, jadi yang
  belum dicek pindah ke grup ISP/DC setelah dicek. Tombol **🏠 Hanya ISP**
  / **🖥 Hanya DC** memilih satu tipe saja.
- **🌍 Sesuaikan negara profil** (bawaan ON): profil hanya dapat proxy
  negara yang sama persis (DE←DE, SG←SG, tidak tercampur; negara proxy
  dari hasil cek). Negara tanpa proxy dilewati + dilaporkan namanya,
  tidak pernah dikasih proxy negara lain. Bisa dimatikan untuk perilaku
  lama tanpa peduli negara.
- **1 proxy untuk X profil** (1–50, mis. 5/10): satu IP dipakai bareng X
  profil di negara yang sama sebelum pindah proxy berikutnya; proxy habis
  = sisa profil dilaporkan belum kebagian, X tidak dilampaui diam-diam.
  Pratinjau + ringkasan per negara, mis. `DE 7 profil ← 2 proxy ISP
  (5+2)`, `GB 2 profil ← 0 proxy ⚠ dilewati`. Aturan ditegakkan server
  (`proxy-assign.js`), bukan cuma pratinjau UI.
- **⬆ Update aplikasi** (tombol header + banner): cek update diam-diam
  saat dashboard dibuka + tiap 45 menit — **tidak ada update = tidak ada
  notifikasi**; ada update = banner `⬆ Update tersedia ke versi X`
  dengan **[Update sekarang] [Nanti]** (Nanti menyembunyikan banner untuk
  versi itu). Klik manual tombolnya memberi tahu bila sudah terbaru.
  Terapkan selalu konfirmasi eksplisit dulu (tidak pernah diam-diam),
  memakai backup `update.js` yang sama (data/ tidak disentuh), lalu
  server **restart otomatis** dan dashboard terbuka lagi sendiri —
  tidak perlu tutup-buka manual. Restart menutup profil berjalan:
  cookies disimpan dulu, jumlah profil berjalan disebut di konfirmasi,
  dan profil itu **dibuka lagi otomatis satu per satu** oleh server
  baru (streaming terputus sesaat selama update+restart).
- SERVER_VERSION 20.

### Pilih proxy dari daftar tempelan (Set proxy massal)
- Tempel daftar proxy (mis. 30 baris) di dialog **Set proxy massal**:
  tiap baris langsung jadi baris yang bisa **diceklis/dipilih**,
  sebelum maupun sesudah **Cek ms**. Ada tombol **Semua /
  Kosongkan / Hanya yang berhasil** dan penghitung
  "Dipilih X dari Y proxy untuk N profil", plus pratinjau pembagian
  per profil (proxy nomor aslinya).
- Bawaan semua terpilih; setelah cek, yang gagal otomatis tidak
  terpilih. Ceklis manual dipertahankan saat cek ulang / ubah isi
  tempelan (dicocokkan per host:port+user).
- **Terapkan** hanya mengecek + membagi proxy yang dipilih
  (berulang bila lebih sedikit dari profil); 0 dipilih = diblokir
  dengan pesan. Yang gagal cek tetap tidak disimpan tanpa
  persetujuan. Baris format rusak ditandai ⚠ dan dilewati.
- SERVER_VERSION 18.

### Tombol hapus negara untuk negara kosong
- Negara yang tidak dipakai (0 profil) sekarang punya tombol
  **✕** di pill negara dan **🗑 Hapus negara** di judul grupnya,
  dengan konfirmasi Bahasa Indonesia. Menghapus negara hanya
  membuang labelnya dari daftar — **profil tidak pernah ikut
  terhapus**.
- Negara yang masih ada profilnya tidak menampilkan tombol
  hapus; pindahkan profilnya dulu lewat aksi massal
  **Pindah negara**, setelah kosong tombolnya muncul.
- Daftar negara tersimpan lama dinormalisasi + didedupe saat
  dashboard dibuka (mis. `sweeden` + `SE` jadi satu `SE`);
  negara kosong yang tidak dipin memang tidak tersimpan, jadi
  label lama hilang sendiri setelah normalisasi/pindah.
- SERVER_VERSION 17.

### Normalisasi negara menyeluruh (tidak berceceran lagi)
- Varian nama/typo negara otomatis disamakan ke kode ISO 2 huruf
  di server saat **load, save, restore, dan Pindah negara**:
  `sweeden`/`sweden`/`Swedia` → `SE`, `germany`/`jerman` → `DE`,
  `france`/`prancis` → `FR`, `singapore`/`singapura` → `SG`,
  `indonesia` → `ID`, `uk`/`inggris`/`england`/`great britain` → `GB`,
  dst. Negara tak dikenal dibiarkan apa adanya.
- Jadi pill/grup/filter/statistik/rotasi langsung menyatu tanpa
  pindah manual — mis. `SE Swedia 9` + `sweeden 10` jadi satu
  grup **SE 19**. Data lama ikut tersimpan sebagai kode ISO pada
  penyimpanan berikutnya.
- Aksi massal **Pindah negara** tetap ada untuk koreksi manual.
- SERVER_VERSION 16.

### Bar statistik pindah ke bawah header + warna negara lebih lembut
- Bar statistik kecil (profil aktif, CPU %, RAM %, chip negara)
  dipindah ke **tepat di bawah header**, rapat tanpa ruang kosong
  besar, di atas pill negara.
- Warna negara dibuat **lembut/tidak mencolok** (palet desaturated,
  latar chip sangat tipis, tanpa glow) di chip statistik, pill,
  judul grup, dan badge baris profil; negara aktif tetap bisa
  dibedakan, yang tidak aktif abu-abu.
- Chip statistik & badge profil tidak lagi memakai emoji bendera
  (di Windows tampil sebagai huruf sehingga terlihat dobel,
  mis. `DE DE 0`) — diganti titik warna kecil + kode negara.
- Nama negara beda/typo (mis. `sweeden`) otomatis digabung ke
  kode negaranya (`SE`) di tampilan/grup, data profil tidak diubah.
- SERVER_VERSION 15.

### Cek proxy tampil ms HTTP + SOCKS5 sekaligus
- Cek proxy (dialog **Set proxy massal** dan Edit Profil) sekarang
  menguji **HTTP dan SOCKS5 paralel** dan menampilkan ms keduanya
  satu baris: `✅ #1  HTTP 630 ms ⚡  SOCKS5 850 ms  🇸🇬 SG  DC
  host:port`. Protokol yang gagal tampil ❌ di protokol itu saja.
- ⚡ = protokol terpakai: **Otomatis** memakai yang berhasil &
  tercepat; pilihan manual HTTP/SOCKS5 tetap menentukan
  berhasil/gagal (yang lain hanya pembanding, dan bila yang dipilih
  gagal tapi satunya berhasil, pesan menyarankan ganti protokol).
  Proxy gagal tetap tidak disimpan tanpa persetujuan.
- Ringkasan rata-rata ms dihitung dari protokol terpakai.
  Cek massal 4 proxy sekaligus (tiap proxy 2 protokol paralel).
- SERVER_VERSION 14.

### Hasil cek proxy lebih rapi + tombol dialog di atas
- Dialog **Set proxy massal**: hasil cek ms sekarang ringkasan
  (`✅ 4 berhasil • ❌ 0 gagal • rata-rata 783 ms`) + satu baris
  rapi per proxy tanpa wrap: status, nomor, ms (kanan, berwarna
  hijau <500 / kuning 500–1000 / oranye >1000, ⚡ tercepat),
  bendera+kode negara, DC/ISP, protokol, host:port. IP tidak
  lagi dobel; yang gagal tampil ❌ + alasan singkat. Urutan
  tetap sesuai input (menentukan pembagian), username/password
  tidak ditampilkan.
- Tombol **Batal / Cek ms / Terapkan** sekarang juga di **atas
  dialog** sebelah judul, header & footer tetap, isi dialog
  scroll sendiri — tidak perlu scroll untuk menyimpan. Dialog
  **Edit Profil** juga dapat tombol **Simpan** di header.
- Hasil cek proxy satu profil (Edit Profil) ikut dirapikan.
- SERVER_VERSION 13.


### Statistik kecil dashboard + warna negara aktif
- Bar kecil (huruf ±11,5px) di atas dashboard: `Profil aktif:
  12/91 • CPU 45% • RAM 62% (12,4/20,0 GB)` + chip hitungan
  aktif per negara (`DE 5`, `FR 3`, dst). CPU/RAM dari endpoint
  baru `/api/stats` (CPU = selisih `os.cpus()`, RAM =
  `os.totalmem/freemem`), diperbarui tiap 4 detik; angka di atas
  85% berwarna peringatan.
- Tiap negara punya warna tetap sendiri (DE oranye, FR biru,
  GB ungu, SG pink, SE cyan, ID hijau, negara lain warna
  deterministik dari kodenya). Negara tampil **berwarna bila
  minimal 1 profilnya aktif**, walau profil lain di negara itu
  mati; negara tanpa profil aktif tampil abu-abu. Berlaku di
  chip statistik, pill negara (titik warna + angka aktif/total,
  mis. `5/39`), judul grup negara (garis kiri + badge
  `● 5 aktif`), dan badge negara kecil di baris profil
  (berwarna bila profil itu aktif, abu-abu bila mati).
- SERVER_VERSION 12.

### Pengaman wajib proxy (anti bocor IP)
- Ceklis baru **🛡 Wajib proxy** (Edit Profil → Proxy & Jaringan +
  dialog Set proxy massal), **bawaan ON** untuk semua profil —
  termasuk profil lama, backup lama, dan restore cookie yang
  proxy-nya kosong (field tidak ada = ON). Profil Direct lama
  yang mau tetap Direct: matikan ceklisnya.
- Wajib proxy + proxy kosong = Start diblokir server-side di
  semua jalur: manual, massal (dilewati + nama/alasan dilaporkan),
  timer, rotasi negara, restart clean RAM, Login Manual. Baris
  profil menampilkan ⚠ proxy kosong — Start diblokir.
- Proxy terisi tapi mati/expired tidak fallback Direct: Start
  massal pre-check proxy paralel (5 sekaligus, timeout 8
  detik/profil) dan melewati yang mati; jalur lain gagal di cek
  geo lewat proxy sebelum browser dibuka, dengan pesan
  "proxy tidak bisa konek (mungkin mati/habis masa aktif)".
- Kill switch tetap menghapus timer saat menghentikan profil,
  jadi profil tidak hidup lagi lewat Direct.
- Ikut tersimpan, clone, dan Backup/Restore. SERVER_VERSION 11.

### Makro Spotify: play lebih bandel + Shuffle/Looping + daftar lagu spesifik
- Perbaikan "dibuka tapi tidak play" di sebagian profil: browser
  kini dibuka dengan `--autoplay-policy=no-user-gesture-required`
  (Start & Login Manual), deteksi playing memakai label tombol
  EN/ID + `navigator.mediaSession` + progress, dan makro mencoba
  play sampai ±80 detik (header Lagu yang Disukai → baris lagu
  pertama → tombol play bar bawah) dengan cek ulang sesudah tiap
  klik agar tidak toggle jadi pause, tutup banner cookie, dan
  reload sekali bila player tidak muncul. Belum ada lagu termuat
  saat dibuka = makro pindah ke Lagu yang Disukai dan play dari
  sana (non-pause lama diam saja di kasus ini). Belum login =
  status jelas, tidak retry abadi. Status menampilkan ▶ play
  terkonfirmasi / ⏳ mencoba play / ⚠ gagal play + alasan.
- Ceklis baru **Shuffle + Looping ON** (popup makro + Edit
  Profil, bawaan ON untuk profil makro lama): memastikan Shuffle
  aktif dan Repeat = repeat all (bukan repeat one; repeat 3-state
  dibaca dari label tombol EN/ID + aria-checked, klik hanya bila
  belum sesuai dan berhenti di repeat all), dicek ulang berkala
  oleh watcher. Tombol tidak ketemu = dicatat, play tetap jalan.
- Isian baru **Daftar lagu untuk di-like (opsional)** (popup +
  Edit Profil + massal; kosong di popup massal = daftar tiap
  profil tetap): satu lagu per baris, `Judul` atau
  `Judul - Artis`. Bila diisi, tiap lagu dicari dan di-like
  (tidak unlike) menggantikan like top-5/top-N per artis; kosong
  = perilaku lama. Log per lagu: ketemu+like / sudah like /
  tidak ketemu. Ikut tersimpan, clone, dan Backup/Restore.
- Perlu dites di RDP: Start beberapa profil makro (termasuk yang
  kemarin tidak play), pastikan Status ▶ play terkonfirmasi,
  Shuffle & Repeat menyala (repeat all, bukan angka 1), pause
  manual di-play lagi oleh non-pause, dan daftar lagu spesifik
  ter-like. Profil yang sedang jalan perlu Stop → Start agar flag
  autoplay baru terpakai.

### Timer acak buka/tutup (menit)
- Isian manual baru per profil di Edit Profil → Timer & Lainnya dan
  popup ⏱ Timer massal: **Random buka dari–sampai (menit)** dan
  **Random tutup dari–sampai (menit)**, boleh desimal, bawaan
  0–0 = mati (perilaku lama tetap).
- Jeda acak ditambahkan ke Nyala/Jeda timer, tiap profil mengundi
  sendiri, jadi buka/tutup tidak serentak. Start/Stop massal memakai
  range yang sama sebagai jeda sebelum aksi; Start/Stop manual satu
  profil tetap langsung dan membatalkan jeda pending. Status
  menampilkan jeda acak terpilih + hitung mundur. Ikut clone dan
  Backup/Restore.
- Perlu dites di RDP: isi mis. buka 0–5 / tutup 0–5 menit untuk
  beberapa profil, Start massal dan timer looping, pastikan
  buka/tutup menyebar; klik Stop manual saat jeda pending dan
  pastikan profil tidak jadi terbuka.

### run.bat: error tidak lagi menutup diam-diam + run.log
- `run.bat` ditulis ulang lebih sederhana dan tahan gagal: folder
  `data/` dibuat di awal, unduhan Node.js memakai curl.exe dengan
  fallback PowerShell TLS 1.2, dan setiap kegagalan menampilkan
  pesan error berbahasa Indonesia lalu `pause` (jendela tidak
  menutup sendiri). Semua langkah dicatat ke `run.log` di folder
  aplikasi; kirim file itu bila install gagal.
- `hidden.vbs` kini memakai `.node\node.exe` secara eksplisit bila
  ada, jadi server tidak bergantung pada PATH.
- Bila aplikasi tidak terbuka setelah `run.bat`, cek `run.log`
  dan `data\server.log`.

### run.bat sekali klik: Node.js + Chromium otomatis
- `run.bat` kini mengecek Node.js (folder portable `.node/`, Program
  Files, lalu PATH). Bila belum ada, Node.js LTS portable resmi
  diunduh otomatis dari nodejs.org ke `.node/` tanpa admin; bila
  sudah ada, unduhan dilewati.
- Paket npm hanya dipasang bila belum lengkap, dan Chromium
  Playwright dipasang dengan `npx --yes playwright install chromium`
  (prompt npx dijawab otomatis) hanya bila belum terpasang atau
  versi Playwright berubah; sesudahnya dilewati. Jadi install baru
  cukup klik dua kali `run.bat` sekali.
- Perlu dites di Windows/RDP bersih tanpa Node.js: klik `run.bat`,
  pastikan Node terunduh, aplikasi terbuka, lalu klik lagi dan
  pastikan semua langkah install dilewati.

### Makro Spotify: artis multi, follow + like, play Lagu yang Disukai
- Makro **Masukin judul & lagu** berubah jadi **Masukin artis &
  lagu**: isian artis bisa satu atau banyak, dipisah koma / baris
  baru (mis. `manda mendoan, han feng tenzu`), di popup per profil,
  popup Aksi Massal, dan Edit Profil → Timer & Lainnya. Data judul
  lama tetap terbaca sebagai teks artis.
- Ada pengaturan **jumlah lagu per artis** (1–10, bawaan **5** lagu
  teratas/Popular). Alur makro: kunjungi halaman tiap artis
  satu-satu → **Follow** bila belum follow (tidak pernah unfollow)
  → like lagu teratas sejumlah itu (yang sudah di-like tidak
  di-unlike) → buka **Lagu yang Disukai** (`/collection/tracks`) →
  tekan Play.
- Alur penuh artis jalan saat Start dan bila daftar artis / jumlah
  lagu berubah. Sesudah clean RAM (refresh tab / restart RAM
  guard), bila daftar artis tidak berubah dan alur penuh sudah
  selesai, makro langsung play dari Lagu yang Disukai tanpa
  mengulang halaman artis; keadaan "sudah selesai" disimpan runtime
  saja, jadi sesudah server restart alur penuh jalan lagi saat
  Start berikutnya (follow/like aman diulang). Non-pause dan auto
  play habis clean RAM tetap bekerja seperti sebelumnya.
- Belum login, artis tidak ditemukan, tombol Follow/like tidak
  ditemukan = dicatat di kolom Status, artis lain tetap diproses,
  tanpa loop klik.
- Perlu dites di RDP: Start profil ber-Spotify login dengan dua
  artis (keduanya ter-follow, 5 lagu teratas tiap artis masuk Lagu
  yang Disukai, lalu play dari sana), Start ulang (tidak ada
  unfollow/unlike), ganti daftar artis saat profil berjalan, clean
  RAM mode Ringan dan Penuh/Bertahap (langsung play dari Lagu yang
  Disukai), dan popup massal dengan artis bersama / kosong.

## 2026-12-18

### Makro Spotify Web — Auto ON per profil + popup Aksi Massal
- Ceklis **Auto ON Makro** di baris tiap profil: mencentang membuka
  popup pilihan makro; menghilangkan centang mematikan makro profil
  itu. Tombol 🎵 di baris profil membuka popup yang sama untuk
  mengubah pilihan/judul. Tombol **🎵 Makro** di Aksi Massal membuka
  popup yang sama untuk profil terpilih atau semua profil, dengan
  isian judul bersama (kosong = judul tiap profil tetap).
- Pilihan makro yang diceklis di popup: **Non-pause** (Spotify
  ke-pause → tombol play ditekan lagi, dicek berkala dengan jeda
  anti-klik-beruntun), **Masukin judul & lagu** (judul lagu per profil
  dimasukkan ke pencarian Spotify Web, hasil teratas dipilih &
  di-play), dan **Auto play habis clean RAM** (sesudah refresh tab
  mode Ringan/Bertahap maupun restart bersih RAM guard, makro
  menekan play lagi agar musik tidak diam di keadaan pause).
- Judul lagu tersimpan per profil, juga bisa diedit di Edit Profil →
  Timer & Lainnya bersama ceklis makronya. Bawaan semua makro OFF,
  profil lama tidak berubah sampai dinyalakan. Profil berjalan yang
  setting makronya diubah langsung menjalankan makro tanpa restart.
  Status/aksi/error makro terakhir tampil di kolom Status.
- Makro hanya bekerja di tab Spotify Web profil yang sudah login;
  belum login atau tombol play tidak ditemukan = dilewati rapi dan
  dicatat, tanpa loop klik. Login Manual tidak menjalankan makro.
- Perlu dites di RDP: Start profil ber-Spotify login dengan ketiga
  makro diceklis (judul masuk, lagu teratas play), pause manual
  (non-pause menekan play lagi), clean RAM mode Ringan (refresh tab)
  dan Penuh/Bertahap (restart) — musik harus play lagi sendiri;
  kebijakan autoplay Chrome bisa menahan suara sampai ada klik
  manual pertama di profil itu.

### Duplikat menjadi Versi 2
- Repo `profile-manager-system` diduplikat menjadi
  `profile-manager-system-v2`. Semua renovasi dikerjakan di v2 saja; repo
  asli tidak diubah.

### Renovasi keamanan, data, auto-update — commit `d4a1b2d`
- Simpan `profiles.json`/cookies atomik + backup rotasi 10 terakhir,
  pemulihan otomatis dari backup valid bila file rusak.
- Auto-update menunjuk repo v2, ada prompt konfirmasi, backup versi lama,
  rollback `node update.js --rollback`.
- Token sesi lokal otomatis (tanpa PIN harian), password proxy & cookies
  terenkripsi, kunci di luar repo (`~/.profile-manager/secret.key`).
- `.gitignore` menutup file sensitif; deteksi geo memakai HTTPS.
- Cara pakai: seperti biasa; pindah RDP lewat Backup/Restore aplikasi.

### Pilihan browser, kunci browser, auto refresh — commit `da1603d`, `80b93ec`
- 6 browser umum: Chrome, Edge, Brave, Opera, Opera GX, Vivaldi. Browser
  harus terinstall dulu di RDP; yang tidak terinstall ditandai dan tidak
  bisa dipilih. Pilihan per profil + browser default global di header.
- Kunci browser 🔒: Login Manual otomatis mengunci profil ke browser yang
  dipakai login (mis. Chrome, bukan Edge). Start selalu browser terkunci;
  bila browser terkunci tidak terinstall, muncul error jelas.
- Auto refresh dashboard ON/OFF + interval 5/10/30/60 detik, jeda otomatis
  saat dialog/edit terbuka.

### Hapus history + cache per profil — commit `451bad5`
- Tombol 🧹 History per profil dengan konfirmasi. Yang dihapus hanya
  history + cache profil itu; cookies/login, bookmark, password, ekstensi
  tetap aman. Profil yang sedang berjalan harus ditutup dulu.
- Hasil menampilkan berapa MB yang dibebaskan.

### Dashboard Profil Versi 2 — commit `ba0d214`, `0071a21`, `651470c`
- Branding Profile Manager Versi 2, header terkelompok, toolbar rapi.
- Opsi tampilan lama dipertahankan dan dikombinasikan: 8 tema warna
  (Dark, Light, Ocean, Purple, Forest, Sunset, Midnight, Rose) dan
  5 tata letak (Tabel Klasik, Ringkas, Kartu Grid, Sidebar Negara,
  Minimalis) lewat tombol 🎨 Tampilan.
- Kartu statistik (total profil/berjalan/terkunci/grup negara) dihilangkan
  atas permintaan. Header dirapatkan agar ruang kosong di bawah judul
  hilang dan daftar profil naik ke atas.

### Edit Profil 5 tab — commit `d077adf`
- Dialog Edit Profil/Profil Baru dibagi 5 tab: Umum, Browser &
  Fingerprint, Proxy & Jaringan, Ekstensi & Data, Timer & Lainnya.
- Semua field lama tetap ada; tombol Simpan/Batal selalu terlihat.

### Fingerprint — commit `b986905`, `a9cd54e`, `b81d515`
- Prinsip: tiap profil beda fingerprint (seed sendiri), stabil tiap Start,
  hanya berubah saat 🎲 Acak/profil baru.
- UA + Client Hints sesuai browser dan versi yang benar-benar jalan,
  termasuk saat fallback browser.
- `deviceMemory` maksimal 8, kombinasi core/RAM/GPU/layar realistis.
- Canvas & audio noise halus dan stabil; nama driver sound asli tidak
  bocor di daftar media devices; screen/WebGL/fonts/battery/voices
  diselaraskan; WebRTC tidak bocor juga di mode direct.
- Login Manual memakai UA/bahasa yang sama dengan Start.
- Flag otomasi tak lazim dibuang; banner "unsupported command-line flag"
  di bawah address bar dihilangkan.
- Catatan: IP proxy datacenter, latensi jauh (middleman by delay), dan
  network stack server proxy adalah faktor proxy, bukan fingerprint
  browser; saring proxy dengan cek ms dan ambil yang paling kecil.

### RAM guard — commit `c387286`, `605a4ae`, `bec66f2`, `350cdaad`, `cbf2b119`, `b81d515`
- Monitor RAM per profil berjalan, angka bergerak tiap ±2,5 detik
  (angka saja, tanpa grafik), akurat mendekati Task Manager
  (Private Working Set), plus RAM puncak sesi untuk analisa.
- Mode ON/OFF dengan pilihan: Ringan (refresh tab saja, profil tidak
  ditutup), Bertahap (refresh tab dulu, masih bengkak baru restart bersih),
  Penuh (langsung restart bersih, cache saja dibersihkan, tab/login tetap).
- Batas RAM isi angka manual dalam MB (256–16384), global atau per profil;
  bawaan 2048 MB dan guard bawaan nonaktif.
- Popup setting 🧠 RAM Guard di menu Aksi Massal: ON/OFF, mode, batas MB,
  tombol Simpan; cakupan profil terpilih/semua profil/global.
- Berkoordinasi dengan timer looping: restart hanya di periode nyala,
  sisa waktu dan hitungan looping tidak direset, fase jeda tidak
  dihidupkan di luar jadwal.
- Catatan: angka RAM sekarang lebih kecil/realistis dari cara hitung lama,
  batas lama mungkin perlu diturunkan. Amati RAM puncak saat streaming
  sebelum menentukan batas.

### Parser proxy format bebas — commit `f2d4a1f`, `9a2c9c6`
- Copas proxy urutan apa pun terbaca: `ip:port:user:pass`,
  `ip:port:pass:user`, `user:pass:ip:port`, `socks5://user:pass@host:port`.
  Username/password tertukar dicoba sebaliknya saat cek; yang berhasil
  yang disimpan. Preview hasil parse tampil sebelum simpan.
- Pilihan protokol HTTP / SOCKS5 / Otomatis di Edit Profil dan Set Proxy
  massal. Cek ms menampilkan latensi, IP keluar, negara, ISP/DC.
- Massal: tempel banyak baris, dibagi berurutan ke profil terpilih, yang
  gagal cek tidak disimpan tanpa persetujuan.
- Label contoh format panjang di dialog proxy disingkat.

### Ekstensi suntik + langsung bersamaan — commit `32f9bab`
- Ekstensi suntik dashboard dan ekstensi pasang langsung di profil kini
  jalan bersamaan saat Start dan Login Manual (sebelumnya yang langsung
  dimatikan). Bila ID sama sudah terpasang langsung, versi langsung yang
  dipakai dan suntikan duplikat dilewati.
- Update ekstensi (↻ Update dari Store, Reload lokal, upload ulang
  ZIP/folder yang sama) tidak menghapus akun/data ekstensi maupun cookies
  profil. Upload ulang ekstensi lokal bernama sama memakai ulang ID lama.
- Hapus ekstensi dari dashboard tidak menghapus data ekstensi di profil.
- Backup/Restore: centang "Sertakan data ekstensi" (bawaan aktif) membawa
  folder ekstensi + storage ekstensi per profil (wallet/2FA) untuk pindah
  RDP. File backup sangat sensitif; seed wallet tetap simpan di luar.

### Risiko & yang perlu dites di RDP
- Kode baru dicek sintaks dan dibaca ulang dari GitHub, belum dijalankan
  langsung di RDP. Tes: Start profil tiap browser, google.com di profil
  fresh berproxy, WebRTC leak test, situs cek fingerprint dua profil,
  streaming Spotify dengan RAM guard, copas proxy tiga urutan format,
  ekstensi suntik + langsung bersamaan termasuk wallet, dan
  Backup/Restore dengan data ekstensi.
