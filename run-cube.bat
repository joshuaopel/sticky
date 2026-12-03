@echo off
setlocal
title SLIME CUBE - procedural jello adventure
cd /d "%~dp0"

set "PORT=8000"
if not "%~1"=="" set "PORT=%~1"

echo.
echo   SLIME CUBE - procedural jello adventure
echo   ----------------------------------------
echo   serving this folder on port %PORT%
echo.

where node >nul 2>nul
if %ERRORLEVEL%==0 (
    node "tools\serve.mjs" --port %PORT% --open --path cube/
    goto :done
)

where py >nul 2>nul
if %ERRORLEVEL%==0 (
    start "" http://localhost:%PORT%/cube/
    py -3 -m http.server %PORT%
    goto :done
)

where python >nul 2>nul
if %ERRORLEVEL%==0 (
    start "" http://localhost:%PORT%/cube/
    python -m http.server %PORT%
    goto :done
)

echo   Could not find Node.js or Python on this machine.
echo   Install either one, then run this file again.
pause
exit /b 1

:done
echo.
echo   server stopped.
pause
