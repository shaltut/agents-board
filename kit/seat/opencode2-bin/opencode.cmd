@echo off
node "%~dp0..\..\..\cli\agents\opencode2-launch.ts" %*
exit /b %ERRORLEVEL%
