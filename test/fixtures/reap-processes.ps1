param([string]$Scenario, [string]$RecordsBase64, [string]$CommandBase64)
$ErrorActionPreference = 'Stop'
$RecordsJson = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($RecordsBase64))
$inputRecords = $RecordsJson | ConvertFrom-Json
$record = $inputRecords[0]
$born = ([datetime]'1970-01-01T00:00:00Z').AddMilliseconds([double]$record.at).AddSeconds(-5)
if ($Scenario -in @('reused', 'service-later')) { $born = $born.AddSeconds(10) }
$global:ReapFakeProcess = [pscustomobject]@{ Id = [int]$record.pid; ProcessName = 'node'; Handle = 42; StartTime = $born; HasExited = $false }
if ($Scenario -like 'service-*') { $global:ReapFakeProcess.StartTime = $null }
$global:ReapFakeProcess | Add-Member ScriptMethod Kill {
  Add-Content -LiteralPath $env:CB_TEST_REAP_KILLS -Value $this.Id
  $this.HasExited = $true
}
$global:ReapFakeProcess | Add-Member ScriptMethod WaitForExit { param([int]$Milliseconds) return $this.HasExited }
$global:ReapFakeProcess | Add-Member ScriptMethod Dispose {}
$global:ReapFakeProcesses = @{}
$global:ReapFakeProcesses[$global:ReapFakeProcess.Id] = $global:ReapFakeProcess
$global:ReapFakeRows = @([pscustomobject]@{ ProcessId = [int]$record.pid; ParentProcessId = 0;
  CreationDate = $born; CommandLine = "node -- $($record.mark)" })
if ($Scenario -eq 'unreadable') { $global:ReapFakeRows[0].CommandLine = $null }
if ($Scenario -eq 'service-missing') { $global:ReapFakeRows[0].CreationDate = $null }
if ($Scenario -eq 'multiple') {
  $other = [pscustomobject]@{ Id = [int]$inputRecords[1].pid; Handle = 42; StartTime = $born; HasExited = $true }
  $other | Add-Member ScriptMethod Dispose {}
  $global:ReapFakeProcesses[$other.Id] = $other
}
if ($Scenario -eq 'children') {
  # Only offset 1 is a child born after this parent and still the process CIM saw.
  foreach ($offset in 1..4) {
    $start = $born.AddSeconds(1)
    if ($offset -eq 2) { $start = $born.AddSeconds(-1) }
    $snapshotStart = $start
    if ($offset -eq 3) { $snapshotStart = $start.AddSeconds(-1) }
    $parent = [int]$record.pid
    if ($offset -eq 4) { $parent = 1 }
    $child = [pscustomobject]@{ Id = [int]$record.pid + $offset; Handle = 42; StartTime = $start; HasExited = $false }
    $child | Add-Member ScriptMethod Kill {
      Add-Content -LiteralPath $env:CB_TEST_REAP_KILLS -Value $this.Id
      $this.HasExited = $true
    }
    $child | Add-Member ScriptMethod WaitForExit { param([int]$Milliseconds) return $this.HasExited }
    $child | Add-Member ScriptMethod Dispose {}
    $global:ReapFakeProcesses[$child.Id] = $child
    $global:ReapFakeRows += [pscustomobject]@{ ProcessId = $child.Id; ParentProcessId = $parent;
      CreationDate = $snapshotStart; CommandLine = 'fake descendant' }
  }
}
function Get-Process {
  [CmdletBinding()] param([int]$Id)
  if (-not $global:ReapFakeProcesses.ContainsKey($Id)) { Write-Error 'fake process absent' -Category ObjectNotFound; return }
  return $global:ReapFakeProcesses[$Id]
}
function Get-CimInstance {
  [CmdletBinding()] param([string]$ClassName, [string]$Filter, [int]$OperationTimeoutSec)
  if ($Scenario -eq 'service-cim') { throw 'synthetic CIM failure' }
  if ($Scenario -eq 'exited') { $global:ReapFakeProcess.HasExited = $true }
  return $global:ReapFakeRows
}
function Start-Process {
  [CmdletBinding()] param([string]$FilePath, [string[]]$ArgumentList, [string]$WindowStyle, [switch]$PassThru)
  if ($FilePath -ne 'taskkill.exe' -or $WindowStyle -ne 'Hidden' -or
      ($ArgumentList -join ' ') -ne "/PID $($record.pid) /T /F") { throw 'unexpected tree-stop request' }
  # No native process is started. Record termination of the fake descendant, then its fake root.
  Add-Content -LiteralPath $env:CB_TEST_REAP_KILLS -Value ([int]$record.pid + 1)
  Add-Content -LiteralPath $env:CB_TEST_REAP_KILLS -Value ([int]$record.pid)
  $killer = [pscustomobject]@{}
  $killer | Add-Member ScriptMethod WaitForExit { param([int]$Milliseconds) return $true }
  $killer | Add-Member ScriptMethod Kill {}
  $killer | Add-Member ScriptMethod Dispose {}
  return $killer
}
# All process lookups resolve to the fake above; its Kill method only appends a synthetic ID.
Invoke-Expression ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($CommandBase64)))
