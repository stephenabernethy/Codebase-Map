@echo off
rem Copyright (C) 2026 Stephen Abernethy
rem SPDX-License-Identifier: AGPL-3.0-only
rem One-click projmap install for Codex. Keep this file next to projmap-*.tgz and double-click it.
setlocal
cd /d "%~dp0"

where node >nul 2>nul || (echo Node.js is not installed. Install Node.js LTS ^(winget install OpenJS.NodeJS.LTS^), then run this again. & goto :unchanged)
node -e "process.exit(+process.versions.node.split('.')[0] < 24 ? 1 : 0)" || (echo Node.js 24 or newer is needed. Update Node.js LTS, then run this again. & goto :unchanged)

set "PKG="
for %%f in (projmap-*.tgz) do set "PKG=%%~ff"
if not defined PKG (echo No projmap-*.tgz found next to this file. & goto :unchanged)

echo Installing %PKG% ...
call npm install -g "%PKG%" || (echo npm install failed. & goto :unchanged)

set "NPMG="
for /f "delims=" %%p in ('npm prefix -g') do set "NPMG=%%p"
set "CLI=%NPMG%\node_modules\projmap\dist\cli.js"
if not exist "%CLI%" goto :nocli

node "%CLI%" setup codex
if errorlevel 1 goto :codexfail

rem Git is optional: without it maps still work, they just can't be merged between PCs.
set "GITNOTE="
node "%CLI%" setup git
if errorlevel 1 set "GITNOTE=1"

echo.
node "%CLI%" doctor
if errorlevel 1 goto :doctorfail

echo.
if defined GITNOTE echo Note: the git merge driver was not registered. To sync maps between PCs, install Git, then run: node "%CLI%" setup git
echo Done. Fully quit and restart Codex, then type /mcp to see projmap listed.
pause
exit /b 0

:codexfail
echo.
echo Codex setup failed (see above). Codex may be partly configured.
echo Fix the problem, then run: node "%CLI%" setup codex
pause
exit /b 1

:doctorfail
echo.
if defined GITNOTE echo Note: the git merge driver was not registered. To sync maps between PCs, install Git, then run: node "%CLI%" setup git
echo projmap is installed, but the check above found problems. Fix them, then run: node "%CLI%" doctor
pause
exit /b 1

:nocli
echo projmap was installed, but its CLI was not found at:
echo   %CLI%
echo Nothing in Codex was changed. Reinstall with: npm install -g "%PKG%"
pause
exit /b 1

:unchanged
echo.
echo Install failed. Nothing in Codex was changed.
pause
exit /b 1
