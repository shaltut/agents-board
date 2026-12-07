// #6928: PowerShell passes the value of a parenthesised expression as the argument (git push origin ('ma'+'in') pushes main), so
// such a word in a git push's refspecs or an az repos pr update's arguments is filled in by the shell, as $x is: refused while
// branches are protected or merges are the lead's. Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, ROLES } from '../kit/guard/core.mjs';

type Verdict = { allow: boolean; reason?: string };
const ask = (command: string, role: string, shell?: string) =>
  evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main', 'master'] } as never) as Verdict;
const SHELLS = ['powershell', undefined];

const PUSHES = [
  "git push origin ('ma'+'in')",
  "git push origin ('ma' + 'in')",
  'git push origin ("ma"+"in")',
  "git push origin (('ma')+'in')",
  "git push origin @('ma'+'in')",
  "git push origin ('feat'):('ma'+'in')",
  "git push -u origin ('mas'+'ter')",
  "git push origin (Get-Content b.txt)",
];
const AZ = [
  "az repos pr update --id 5 --status ('comp'+'leted')",
  "az repos pr update --id 5 --status ('comp' + 'leted')",
  "az repos pr update --id 5 (('--auto'+'-complete'))",
  "az repos pr create --title t ('--bypass'+'-policy')",
];

test('#6928: a git push whose refspec is a PowerShell expression is refused for every role, as a branch the shell fills in', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of PUSHES) {
    const r = ask(c, role, shell);
    if (r.allow || !/fills in/.test(r.reason ?? '')) open.push(`${role} ${shell ?? 'bash'}: ${c} -> ${r.allow ? 'allowed' : r.reason}`);
  }
  assert.deepEqual(open, []);
});

test('#6928: an az repos pr update or create with a PowerShell expression argument is refused for every role but the lead', () => {
  const open: string[] = [];
  for (const role of ROLES.filter((r) => r !== 'lead')) for (const shell of SHELLS) for (const c of AZ) {
    const r = ask(c, role, shell);
    if (r.allow || !/^az repos pr|session reads/.test(r.reason ?? '')) open.push(`${role} ${shell ?? 'bash'}: ${c} -> ${r.allow ? 'allowed' : r.reason}`);
  }
  assert.deepEqual(open, []);
});

// R2's HIGH: gh's merge rule reads the word where merge may stand the same way
const GH = [
  "gh pr ('mer'+'ge') 5",
  "gh pr $('merge') 5",
  "gh pr @('merge') 5",
  "gh pr ( 'merge' ) 5",
  "gh $('pr') merge 5",
  "gh ('p'+'r') $('merge') 5",
];

test('#6928: a gh pr whose subcommand is a PowerShell expression is refused for every role but the lead', () => {
  const open: string[] = [];
  for (const role of ROLES.filter((r) => r !== 'lead')) for (const shell of SHELLS) for (const c of GH) {
    const r = ask(c, role, shell);
    if (r.allow || !/^gh |session reads/.test(r.reason ?? '')) open.push(`${role} ${shell ?? 'bash'}: ${c} -> ${r.allow ? 'allowed' : r.reason}`);
  }
  assert.deepEqual(open, []);
});

// R2 round 2: a word with a filled part ($x, comp$x, "comp$('leted')", a backtick) can be completed or a merging option
const AZ_FILLED = [
  "az repos pr update --id 5 --status \"comp$('leted')\"",
  'az repos pr update --id 5 --status comp$x',
  'az repos pr update --id 5 --status $x',
  'az repos pr update --id 5 --status $S',
  'az repos pr update --id 5 --status=$x',
  'az repos pr update --id 5 $x',
  'az repos pr update --id 5 --title t $x',
  'az repos pr update --id 5 --verbose $x',
  // R2 round 3: a splat
  "$a = '--status', 'completed'; az repos pr update --id 5 @a",
  'az repos pr update --id 5 --title @a',
];

test('#6928: an az repos pr update whose merging option or its value is filled in by the shell is refused for every role but the lead', () => {
  const open: string[] = [];
  for (const role of ROLES.filter((r) => r !== 'lead')) for (const shell of SHELLS) for (const c of AZ_FILLED) {
    const r = ask(c, role, shell);
    if (r.allow || !/^az repos pr|session reads/.test(r.reason ?? '')) open.push(`${role} ${shell ?? 'bash'}: ${c} -> ${r.allow ? 'allowed' : r.reason}`);
  }
  assert.deepEqual(open, []);
});

test('#6928: plain pushes and updates, and a grouping around a whole command, stay allowed', () => {
  const allowed = [
    'git push origin feat/x',
    "git push origin 'feat/x'",
    'git push -u origin HEAD:feat/x',
    'az repos pr update --id 5 --title fix',
    "(git push origin feat/x)",
    "git commit -m 'push origin (main)'",
    "gh pr view ('5')",
    'gh pr list',
    "az repos pr update --id 5 --title \"fix $('x')\"",
    'az repos pr update --id 5 --description "$d"',
    'az repos pr update --id $id --title "$t"',
    'az repos pr create --title "$t" --description "fix $n"',
    'az repos pr update --id 5 --title=$t',
  ];
  const shut: string[] = [];
  for (const shell of SHELLS) for (const c of allowed) {
    const r = ask(c, 'builder', shell);
    if (!r.allow) shut.push(`${shell ?? 'bash'}: ${c} -> ${r.reason}`);
  }
  assert.deepEqual(shut, []);
});
