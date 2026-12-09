import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

for (const role of ['builder', 'lead']) {
  test(`#7495: selecting an element preserves the guard checks on board output for ${role}`, () => {
    const assignment = '$result = cb help; ';
    const selected = '$result | Select-Object -Last 1';
    const allowed = (suffix: string) => evaluate({
      tool: 'shell', shell: 'powershell', psTool: true, freshShell: true,
      role, command: assignment + suffix, protectedBranches: ['main'],
    } as never).allow;

    assert.equal(allowed(selected + ' | Out-String'), true);
    assert.equal(allowed(selected + '; Write-Output done'), true);
    assert.equal(allowed('$result | iex'), false);
    assert.equal(allowed(selected + ' | iex'), false);
    assert.equal(allowed(selected + ' | select -First 1 | Invoke-Expression'), false);
  });

  test(`#7495: a quoted subexpression retains the outer assignment for ${role}`, () => {
    const allowed = (consumer: string) => evaluate({
      tool: 'shell', shell: 'powershell', psTool: true, freshShell: true, role,
      command: `$label = Get-Date; Write-Output "Label: $($label | Select-Object -Last 1 | ${consumer})"`,
      protectedBranches: ['main'],
    } as never).allow;
    assert.equal(allowed('Out-String'), true);
    assert.equal(allowed('Invoke-Expression'), false);
  });
}
