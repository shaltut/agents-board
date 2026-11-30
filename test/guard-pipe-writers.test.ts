import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #5124: a PowerShell writing cmdlet that takes its path from the pipe, fed a fenced path. Only judged, never run.
const ask = (command: string, role = 'builder') => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] });

test('#5124: a writing cmdlet fed a fenced path through the pipe is refused; reads stay free', () => {
  const F = '.claude/settings.json';
  const refused = [
    `gi ${F} | Remove-Item`, `Get-Item ${F} | Remove-Item -Force`, `'${F}' | Set-Content -Value x`, `ls ${F} | rm`,
    `gi ${F} | Move-Item -Destination x`, `gi ${F} | Clear-Content`, `gi ${F} | Out-File x`, `gi ${F} | Copy-Item -Destination x`,
    `gi ${F} | Select-Object | Remove-Item`, `gi ${F} | % { rm $_ }`, `gi ${F} | ForEach-Object { Remove-Item $_.FullName }`,
    `gci .claude | Rename-Item -NewName x`, `gi ${F} | & Remove-Item`, `dir ${F} | Add-Content -Value x`, `gi ${F} | Remove-Item.exe`,
  ];
  const allowed = [
    `gi ${F} | Get-Content`, `ls ${F} | Select Name`, `ls .claude | Select-String rm`, `ls .claude | grep rm`, `gi ${F} | Format-List`,
    'gi README.md | Remove-Item', "'a' | Set-Content x.txt", 'ls dist | rm', 'gi src/x.ts | Move-Item -Destination y',
  ];
  for (const role of ['builder', 'lead']) {
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`),
      ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
  }
});

test('#5124: a long pipeline is judged in linear time', () => {
  const started = Date.now();
  ask('gi .claude/settings.json' + ' | Select-Object'.repeat(20000));
  ask('gi README.md' + ' | rm'.repeat(20000));
  ask('ls ' + 'a|'.repeat(50000) + 'rm');
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
});
