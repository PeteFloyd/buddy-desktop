@echo off
rem cli\bin -> cli -> runtime -> resources -> <app>. The installed executable is
rem named after the product, whose name is not ASCII: this .cmd is read in the
rem console's code page, so the name is never spelled here. Pick the product
rem executable (any .exe at the app root whose name does not start with
rem "Uninstall").
rem
rem Delayed expansion is never enabled: an install path or an argument may
rem legitimately contain `!`, and enabling it would consume that character
rem before the app sees it. Candidate names are compared with plain
rem percent-expansion, and the chosen path is passed to the app verbatim.
setlocal DisableDelayedExpansion
set "ELECTRON_RUN_AS_NODE=1"
set "DSH_APP=%~dp0..\..\..\.."
set "DSH_EXECUTABLE="
for %%F in ("%DSH_APP%\*.exe") do call :consider "%%~fF" "%%~nxF"
if not defined DSH_EXECUTABLE (
  echo dsh: the installed executable was not found beside "%DSH_APP%" 1>&2
  exit /b 127
)
"%DSH_EXECUTABLE%" --expose-internals "%~dp0..\..\..\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js" %*
exit /b %errorlevel%

:consider
rem %1 = full path, %2 = file name. The uninstaller lives beside the app and
rem must never be taken for it.
if /i "%~2"=="Uninstall.exe" exit /b 0
if /i "%~n2"=="Uninstall" exit /b 0
echo %~2 | findstr /b /i /c:"Uninstall " >nul && exit /b 0
set "DSH_EXECUTABLE=%~1"
exit /b 0
