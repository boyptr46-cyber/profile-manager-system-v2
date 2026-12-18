# profile-manager-system-v2

Profile Manager versi 2 — duplikat `profile-manager-system` yang direnovasi.
Jalankan di Windows/RDP: klik dua kali `run.bat` (butuh Node.js LTS).
Aplikasi terbuka sebagai jendela sendiri; menutup jendela mematikan server.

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
3. **Keamanan lokal**
   - Token sesi digenerate acak setiap server start (tanpa PIN harian). Halaman UI lokal
     menerima cookie `HttpOnly; SameSite=Strict`; endpoint `/api/*` dan `/extfiles/*`
     menolak request tanpa cookie itu atau dengan Origin asing (anti-CSRF/DNS-rebinding,
     melengkapi cek Host yang sudah ada). Setelah server restart, muat ulang halaman UI.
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
