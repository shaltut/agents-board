param([string]$Scenario, [string]$RecordsBase64, [string]$ProductionScript, [string]$CommandBase64)
$ErrorActionPreference = 'Stop'
$RecordsJson = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($RecordsBase64))
$record = @($RecordsJson | ConvertFrom-Json)[0]
$born = ([datetime]'1970-01-01T00:00:00Z').AddMilliseconds([double]$record.at).AddSeconds(-5)
if ($Scenario -eq 'reused') { $born = $born.AddSeconds(10) }
$global:ReapFakeProcess = [pscustomobject]@{ Id = [int]$record.pid; ProcessName = 'node'; Handle = 42; StartTime = $born; HasExited = $false }
$global:ReapFakeProcess | Add-Member ScriptMethod Kill {
  Add-Content -LiteralPath $env:CB_TEST_REAP_KILLS -Value $this.Id
  $this.HasExited = $true
}
$global:ReapFakeProcess | Add-Member ScriptMethod Dispose {}
function Get-Process {
  [CmdletBinding()] param([int]$Id)
  if ($Id -ne $global:ReapFakeProcess.Id) { Write-Error 'fake process absent' -Category ObjectNotFound; return }
  return $global:ReapFakeProcess
}
function Get-CimInstance {
  [CmdletBinding()] param([string]$ClassName, [string]$Filter, [int]$OperationTimeoutSec)
  if ($Scenario -eq 'exited') { $global:ReapFakeProcess.HasExited = $true }
  return [pscustomobject]@{ ProcessId = [int]$record.pid; ParentProcessId = 0;
    CreationDate = $born; CommandLine = "node -- $($record.mark)" }
}
if ($CommandBase64) { Invoke-Expression ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($CommandBase64))) }
else {
  # All process lookups resolve to the fake above; its Kill method only appends a synthetic ID.
  & $ProductionScript -RecordsBase64 $RecordsBase64
}
