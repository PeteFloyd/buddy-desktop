@echo off
rem cli\bin -> cli -> runtime -> resources -> <app>. The installed executable is
rem named after the product, whose name is not ASCII: this .cmd is read in the
rem console's code page, so the name is never spelled here.
rem Delayed expansion is used only to inspect each candidate's name inside the
rem loop, then switched back off, so `!` in arguments or install paths reaches
rem the app unchanged.
setlocal EnableDelayedExpansion
set "ELECTRON_RUN_AS_NODE=1"
set "DSH_APP=%~dp0..\..\..\.."
set "DSH_EXECUTABLE="
for %%F in ("!DSH_APP!\*.exe") do (
  set "DSH_NAME=%%~nxF"
  if /i not "!DSH_NAME:~0,9!"=="Uninstall" set "DSH_EXECUTABLE=%%~fF"
)
setlocal DisableDelayedExpansion
if not defined DSH_EXECUTABLE (
  echo dsh: the installed executable was not found beside "%DSH_APP%" 1>&2
  exit /b 127
)
rem `%*` and `%DSH_EXECUTABLE%` are now expanded literally, with no `!` handling.
"%DSH_EXECUTABLE%" --expose-internals "%~dp0..\..\..\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js" %*
exit /b %errorlevel%
