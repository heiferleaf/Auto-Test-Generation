@echo off
setlocal
pushd "%~dp0.." || exit /b 1
node --import tsx src\launch-target-cli.ts workbuddy
set "launchStatus=%errorlevel%"
popd
exit /b %launchStatus%
