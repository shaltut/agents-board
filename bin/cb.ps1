# PowerShell launcher beside bin/cb.cmd (#5026): cmd.exe cuts arguments at newlines and re-parses
# < > | and quotes; PowerShell prefers .ps1 over .cmd and passes arguments directly to node.
$root = Split-Path -Parent $PSScriptRoot
$script = Join-Path $root 'cli\cb.ts'

# Volta's node shim mangles arguments with quotes, < > | or newlines (#660), so run Volta's real node when present.
$node = $null
if (Get-Command volta -ErrorAction SilentlyContinue) {
  Push-Location $root
  try {
    $found = & volta which node 2>$null
    if ($LASTEXITCODE -eq 0 -and $found) {
      $node = ([string]($found | Select-Object -First 1)).Trim()
    }
  } finally {
    Pop-Location
  }
}
if (-not $node) { $node = 'node' }

# Re-join unquoted comma-separated values (e.g. -l a,b) that PowerShell passes as an array to .ps1 scripts,
# and escape inner double quotes on Windows PowerShell 5.1 (PS 7+ uses Standard native argument passing).
$legacyPs = $PSVersionTable.PSVersion.Major -lt 7
$argv = @(foreach ($a in $args) {
  $s = if ($a -is [System.Array]) { ($a | ForEach-Object { [string]$_ }) -join ',' } else { [string]$a }
  if ($legacyPs) { $s = $s -replace '(\\*)"', '$1$1\"' }
  $s
})

# Node's compile cache: converting cb's TypeScript was ~190 ms of every call (bin/cb says more).
$prevCache = $env:NODE_COMPILE_CACHE
if (-not $prevCache) {
  $tmpDir = if ($env:TEMP) { $env:TEMP } elseif ($env:TMP) { $env:TMP } else { [System.IO.Path]::GetTempPath() }
  $env:NODE_COMPILE_CACHE = Join-Path $tmpDir 'cb-node-cache'
}
try {
  if ($MyInvocation.ExpectingInput) {
    $input | & $node $script @argv
  } else {
    & $node $script @argv
  }
  $code = $LASTEXITCODE
} finally {
  if (-not $prevCache) { Remove-Item Env:NODE_COMPILE_CACHE -ErrorAction SilentlyContinue }
}
exit $code
