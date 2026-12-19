@echo off
setlocal EnableExtensions EnableDelayedExpansion
REM ============================================================
REM  Profile Manager - klik dua kali run.bat
REM  Sekali klik: Node.js, paket npm, dan Chromium Playwright
REM  dipasang otomatis bila belum ada; yang sudah terpasang
REM  dilewati. Bila ada error, jendela TIDAK menutup sendiri:
REM  pesan error ditampilkan dan detailnya dicatat di run.log
REM  di folder aplikasi ini.
REM ============================================================
cd /d "%~dp0"
title Profile Manager
set "LOG=%~dp0run.log"
set "FAIL_MSG=Terjadi error yang tidak diketahui."

if not exist data mkdir data
call :log "=== run.bat mulai ==="
call :log "Folder aplikasi: %~dp0"

REM ------------------------------------------------------------
REM 1. Cari Node.js: portable lokal, Program Files, lalu PATH.
REM ------------------------------------------------------------
set "NODE_DIR="
if exist "%~dp0.node\node.exe" set "NODE_DIR=%~dp0.node"
if not defined NODE_DIR if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_DIR=%ProgramFiles%\nodejs"
if not defined NODE_DIR if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE_DIR=%ProgramFiles(x86)%\nodejs"
if not defined NODE_DIR (
  for /f "delims=" %%I in ('where node 2^>nul') do if not defined NODE_DIR set "NODE_DIR=%%~dpI"
)
if defined NODE_DIR call :check_node
if not defined NODE_DIR call :install_node
if not defined NODE_DIR (
  set "FAIL_MSG=Node.js gagal diunduh/dipasang otomatis. Periksa koneksi internet lalu jalankan run.bat lagi. Cara manual: unduh Node.js LTS di https://nodejs.org lalu jalankan run.bat lagi."
  goto :fail
)

set "PATH=%NODE_DIR%;%PATH%"
for /f "delims=" %%V in ('"%NODE_DIR%\node.exe" --version 2^>nul') do set "NODE_VER_FOUND=%%V"
call :log "Node.js !NODE_VER_FOUND! siap di !NODE_DIR!"

REM ------------------------------------------------------------
REM 2. Cek pembaruan dari GitHub v2; update hanya diterapkan
REM    setelah konfirmasi y di update.js.
REM ------------------------------------------------------------
if not exist update.js (
  call :log "Mengunduh skrip pembaruan otomatis..."
  curl.exe -fsSL https://raw.githubusercontent.com/boyptr46-cyber/profile-manager-system-v2/main/update.js -o update.js >>"%LOG%" 2>&1
)
if exist update.js (
  "%NODE_DIR%\node.exe" update.js
  set "UPDATE_RC=!errorlevel!"
  call :log "update.js selesai, kode !UPDATE_RC!"
  if "!UPDATE_RC!"=="10" (
    call :log "Memperbarui paket npm setelah update..."
    call "%NODE_DIR%\npm.cmd" install --no-audit --no-fund
    if errorlevel 1 (
      set "FAIL_MSG=npm install setelah update gagal. Periksa koneksi internet lalu coba lagi."
      goto :fail
    )
  )
)

REM ------------------------------------------------------------
REM 3. Paket npm: pasang hanya bila belum lengkap.
REM ------------------------------------------------------------
set "NPM_OK=1"
if not exist node_modules\playwright\package.json set "NPM_OK="
if not exist node_modules\express\package.json set "NPM_OK="
if not exist node_modules\adm-zip\package.json set "NPM_OK="
if not exist node_modules\proxy-chain\package.json set "NPM_OK="
if defined NPM_OK goto :npm_ready
title Profile Manager - instalasi paket
call :log "Memasang paket npm, mohon tunggu..."
call "%NODE_DIR%\npm.cmd" install --no-audit --no-fund
if errorlevel 1 (
  set "FAIL_MSG=Paket npm gagal dipasang. Periksa koneksi internet lalu jalankan run.bat lagi."
  goto :fail
)
call :log "Paket npm selesai dipasang."
goto :chrome_step
:npm_ready
call :log "Paket npm sudah terpasang, dilewati."

