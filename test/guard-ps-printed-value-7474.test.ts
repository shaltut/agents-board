import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

const roles = ['builder', 'reviewer', 'architect', 'qa', 'lead'];
const ask = (command: string, role: string, freshShell = true) => evaluate({
  tool: 'shell', shell: 'powershell', psTool: true, freshShell, role, command,
});

test('#7474: a standalone PowerShell value is printed beside another command', () => {
  const allowed = [
    'git status; "a $($x.y) $z"',
    'git status; "$($x.y -eq 1) $z"',
    'git status\n"a $($x.y) $z"',
    '$o = node x.mjs; "done $($o.Count) $o"',
    '$r = cb jobs; "$($r.Count) $($r[0])"',
    'git status; Get-ChildItem | ForEach-Object { "$($_.Name) $($_.Length)" }',
    'git status; Select-String x a.txt | % { "$($_.LineNumber) $($_.Line)" }',
    'git status; sls x a.txt | ForEach-Object { "$($_.LineNumber) $($_.Line)" }',
  ];
  const refusals = [] as string[];
  for (const role of roles) for (const command of allowed) {
    const result = ask(command, role);
    if (!result.allow) refusals.push(`${role}: ${command}: ${result.reason}`);
  }
  assert.deepEqual(refusals, []);
});

test('#7474: Select-String only reads and prints, but keeps its secret and execution rules', () => {
  const refused = [
    'Select-String token .env',
    'sls token .env',
    'Select-String x a.txt | % { iex "$($_.Line)" }',
    'Select-String x a.txt | % { & $_.Line }',
  ];
  for (const role of roles) for (const command of refused) {
    assert.equal(ask(command, role).allow, false, `${role}: ${command}`);
  }
});

test('#7474: a printed value remains under the kept-shell reading', () => {
  for (const role of roles) assert.equal(ask('git status; "a $($x.y) $z"', role, false).allow, false, role);
});

test('#7474: only PowerShell treats the standalone string as printed output', () => {
  assert.equal(evaluate({ tool: 'shell', shell: 'bash', role: 'builder', freshShell: true, command: 'git status; "a $(git push origin main) $z"' }).allow, false);
});

test('#7474: a PowerShell value that is passed or piped to code stays refused', () => {
  const value = '"a $($x.y) $z"';
  const refused = [
    `git status; ${value} | Select-Object -First 1`,
    `git status; $m = ${value}; & $m`,
    `git status; $m = ${value}; . $m`,
    `git status; $m = ${value}; iex $m`,
    `git status; $m = ${value}; bash -c $m`,
    `git status; $m = ${value}; Start-Process $a -ArgumentList $m`,
    `git status; [scriptblock]::Create(${value})`,
    `git status; & ${value}`,
  ];
  for (const role of roles) for (const command of refused) {
    assert.equal(ask(command, role).allow, false, `${role}: ${command}`);
  }
});
