import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

const roles = ['builder', 'reviewer', 'architect', 'qa', 'lead'];
const ask = (command: string, role: string) => evaluate({
  tool: 'shell', shell: 'powershell', psTool: true, freshShell: true, role, command,
});

test('#7474: a standalone PowerShell value is printed beside another command', () => {
  const allowed = [
    'git status; "a $($x.y) $z"',
    '$o = node x.mjs; "done $($o.Count) $o"',
    '$r = cb jobs; "$($r.Count) $($r[0])"',
    'git status; $rows | ForEach-Object { "$($_.Name) $($_.Length)" }',
  ];
  for (const role of roles) for (const command of allowed) {
    assert.equal(ask(command, role).allow, true, `${role}: ${command}`);
  }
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