:chrome_step
REM ------------------------------------------------------------
REM 4. Chromium Playwright: pasang hanya bila penanda versi
REM    belum cocok. npx --yes = prompt dijawab otomatis.
REM ------------------------------------------------------------
set "PW_VER="
for /f "delims=" %%V in ('"%NODE_DIR%\node.exe" -e "try{console.log(require('./node_modules/playwright/package.json').version)}catch(e){}" 2^>nul') do set "PW_VER=%%V"
set "PW_MARKER=data\.playwright-chromium-version"
set "PW_INSTALLED_VER="
if exist "%PW_MARKER%" set /p PW_INSTALLED_VER=<"%PW_MARKER%"
if defined PW_VER if "!PW_INSTALLED_VER!"=="!PW_VER!" goto :chrome_ready

title Profile Manager - instalasi Chromium
call :log "Memasang Chromium untuk Playwright, mohon tunggu..."
call "%NODE_DIR%\npx.cmd" --yes playwright install chromium
if errorlevel 1 (
  set "FAIL_MSG=Chromium Playwright gagal dipasang. Periksa koneksi internet lalu jalankan run.bat lagi."
  goto :fail
)
if defined PW_VER >"%PW_MARKER%" echo !PW_VER!
call :log "Chromium Playwright selesai dipasang."
goto :launch
:chrome_ready
call :log "Chromium Playwright sudah terpasang, dilewati."

:launch
REM ------------------------------------------------------------
REM 5. Jalankan server tersembunyi. hidden.vbs memakai
REM    .node\node.exe bila ada, selain itu node dari PATH.
REM ------------------------------------------------------------
if not exist hidden.vbs (
  set "FAIL_MSG=File hidden.vbs tidak ditemukan. Ekstrak ulang ZIP aplikasi secara lengkap lalu coba lagi."
  goto :fail
)
call :log "Menjalankan server tersembunyi..."
wscript //nologo "%~dp0hidden.vbs"
if errorlevel 1 (
  set "FAIL_MSG=Server gagal dijalankan lewat hidden.vbs. Lihat run.log dan data\server.log."
  goto :fail
)
call :log "Server dijalankan. Aplikasi seharusnya terbuka sebagai jendela sendiri."
echo.
echo Aplikasi dibuka. Jendela ini menutup sendiri dalam 3 detik.
echo Bila aplikasi tidak terbuka, buka file run.log dan data\server.log
echo di folder aplikasi ini lalu kirim isinya untuk dibantu cek.
timeout /t 3 /nobreak >nul
exit /b 0

REM ============================================================
REM Subrutin: pastikan node.exe di NODE_DIR benar-benar jalan.
REM ============================================================
:check_node
if "!NODE_DIR:~-1!"=="\" set "NODE_DIR=!NODE_DIR:~0,-1!"
"!NODE_DIR!\node.exe" --version >nul 2>nul
if errorlevel 1 (
  call :log "Node.js di !NODE_DIR! tidak bisa jalan, akan diunduh portable."
  set "NODE_DIR="
)
exit /b 0

REM ============================================================
REM Subrutin: unduh Node.js LTS portable resmi dari nodejs.org
REM ke folder .node di folder aplikasi. Tanpa admin/installer.
REM Semua kegagalan dicatat ke run.log; NODE_DIR tetap kosong
REM bila gagal, pemanggil yang menampilkan error + pause.
REM ============================================================
:install_node
title Profile Manager - instalasi Node.js
call :log "Node.js belum terpasang. Mengunduh Node.js LTS otomatis..."
set "NODE_ARCH=x64"
if /i "%PROCESSOR_ARCHITECTURE%"=="ARM64" set "NODE_ARCH=arm64"

