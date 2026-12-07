@setlocal EnableDelayedExpansion
@rem #5466: cmd.exe keeps only the first line of an argument. Its whole command line goes to cb.ts, which refuses a cut one
@set "CB_CMDLINE=!CMDCMDLINE!"
@setlocal DisableDelayedExpansion
@rem Node's compile cache: converting cb's TypeScript was ~190 ms of every call (bin/cb says more)
@if not defined NODE_COMPILE_CACHE set "NODE_COMPILE_CACHE=%TEMP%\cb-node-cache"
@node "%~dp0..\cli\cb.ts" %*
