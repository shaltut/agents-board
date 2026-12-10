import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

function allowed(command: string, role: string) {
  return evaluate({
    tool: 'shell', shell: 'powershell', psTool: true, freshShell: true,
    role, command, protectedBranches: ['main'],
  } as never).allow;
}

for (const role of ['builder', 'reviewer']) {
  test(`#7486: ${role} distinguishes returned strings from displayed output`, () => {
    const value = '"$(Get-Date) $(Get-Date)"';
    const pipeline = `$label = Get-Date | % { ${value} }; `;
    const commands = [
      `$block = {\n${value}\n}; iex (& $block)`,
      `function Get-Label {\n${value}\n}; Get-Label | iex`,
      ...['iex $label', '& $label', 'powershell -c $label', 'Invoke-Expression $label']
        .map(consumer => pipeline + consumer),
    ];
    for (const command of commands) assert.equal(allowed(command, role), false, command);
  });

  test(`#7486: ${role} can display function output but cannot evaluate it as code`, () => {
    const producer = 'function Get-Label { Get-Date }; Get-Label';
    assert.equal(allowed(producer + ' | Out-String', role), true);
    assert.equal(allowed(producer + ' | iex', role), false);
  });

  test(`#7486: ${role} can display an assigned pipeline value but cannot use it as a PowerShell program`, () => {
    const assignment = "$label = Get-Date | ForEach-Object { 'sample' }; ";
    assert.equal(allowed(assignment + 'Write-Output $label', role), true);
    assert.equal(allowed(assignment + "powershell -c 'Write-Output' $label", role), true);
    assert.equal(allowed(assignment + 'powershell -c $label', role), false);
  });
}
