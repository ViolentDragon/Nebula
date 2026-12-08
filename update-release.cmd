@echo off
setlocal
pushd "%~dp0" || exit /b 1
if "%~1"=="" (
  call npm.cmd run update -- --publish --reauth-on-workflow-error
) else (
  call npm.cmd run update -- --reauth-on-workflow-error %*
)
set "release_exit=%errorlevel%"
popd
if "%~1"=="" pause
exit /b %release_exit%
