import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

const roles = ['builder', 'reviewer', 'architect', 'qa', 'lead'];
const ask = (command: string, role: string) => evaluate({
  tool: 'shell', shell: 'powershell', psTool: true, freshShell: true, role, command,
});

test('#7474: assignments inside printed PowerShell values stay code', () => {
  const refused = [
    'git status; "$($x.y = 1)"; gh pr view 5',
    "git status; \"$($PSDefaultParameterValues['*:Force'] += $true)\"; gh pr view 5",
  ];
  for (const role of roles) for (const command of refused) {
    assert.equal(ask(command, role).allow, false, `${role}: ${command}`);
  }
});

