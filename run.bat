@echo off
setlocal EnableExtensions
REM ============================================================
REM  Profile Manager - klik dua kali run.bat
REM  Sekali klik: Node.js, paket npm, dan Chromium Playwright
REM  dipasang otomatis bila belum ada; yang sudah terpasang dilewati.
REM  Server jalan TERSEMBUNYI (tanpa jendela CMD), aplikasi terbuka
REM  otomatis sebagai jendela sendiri. Tutup aplikasi = server mati.
REM ============================================================
cd /d "%~dp0"
title Profile Manager

REM ------------------------------------------------------------
REM 1. Cari Node.js: portable lokal, Program Files, lalu PATH.
REM    Bila ketemu, unduhan dilewati.
REM ------------------------------------------------------------
set "NODE_DIR="
if exist "%~dp0.node\node.exe" set "NODE_DIR=%~dp0.node"
if not defined NODE_DIR if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_DIR=%ProgramFiles%\nodejs"
if not defined NODE_DIR if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE_DIR=%ProgramFiles(x86)%\nodejs"
if not defined NODE_DIR (
  for /f "delims=" %%I in ('where node 2^>nul') do if not defined NODE_DIR set "NODE_DIR=%%~dpI"
)
if defined NODE_DIR (
  REM Buang garis miring terakhir dari hasil where, bila ada
  if "%NODE_DIR:~-1%"=="\" set "NODE_DIR=%NODE_DIR:~0,-1%"
  "%NODE_DIR%\node.exe" --version >nul 2>nul
  if errorlevel 1 set "NODE_DIR="
)

if not defined NODE_DIR call :install_node
if not defined NODE_DIR goto :err_node

set "PATH=%NODE_DIR%;%PATH%"
for /f "delims=" %%V in ('"%NODE_DIR%\node.exe" --version') do set "NODE_VER_FOUND=%%V"
echo Node.js %NODE_VER_FOUND% siap.

if not exist data mkdir data

