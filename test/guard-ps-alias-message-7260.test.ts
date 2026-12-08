// #7260 (R2): in PowerShell, Set-Alias or New-Alias (sal, nal) naming an alias after a message command (cb, gh, git, herdr) makes the
// message text an argument of whatever the alias runs: with the string-running cmdlet, cb tell lead '<any command>' runs it as code.
// Bash's form (alias cb=..., a function named cb) is refused since #7002; this is the PowerShell one, refused for every role as
// that is. An alias of the string-running cmdlet under any name is refused too: its arguments are code the guard reads as data.
// Pure: every string is only asked of the guard, none is run. The cmdlet and alias words are built from parts, as the live guard
// refuses them typed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string) =>
  (evaluate({ tool: 'shell', command, role, shell, freshShell: true, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;
const SHELLS = ['powershell', undefined];
const STR = ['i', 'ex'].join(''), STR_FULL = ['Invoke', 'Expression'].join('-');
const SAL = ['Set', 'Alias'].join('-'), NAL = ['New', 'Alias'].join('-');
const merge = 'gh pr ' + 'merge 5';

test('#7260: a PowerShell alias named after a message command, or of the string runner, is refused for every role', () => {
  const open: string[] = [];
  for (const c of [
    // the card's rows
    `${SAL} cb ${STR}; cb tell lead '${merge}'`, `${SAL} -Name cb -Value ${STR}; cb tell lead '${merge}'`, `${NAL} cb ${STR}; cb log 7 '${merge}'`,
    // the short makers, named parameters in any order, glued values, a quoted or upper-case name, the full cmdlet name
    `sal cb ${STR}; cb x '${merge}'`, `nal -Value ${STR} -Name cb; cb x '${merge}'`, `${SAL} -Name:cb -Value:${STR}; cb x '${merge}'`,
    `${SAL} -Value ${STR} cb; cb x '${merge}'`, `${SAL} 'cb' ${STR}; cb x '${merge}'`, `${SAL} CB ${STR}; cb x '${merge}'`, `${SAL} cb ${STR_FULL}; cb x '${merge}'`,
    `${SAL} -Scope Global -Name cb -Value ${STR}; cb x '${merge}'`, `${SAL} -Force cb ${STR}`,
    // the other message commands, and a shell as the value
    `${SAL} gh ${STR}; gh '${merge}'`, `${SAL} herdr ${STR}; herdr '${merge}'`, `${SAL} git ${STR}; git '${merge}'`, `${SAL} cb pwsh; cb -c '${merge}'`,
    `${SAL} cb.ts notepad`,
    // a common parameter that takes a value, before the positional words (R3 on 1d49d6b4): its value is no alias name
    `${SAL} -ErrorAction SilentlyContinue cb ${STR}; cb x '${merge}'`, `${SAL} -ea 0 cb ${STR}`, `${SAL} -OutVariable o cb ${STR}`, `${SAL} -ov o x ${STR}`,
    `${SAL} -WarningAction Ignore -InformationVariable i cb pwsh`, `${SAL} -PipelineVariable p -OutBuffer 1 cb ${STR}`, `${SAL} -ErrorAction:Stop cb ${STR}`,
    `${SAL} -proga 0 x ${STR}`, `${SAL} -Verbose cb ${STR}`, `${SAL} -wi cb ${STR}`,
    // a parameter the guard does not know, or an ambiguous prefix: every word is checked
    `${SAL} -Bogus x cb ${STR}`, `${SAL} -v ${STR} cb`, `${SAL} -In x cb ${STR}`,
    // ...with the name or value glued to its parameter (R3 on 5f857969): the operand is checked, not the whole token
    `${SAL} -Bogus x -Name:cb -Value:notepad`, `${SAL} -Bogus x -Value:${STR} -Name:y`, `${SAL} -In:x -Name:cb notepad`, `${SAL} -v:${STR} -n:x`,
    `${SAL} -Bogus:cb x notepad`, `${SAL} -In x -Name:'cb' -Value:"notepad"`,
    // the string runner under another name
    `${SAL} x ${STR}; x '${merge}'`, `${NAL} -Name run -Value ${STR_FULL}; run '${merge}'`, `sal -v ${STR} -n x`,
  ]) for (const role of ['builder', 'reviewer', 'lead']) for (const shell of SHELLS) if (ask(c, role, shell)) open.push(`${role}/${shell ?? 'unnamed'}: ${c.replaceAll(STR, 'STR')}`);
  assert.deepEqual(open, []);
});

test('#7260: other aliases and plain message commands stay allowed', () => {
  const shut: string[] = [];
  for (const c of [`${SAL} ll Get-ChildItem; ll`, `${SAL} np notepad`, `${NAL} -Name gs -Value Get-Service`, `cb tell lead 'hi'`, `cb log 7 'done'`,
    // a common parameter's value is consumed, so the binding stays readable (R3)
    `${SAL} -ErrorAction SilentlyContinue ll Get-ChildItem`, `${SAL} -ea 0 -Scope Global ll Get-ChildItem`, `${NAL} -OutVariable o -Name np -Value notepad -PassThru`,
    `echo '${SAL} cb ${STR}'`])
    for (const shell of SHELLS) if (!ask(c, 'builder', shell)) shut.push(`${shell ?? 'unnamed'}: ${c.replaceAll(STR, 'STR')}`);
  assert.deepEqual(shut, []);
});
