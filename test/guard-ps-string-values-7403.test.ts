import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

const roles = ['builder', 'reviewer', 'architect', 'qa', 'lead'];
const ask = (command: string, role: string) => evaluate({
  tool: 'shell', shell: 'powershell', psTool: true, freshShell: true, role, command,
});

const values = [
  '"a $($x.Length)"',
  `Get-Item a.log | ForEach-Object { "a.log $($_.LastWriteTime.ToUniversalTime().ToString('HH:mm:ss'))Z $($_.Length)" }`,
  `foreach ($k in $map.Keys) { cb done $k "duplicate of #$($map[$k]) (the lead's card); cut at the same minute" }`,
  `"#$c names Q1: $($x -match 'Q1')"`,
  "ssh h \"du -sh /tmp 2>/dev/null | awk '{print `$1, `$2}' | sed 's#/tmp/##'\" 2>&1",
];

test('#7403: PowerShell string values retain their role checks', () => {
  const refusals = roles.flatMap(role => values.flatMap((command, i) => {
    const result = ask(command, role);
    return result.allow ? [] : [role + ' row ' + (i + 1) + ': ' + result.reason];
  }));
  assert.deepEqual(refusals, []);
  const prompt = "herdr agent prompt qa \"Run: `$env:X='a'; cb relay --restart\"";
  for (const role of roles) assert.equal(ask(prompt, role).allow, role === 'lead', role);
});

test('#7403: PowerShell command invocations still receive role checks', () => {
  for (const role of roles.filter(role => role !== 'lead')) {
    for (const command of ['& $a $b', '"value $(& $a $b)"', "iex '& $a $b'", "pwsh -Command '& $a $b'"])
      assert.equal(ask(command, role).allow, false, role + ' ' + command);
  }
});

test('#7403: a separate PowerShell script statement receives no pipeline input', () => {
  const first = 'Get-Item a.log | ForEach-Object { "a $($_.Length)" }';
  const withStderr = first + '\npowershell.exe -NoProfile -File x.ps1 2>&1';
  const quotedFile = String.raw`powershell.exe -NoProfile -File "C:\t\x.ps1"`;
  for (const command of [first + '\npowershell.exe -NoProfile -File x.ps1',
    first + '; pwsh -NoProfile -File x.ps1', first + '; Get-Date',
    withStderr, withStderr + " | Select-String -Pattern 'start='",
    first + '\n' + quotedFile, first + '; ' + quotedFile + ' 2>&1',
    'Get-Item a.log | ForEach-Object { "a" }; pwsh -NoProfile -File x.ps1'])
    assert.equal(ask(command, 'lead').allow, true, command);
  assert.equal(ask(first + ' | powershell.exe -Command -', 'lead').allow, false);
});
