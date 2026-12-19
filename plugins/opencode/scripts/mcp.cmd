@echo off
rem Start the MCP server on Windows, without sh: with Bun 1.4 or later when it
rem is on PATH, else Node.js 22.6 or later. The rules are those of run.sh.
rem %%~$PATH:i looks only in PATH, never in the project folder.
setlocal
set "script=%~dp0..\dist\mcp-server.mjs"
set "flags="
if "%OPENCODE_COMPANION_FROM_SOURCE%"=="1" goto source
if exist "%script%" goto runtime
:source
set "script=%~dp0..\src\mcp-server.ts"
set "flags=--experimental-strip-types --disable-warning=ExperimentalWarning"

:runtime
set "bun="
set "node="
for %%i in (bun.exe bun.cmd) do if not defined bun set "bun=%%~$PATH:i"
for %%i in (node.exe node.cmd) do if not defined node set "node=%%~$PATH:i"
if not defined bun goto node
if "%OPENCODE_COMPANION_RUNTIME%"=="node" goto node
if "%OPENCODE_COMPANION_RUNTIME%"=="bun" goto bun
call :version "%bun%"
if %major% equ 1 if %minor% geq 4 goto bun
if %major% gtr 1 goto bun

:node
set "found=not found"
if not defined node goto missing
call :version "%node%"
set "found=%major%.%minor%"
if %major% equ 22 if %minor% geq 6 goto run_node
if %major% gtr 22 goto run_node
:missing
echo opencode-companion: Node.js 22.6 or later, or Bun 1.4 or later, is required (node: %found%). 1>&2
exit /b 1

:run_node
endlocal & "%node%" %flags% "%script%" %*
exit /b %errorlevel%

:bun
endlocal & "%bun%" "%script%" %*
exit /b %errorlevel%

:version
set "major=0"
set "minor=0"
for /f "tokens=1,2 delims=v." %%a in ('""%~1" --version" ^<nul 2^>nul') do set "major=%%a" & set "minor=%%b"
exit /b
