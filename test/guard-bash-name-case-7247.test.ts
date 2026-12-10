// #7247: bash names are case-sensitive (foo=ls; bash -c 'echo "[$FOO]"' prints []), so in bash an assignment binds only its own
// spelling. The unread-variable rule (#6935, #6946) folded case for every name, so foo=ls; bash -c "$FOO" read $FOO as ls while
// bash runs what an earlier command in the kept shell left in FOO. PowerShell names are case-insensitive ($s and $S are one
// variable), and stay read that way. Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string, freshShell = false) =>
  (evaluate({ tool: 'shell', command, role, shell, freshShell, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;
const SHELLS = ['bash', undefined];

test('#7247: in bash, a name set under another letter case does not bind the variable a carrier runs', () => {
  const open: string[] = [];
  for (const c of [
    'foo=ls; bash -c "$FOO"', 'Foo=ls; bash -c "$fOO"', "s='ls'; bash -c \"$S\"", 's=ls; bash -c $S', 's=ls; bash -c "${S}"', 's=ls; sh -c "$S"',
    's=ls; eval "$S"', 'S=ls; eval "$s"', 's=ls; eval "echo $S"',
    // the carriers #7230 added
    's=ls; node -e "$S"', 's=ls; python3 -c "$S"',
    // behind a launcher the guard already walks (R1, from PR 724; timeout 5 waits for #7240's launcher reading)
    's=ls; command python3 -c "$S"', 's=ls; time perl -e "$S"', 's=ls; env node -e "$S"', 's=ls; nohup sh -c "$S"', 's=ls; exec bash -c "$S"',
  ]) for (const role of ['builder', 'reviewer']) for (const shell of SHELLS) if (ask(c, role, shell)) open.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  assert.deepEqual(open, []);
});

test('#7247: the same spelling still binds in bash, and PowerShell names stay case-insensitive', () => {
  const shut: string[] = [];
  for (const c of ['s=ls; bash -c "$s"', 'FOO=ls; bash -c "$FOO"', 'Foo=ls; bash -c "$Foo"', 's=ls; eval "$s"', 's=ls; node -e "$s"'])
    for (const shell of SHELLS) if (!ask(c, 'builder', shell)) shut.push(`${shell ?? 'unnamed'}: ${c}`);
  for (const c of ["$s = 'ls'; iex $S", "$S = 'Get-Date'; Invoke-Expression $s", "$s = 'Get-Date'; & ([scriptblock]::Create($S))"])
    if (!ask(c, 'builder', 'powershell')) shut.push(`powershell: ${c}`);
  // freshShell: an unbound name is the seat's environment, as on main for x=ls; bash -c "$FOO"
  for (const c of ['x=ls; bash -c "$FOO"', 's=ls; node -e "$SCRIPT"']) if (!ask(c, 'builder', 'bash', true)) shut.push(`bash/fresh: ${c}`);
  assert.deepEqual(shut, []);
});