set "NODE_DL_VER="
for /f "delims=" %%V in ('powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; try { (Invoke-RestMethod -Uri 'https://nodejs.org/dist/index.json' -TimeoutSec 30 ^| Where-Object { $_.lts } ^| Select-Object -First 1).version } catch { }" 2^>nul') do set "NODE_DL_VER=%%V"
if not defined NODE_DL_VER set "NODE_DL_VER=v22.14.0"
call :log "Versi Node.js yang diunduh: !NODE_DL_VER! Windows !NODE_ARCH!"

set "NODE_ZIP=%TEMP%\pm-node-!NODE_DL_VER!-win-!NODE_ARCH!.zip"
set "NODE_URL=https://nodejs.org/dist/!NODE_DL_VER!/node-!NODE_DL_VER!-win-!NODE_ARCH!.zip"
if exist "!NODE_ZIP!" del /q "!NODE_ZIP!" >nul 2>nul

call :log "Mengunduh !NODE_URL! ..."
set "DL_OK="
where curl.exe >nul 2>nul
if not errorlevel 1 (
  curl.exe -fL --retry 3 --progress-bar "!NODE_URL!" -o "!NODE_ZIP!"
  if not errorlevel 1 set "DL_OK=1"
)
if not defined DL_OK (
  call :log "curl tidak tersedia/gagal, mencoba PowerShell..."
  powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; try { Invoke-WebRequest -Uri $env:NODE_URL -OutFile $env:NODE_ZIP -UseBasicParsing -TimeoutSec 600 } catch { Write-Host $_.Exception.Message; exit 1 }"
  if not errorlevel 1 set "DL_OK=1"
)
if not defined DL_OK (
  call :log "ERROR: unduhan Node.js gagal."
  exit /b 1
)
if not exist "!NODE_ZIP!" (
  call :log "ERROR: file ZIP Node.js tidak ada setelah unduhan."
  exit /b 1
)
set "ZIP_SIZE=0"
for %%F in ("!NODE_ZIP!") do set "ZIP_SIZE=%%~zF"
call :log "ZIP Node.js terunduh, ukuran !ZIP_SIZE! byte."
if !ZIP_SIZE! LSS 1000000 (
  call :log "ERROR: ZIP Node.js terlalu kecil, unduhan tidak lengkap."
  exit /b 1
)

call :log "Mengekstrak Node.js ke folder .node ..."
set "NODE_TMP=%TEMP%\pm-node-extract"
if exist "!NODE_TMP!" rmdir /s /q "!NODE_TMP!" >nul 2>nul
mkdir "!NODE_TMP!" >nul 2>nul
set "EXTRACT_OK="
where tar.exe >nul 2>nul
if not errorlevel 1 (
  tar.exe -xf "!NODE_ZIP!" -C "!NODE_TMP!" >>"%LOG%" 2>&1
  if not errorlevel 1 set "EXTRACT_OK=1"
)
if not defined EXTRACT_OK (
  call :log "tar tidak tersedia/gagal, mencoba Expand-Archive..."
  powershell -NoProfile -ExecutionPolicy Bypass -Command "try { Expand-Archive -LiteralPath $env:NODE_ZIP -DestinationPath $env:NODE_TMP -Force } catch { Write-Host $_.Exception.Message; exit 1 }"
  if not errorlevel 1 set "EXTRACT_OK=1"
)
if not defined EXTRACT_OK (
  call :log "ERROR: ekstrak ZIP Node.js gagal."
  exit /b 1
)

set "NODE_SRC=!NODE_TMP!\node-!NODE_DL_VER!-win-!NODE_ARCH!"
if not exist "!NODE_SRC!\node.exe" (
  call :log "ERROR: node.exe tidak ditemukan di hasil ekstrak !NODE_SRC!"
  exit /b 1
)
if exist "%~dp0.node" rmdir /s /q "%~dp0.node" >nul 2>nul
mkdir "%~dp0.node" >nul 2>nul
xcopy "!NODE_SRC!\*" "%~dp0.node\" /e /i /q /y >>"%LOG%" 2>&1
if errorlevel 1 (
  call :log "ERROR: menyalin Node.js ke folder .node gagal."
  exit /b 1
)
rmdir /s /q "!NODE_TMP!" >nul 2>nul
del /q "!NODE_ZIP!" >nul 2>nul
"%~dp0.node\node.exe" --version >nul 2>nul
if errorlevel 1 (
  call :log "ERROR: .node\node.exe tidak bisa jalan setelah dipasang."
  exit /b 1
)
set "NODE_DIR=%~dp0.node"
call :log "Node.js berhasil dipasang di folder .node."
exit /b 0

REM ============================================================
REM Subrutin log: tampilkan di layar + catat ke run.log.
REM ============================================================
:log
echo %~1
>>"%LOG%" echo [%DATE% %TIME%] %~1
exit /b 0

REM ============================================================
REM Error: selalu tampilkan pesan, catat, dan pause.
REM Jendela tidak pernah menutup sendiri saat error.
REM ============================================================
:fail
echo.
echo [!] !FAIL_MSG!
echo.
echo Detail error dicatat di file run.log di folder aplikasi ini.
echo Kirim isi run.log atau screenshot jendela ini untuk dibantu cek.
>>"%LOG%" echo [%DATE% %TIME%] ERROR: !FAIL_MSG!
pause
exit /b 1
