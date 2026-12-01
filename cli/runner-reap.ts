// Windows cleanup holds the actual process objects from validation through termination. A PID is only a lookup key.
import { processOutput, PROCESS_INSPECT_MS } from './process-output.ts';

export const TREE_STOP_MS = 30_000;
export type ReapRoot = { index: number; pid: number; at: number; mark: string };
export type ReapStatus = 'killed' | 'gone' | 'reused' | 'different' | 'unknown';

// Handle opens a retained native handle; Kill reuses it (Microsoft .NET Framework Process reference source).
// CIM supplies relationships/command lines only. None of those command lines are returned to Node or logged.
const WINDOWS_REAP = String.raw`
$ErrorActionPreference = 'Stop'
# Assign the JSON array directly: @(... | ConvertFrom-Json) nests it on Windows PowerShell 5.1.
$records = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($recordsJsonBase64)) | ConvertFrom-Json
$handles = New-Object 'System.Collections.Generic.List[object]'
$roots = New-Object 'System.Collections.Generic.List[object]'
$epoch = ([datetime]'1970-01-01T00:00:00Z').ToUniversalTime()
function Is-Missing($errorRecord) { return $errorRecord.CategoryInfo.Category -eq 'ObjectNotFound' }
function Birth-Key($date) { return ([datetime]$date).ToUniversalTime().ToString('yyyyMMddHHmmssffffff') }
try {
  foreach ($entry in $records) {
    $root = [pscustomobject]@{ index = $entry.index; pid = $entry.pid; at = $entry.at; process = $null; start = $null; mark = $entry.mark; status = 'unknown' }
    [void]$roots.Add($root)
    try {
      $processObject = Get-Process -Id ([int]$entry.pid) -ErrorAction Stop
      [void]$handles.Add($processObject)
      $null = $processObject.Handle
      $root.process = $processObject
      $root.start = $processObject.StartTime.ToUniversalTime()
      if ($processObject.HasExited) { $root.status = 'gone' }
      elseif (($root.start - $epoch).TotalMilliseconds -gt [double]$entry.at) { $root.status = 'reused' }
      else { $root.status = 'candidate' }
    } catch { if (Is-Missing $_) { $root.status = 'gone' } else { $root.status = 'unreadable' } }
  }
  $snapshot = @()
  if (@($roots | Where-Object { $_.status -in @('candidate', 'unreadable') }).Count) {
    try { $snapshot = @(Get-CimInstance Win32_Process -OperationTimeoutSec $queryTimeoutSec -ErrorAction Stop) }
    catch { foreach ($root in $roots) { if ($root.status -in @('candidate', 'unreadable')) { $root.status = 'unknown' } } }
  }
  $clock = [Diagnostics.Stopwatch]::StartNew()
  foreach ($root in $roots) {
    if ($root.status -eq 'unreadable') {
      $root.status = 'unknown'
      $row = $snapshot | Where-Object { $_.ProcessId -eq $root.pid } | Select-Object -First 1
      # Services can hide native StartTime. CIM may prove reuse, but may never authorize a kill here.
      try {
        if ($row.CreationDate -and (([datetime]$row.CreationDate).ToUniversalTime() - $epoch).TotalMilliseconds -gt [double]$root.at) {
          $root.status = 'reused'
        }
      } catch {}
      continue
    }
    if ($root.status -ne 'candidate') { continue }
    if ($root.process.HasExited) { $root.status = 'gone'; continue }
    $row = $snapshot | Where-Object { $_.ProcessId -eq $root.process.Id } | Select-Object -First 1
    if (-not $row) { $root.status = 'unknown'; continue }
    if (-not $row.CommandLine) { $root.status = 'unknown'; continue }
    if ($row.CommandLine.IndexOf($root.mark, [StringComparison]::OrdinalIgnoreCase) -lt 0) {
      $root.status = 'different'; continue
    }
    if ((Birth-Key $row.CreationDate) -ne (Birth-Key $root.start)) { $root.status = 'reused'; continue }
    $tree = New-Object 'System.Collections.Generic.List[object]'
    [void]$tree.Add([pscustomobject]@{ process = $root.process; start = $root.start })
    $seen = New-Object 'System.Collections.Generic.HashSet[int]'
    [void]$seen.Add($root.process.Id)
    $uncertain = $false
    for ($i = 0; $i -lt $tree.Count; $i++) {
      $parent = $tree[$i]
      foreach ($childRow in @($snapshot | Where-Object { $_.ParentProcessId -eq $parent.process.Id })) {
        if ($seen.Contains([int]$childRow.ProcessId)) { continue }
        [void]$seen.Add([int]$childRow.ProcessId)
        try {
          $child = Get-Process -Id ([int]$childRow.ProcessId) -ErrorAction Stop
          [void]$handles.Add($child)
          $null = $child.Handle
          $start = $child.StartTime.ToUniversalTime()
          if ($child.HasExited -or $start -le $parent.start) { continue }
          # A child PID can also change after CIM took its snapshot. Match its microsecond-precision birth time.
          if ((Birth-Key $childRow.CreationDate) -ne (Birth-Key $start)) { continue }
          [void]$tree.Add([pscustomobject]@{ process = $child; start = $start })
        } catch { if (-not (Is-Missing $_)) { $uncertain = $true } }
      }
    }
    if ($uncertain) { $root.status = 'unknown'; continue }
    $rootKilled = $false
    for ($i = $tree.Count - 1; $i -ge 0; $i--) {
      $target = $tree[$i].process
      if ($target.HasExited) { continue }
      $left = [int][Math]::Max(0, $killBudgetMs - $clock.ElapsedMilliseconds)
      if (-not $left) { $uncertain = $true; break }
      try {
        $target.Kill()
        if (-not $target.WaitForExit($left)) { $uncertain = $true }
        elseif ($i -eq 0) { $rootKilled = $true }
      } catch { if (-not $target.HasExited) { $uncertain = $true } }
    }
    if ($uncertain) { $root.status = 'unknown' }
    elseif ($rootKilled) { $root.status = 'killed' }
    else { $root.status = 'gone' }
  }
  $result = @($roots | ForEach-Object {
    if ($_.status -eq 'candidate') { $_.status = 'unknown' }
    [pscustomobject]@{ index = $_.index; status = $_.status }
  })
  ConvertTo-Json -InputObject $result -Compress
} finally { foreach ($processObject in $handles) { $processObject.Dispose() } }
`;

