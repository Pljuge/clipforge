@echo off
title ClipForge
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   Node.js is not installed. Get the LTS version from https://nodejs.org
  echo   then run this file again.
  echo.
  pause
  exit /b 1
)

if not exist "node_modules\express" (
  echo.
  echo   First run: downloading about 500 MB. This can take a few minutes.
  echo.
  rem yt-dlp.exe is standalone on Windows, so its Python check does not apply.
  set YOUTUBE_DL_SKIP_PYTHON_CHECK=1
  call npm install
  if errorlevel 1 (
    echo.
    echo   Install failed. The error is above.
    echo.
    pause
    exit /b 1
  )
)

echo.
echo   Starting ClipForge. Leave this window open; closing it stops the app.
echo.
node server\index.js

echo.
echo   ClipForge has stopped. If there is an error above, that is the reason.
echo.
pause
