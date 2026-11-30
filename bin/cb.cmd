@setlocal
@rem Node's compile cache: converting cb's TypeScript was ~190 ms of every call (bin/cb says more)
@if not defined NODE_COMPILE_CACHE set "NODE_COMPILE_CACHE=%TEMP%\cb-node-cache"
@set "CB_NODE=node"
@pushd "%~dp0.." >nul 2>&1 && (for /f "usebackq delims=" %%N in (`volta which node 2^>nul`) do @set "CB_NODE=%%N") & popd
@"%CB_NODE%" "%~dp0..\cli\cb.ts" %*
