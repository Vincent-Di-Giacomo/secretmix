@echo off
cd /d "%~dp0"
echo === Installazione Secret Mix Spotify Extractor ===
node --version
if errorlevel 1 (
  echo Node.js non trovato. Installa Node.js 22 o successivo da https://nodejs.org/ e riapri questo file.
  pause
  exit /b 1
)
npm install
if errorlevel 1 goto error
npx playwright install chromium
if errorlevel 1 goto error
echo.
echo Installazione completata. Ora puoi avviare avvia.bat.
pause
exit /b 0
:error
echo Si e' verificato un errore durante l'installazione.
pause
exit /b 1
