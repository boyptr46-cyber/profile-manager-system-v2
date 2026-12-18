@echo off
REM ============================================================
REM  Profile Manager - klik dua kali run.bat
REM  Server jalan TERSEMBUNYI (tanpa jendela CMD), aplikasi terbuka
REM  otomatis sebagai jendela sendiri. Tutup aplikasi = server mati.
REM ============================================================
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [!] Node.js belum terpasang.
  echo     Unduh versi LTS di https://nodejs.org lalu jalankan file ini lagi.
  start "" https://nodejs.org
  pause
  exit /b 1
)

if not exist data mkdir data

REM Cek pembaruan dari GitHub v2; update hanya diterapkan setelah konfirmasi y (versi lama dibackup, rollback: node update.js --rollback)
if not exist update.js (
  echo Mengunduh skrip pembaruan otomatis...
  curl -fsSL https://raw.githubusercontent.com/boyptr46-cyber/profile-manager-system-v2/main/update.js -o update.js >nul 2>nul
)
if exist update.js (
  node update.js
  if errorlevel 10 (
    echo Memperbarui paket npm...
    call npm install
    if errorlevel 1 goto :err
  )
)

if not exist node_modules\playwright (
  title Profile Manager - instalasi paket
  echo Memasang paket npm...
  call npm install
  if errorlevel 1 goto :err
)

REM Dijalankan setiap kali; cepat bila Chromium sudah terpasang
call node_modules\.bin\playwright.cmd install chromium
if errorlevel 1 goto :err

REM Jalankan server tersembunyi lalu tutup jendela ini
wscript //nologo "%~dp0hidden.vbs"
exit /b 0

:err
echo.
echo [!] Terjadi error. Periksa koneksi internet lalu coba lagi.
pause
exit /b 1