/** One async call for the batch. A missing/invalid reply is uncertainty, never evidence that a record can go. */
export async function reapWindows(roots: ReapRoot[]): Promise<Map<number, ReapStatus>> {
  if (!roots.length) return new Map();
  const input = Buffer.from(JSON.stringify(roots)).toString('base64');
  const command = `$recordsJsonBase64 = '${input}';\n$queryTimeoutSec = ${Math.ceil(PROCESS_INSPECT_MS / 1000)};\n$killBudgetMs = ${TREE_STOP_MS};\n` + WINDOWS_REAP;
  try {
    const text = await processOutput('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], PROCESS_INSPECT_MS + TREE_STOP_MS);
    const result = JSON.parse(text), valid = new Set(['killed', 'gone', 'reused', 'different', 'unknown']);
    if (!Array.isArray(result) || result.some((r) => !Number.isInteger(r.index) || !valid.has(r.status))) return new Map();
    const statuses = new Map<number, ReapStatus>();
    for (const r of result) {
      if (statuses.has(r.index)) return new Map();
      statuses.set(r.index, r.status);
    }
    return statuses;
  } catch { return new Map(); }
}

// Only for a still-owned ChildProcess after inspection fails. Pin the validated root handle until taskkill exits:
// Windows cannot reuse that PID while the handle is open, even if the root exits during the tree stop.
const OWNED_STOP = String.raw`
$ErrorActionPreference = 'Stop'
$owned = Get-Process -Id $rootPid -ErrorAction Stop
try {
  $null = $owned.Handle
  if ($owned.HasExited -or -not $owned.StartTime) { return }
  $epoch = ([datetime]'1970-01-01T00:00:00Z').ToUniversalTime()
  if (($owned.StartTime.ToUniversalTime() - $epoch).TotalMilliseconds -gt $recordedAt) { return }
  $killer = Start-Process -FilePath 'taskkill.exe' -ArgumentList @('/PID', [string]$rootPid, '/T', '/F') -WindowStyle Hidden -PassThru
  try {
    if (-not $killer.WaitForExit($killBudgetMs)) { $killer.Kill(); $killer.WaitForExit() }
  } finally { $killer.Dispose() }
} finally { $owned.Dispose() }
`;

export async function stopOwnedWindows(pid: number, at: number): Promise<void> {
  const command = `$rootPid = ${pid};\n$recordedAt = ${at};\n$killBudgetMs = ${TREE_STOP_MS};\n` + OWNED_STOP;
  // The outer minute leaves room for PowerShell startup and the bounded 30 s tree stop; it never queries CIM.
  try { await processOutput('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], PROCESS_INSPECT_MS); } catch {}
}
