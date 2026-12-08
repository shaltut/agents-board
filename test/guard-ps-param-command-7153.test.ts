import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { evaluate, ROLES } from '../kit/guard/core.mjs';

test('#7153: PowerShell checks an expanded program name after its call operator', () => {
  for (const role of ROLES) {
    const ask = (command: string) => evaluate({ tool: 'shell', shell: 'powershell', role, command });
    assert.equal(ask("$tail='put'; & Write-Out$tail sample").allow, false, role);
    assert.equal(ask("$tail='put'; Write-Out$tail sample").allow, true, role);
    assert.equal(ask("$tail='put'; & Write-Output prefix$tail").allow, true, role);
    assert.equal(ask("Write-Output 'Write-Out$tail'").allow, true, role);
    assert.equal(ask('"Write-Out$tail"').allow, true, role);
  }
});

test('#7153: PowerShell launchers check their program operand', () => {
  const ask = (command: string) => evaluate({ tool: 'shell', shell: 'powershell', role: 'builder', command });
  for (const command of ['Start-Process where$ext', 'saps -FilePath "where$ext"', 'start -FilePath:where$ext', 'cmd /c where$ext']) {
    assert.equal(ask(command).allow, false, command);
  }
  assert.equal(ask('Start-Process where.exe -ArgumentList prefix$ext').allow, true);
});

test('#7153: Windows PowerShell expands the call operand and looks up a bare command literally', { skip: process.platform !== 'win32' }, () => {
  const command = "$ErrorActionPreference='Stop'; $tail='put'; & Write-Out$tail first; try { Write-Out$tail second } catch [System.Management.Automation.CommandNotFoundException] { 'literal' }";
  const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8' });
  assert.deepEqual(output.trim().split(/\r?\n/), ['first', 'literal']);
});
