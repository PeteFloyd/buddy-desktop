@echo off
setlocal DisableDelayedExpansion
set "ELECTRON_RUN_AS_NODE=1"
rem cli\bin -> cli -> runtime -> resources -> <app>; the packaged executable is
rem named after the product and sits beside that resources directory.
"%~dp0..\..\..\..\山桥AI平台.exe" --expose-internals "%~dp0..\..\..\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js" %*
exit /b %errorlevel%