REM ------------------------------------------------------------
REM 2. Cek pembaruan dari GitHub v2; update hanya diterapkan
REM    setelah konfirmasi y (versi lama dibackup,
REM    rollback: node update.js --rollback)
REM ------------------------------------------------------------
if not exist update.js (
  echo Mengunduh skrip pembaruan otomatis...
  curl -fsSL https://raw.githubusercontent.com/boyptr46-cyber/profile-manager-system-v2/main/update.js -o update.js >nul 2>nul
)
if exist update.js (
  node update.js
  if errorlevel 10 (
    echo Memperbarui paket npm...
    call npm install --no-audit --no-fund
    if errorlevel 1 goto :err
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
if not defined NPM_OK (
  title Profile Manager - instalasi paket
  echo Memasang paket npm, mohon tunggu...
  call npm install --no-audit --no-fund
  if errorlevel 1 goto :err
) else (
  echo Paket npm sudah terpasang, dilewati.
)

REM ------------------------------------------------------------
REM 4. Chromium Playwright: pasang hanya bila belum ada atau
REM    versi Playwright berubah. npx --yes = prompt dijawab
REM    otomatis, jadi cukup sekali klik.
REM ------------------------------------------------------------
set "PW_VER="
for /f "delims=" %%V in ('node -e "try{console.log(require('./node_modules/playwright/package.json').version)}catch(e){}"') do set "PW_VER=%%V"
set "PW_MARKER=data\.playwright-chromium-version"
set "PW_INSTALLED_VER="
if exist "%PW_MARKER%" set /p PW_INSTALLED_VER=<"%PW_MARKER%"

set "BROWSERS_DIR=%LOCALAPPDATA%\ms-playwright"
if defined PLAYWRIGHT_BROWSERS_PATH set "BROWSERS_DIR=%PLAYWRIGHT_BROWSERS_PATH%"
set "CHROME_OK="
for /d %%D in ("%BROWSERS_DIR%\chromium-*") do if exist "%%D\chrome-win\chrome.exe" set "CHROME_OK=1"
for /d %%D in ("%BROWSERS_DIR%\chromium_headless_shell-*") do if exist "%%D\chrome-win\headless_shell.exe" set "CHROME_OK=1"

if defined CHROME_OK if defined PW_VER if "%PW_INSTALLED_VER%"=="%PW_VER%" goto :chrome_ready

title Profile Manager - instalasi Chromium
echo Memasang Chromium untuk Playwright, mohon tunggu...
call npx --yes playwright install chromium
if errorlevel 1 goto :err
if defined PW_VER >"%PW_MARKER%" echo %PW_VER%
goto :launch

:chrome_ready
echo Chromium Playwright sudah terpasang, dilewati.

:launch
REM Jalankan server tersembunyi lalu tutup jendela ini.
REM PATH sesi ini diteruskan ke hidden.vbs, jadi node portable
REM di folder .node tetap ketemu oleh server.
wscript //nologo "%~dp0hidden.vbs"
exit /b 0

REM ------------------------------------------------------------
REM Unduh Node.js LTS portable resmi dari nodejs.org ke folder
REM .node di folder aplikasi. Tanpa admin, tanpa installer.
REM ------------------------------------------------------------
:install_node
title Profile Manager - instalasi Node.js
echo Node.js belum terpasang. Mengunduh Node.js LTS otomatis...

set "NODE_ARCH=x64"
if /i "%PROCESSOR_ARCHITECTURE%"=="ARM64" set "NODE_ARCH=arm64"

REM Cari versi LTS terbaru dari indeks resmi nodejs.org
set "NODE_DL_VER="
for /f "delims=" %%V in ('powershell -NoProfile -ExecutionPolicy Bypass -Command "try { (Invoke-RestMethod -Uri 'https://nodejs.org/dist/index.json' -TimeoutSec 20 ^| Where-Object { $_.lts } ^| Select-Object -First 1).version } catch { }" 2^>nul') do set "NODE_DL_VER=%%V"
if not defined NODE_DL_VER set "NODE_DL_VER=v22.14.0"
echo Versi Node.js yang diunduh: %NODE_DL_VER% ^(Windows %NODE_ARCH%^)

set "NODE_ZIP=%TEMP%\pm-node-%NODE_DL_VER%-win-%NODE_ARCH%.zip"
set "NODE_URL=https://nodejs.org/dist/%NODE_DL_VER%/node-%NODE_DL_VER%-win-%NODE_ARCH%.zip"
if exist "%NODE_ZIP%" del /q "%NODE_ZIP%" >nul 2>nul

echo Mengunduh dari %NODE_URL% ...
curl -fL --progress-bar "%NODE_URL%" -o "%NODE_ZIP%"
if errorlevel 1 (
  echo curl gagal, mencoba PowerShell...
  powershell -NoProfile -ExecutionPolicy Bypass -Command "try { Invoke-WebRequest -Uri '%NODE_URL%' -OutFile '%NODE_ZIP%' -UseBasicParsing } catch { exit 1 }"
  if errorlevel 1 exit /b 1
)
if not exist "%NODE_ZIP%" exit /b 1

echo Mengekstrak Node.js ke folder .node ...
set "NODE_TMP=%TEMP%\pm-node-extract"
if exist "%NODE_TMP%" rmdir /s /q "%NODE_TMP%" >nul 2>nul
mkdir "%NODE_TMP%" >nul 2>nul
tar -xf "%NODE_ZIP%" -C "%NODE_TMP%" >nul 2>nul
if errorlevel 1 (
  powershell -NoProfile -ExecutionPolicy Bypass -Command "try { Expand-Archive -LiteralPath '%NODE_ZIP%' -DestinationPath '%NODE_TMP%' -Force } catch { exit 1 }"
  if errorlevel 1 exit /b 1
)

set "NODE_SRC="
for /d %%D in ("%NODE_TMP%\node-%NODE_DL_VER%-win-%NODE_ARCH%") do set "NODE_SRC=%%D"
if not defined NODE_SRC exit /b 1
if not exist "%NODE_SRC%\node.exe" exit /b 1

if exist "%~dp0.node" rmdir /s /q "%~dp0.node" >nul 2>nul
move "%NODE_SRC%" "%~dp0.node" >nul
if errorlevel 1 (
  xcopy "%NODE_SRC%" "%~dp0.node\" /e /i /q /y >nul
  if errorlevel 1 exit /b 1
)
rmdir /s /q "%NODE_TMP%" >nul 2>nul
del /q "%NODE_ZIP%" >nul 2>nul

"%~dp0.node\node.exe" --version >nul 2>nul
if errorlevel 1 exit /b 1
set "NODE_DIR=%~dp0.node"
echo Node.js berhasil dipasang di folder .node.
exit /b 0

:err_node
echo.
echo [!] Node.js gagal diunduh/dipasang otomatis.
echo     Periksa koneksi internet, lalu jalankan run.bat lagi.
echo     Cara manual: unduh Node.js LTS di https://nodejs.org
pause
exit /b 1

:err
echo.
echo [!] Terjadi error. Periksa koneksi internet lalu coba lagi.
pause
exit /b 1
