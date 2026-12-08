// #7357: ordinary team scripts were refused as a merge on green (cb merge-green --go) by the lead-only rules reading their text. Each
// shape below is a neutral copy of one cause found by cutting a real script down:
// 1. a one-line function that hands its arguments to cb (q() { cb "$@" ... }): cb with a filled subcommand, read as a possible merge,
//    though every call of q in the file names its own subcommand;
// 2. a comment holding the word source turned off the reading of a double-quoted echo argument as its substitutions only
//    (REDEFINES_PRINT, #6375), so "$p: $(...)" read as a program $p: run with a filled word.
// (A third cause, a file bash runs also read as PowerShell reads \", is not changed here: that reading is what holds a merge that a
// bash script hands to pwsh -c; its refuse rows are below.)
// What really merges, or hands cb its subcommand from anywhere but the call's own words, stays refused. Pure: scripts are only asked of
// the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';
import { machineBudget, sized, withinBudgetOrGrowth } from './guard-timing.ts';

const ask = (body: string, role: string, command = 'bash x.sh', shell = 'bash') => (evaluate({ tool: 'shell', command, role, shell, freshShell: true,
  protectedBranches: ['main'], cwd: '/w/p', readScript: () => body } as never) as { allow: boolean }).allow;
const ROLES = ['builder', 'architect'];

const FREE = [
  // 1: the wrapper and its calls (in a substitution, at a line's start, after &&)
  'q() { cb "$@" 2>&1 | grep -oE \'[0-9]{5}\' | head -1; }\nids="$ids $(q run test --sha abc --files a.test.ts --card 1)"\nq log 1 "queued"\n[ -n "$ids" ] && q tell lead "done $ids"\n',
  'function q { cb "$@"; }\nq jobs\n',
  // 2: an echo of substitutions, then a comment that says source
  'echo "$p: $(wc -l < $X/$p.txt) reach $(tr \'\\n\' \' \' < $X/$p.txt)"\n# a note: files (gated in source) -> x/<n>.txt\n',
  '# usage: x.sh <n> -> width: files that import a changed source file\necho "$p $r: width $(wc -l < $S/a-$p.txt) files (old $(wc -l < $M/b-$p.txt)); left $(echo $q | wc -w)"\n',
];

test('#7357: the shapes of ordinary team scripts are not refused as a merge', () => {
  const shut: string[] = [];
  for (const body of FREE) for (const role of ROLES) for (const command of ['bash x.sh', './x.sh']) if (!ask(body, role, command)) shut.push(`${role} ${command}: ${body}`);
  assert.deepEqual(shut, []);
});

const HELD = [
  // a wrapper that merges, or whose subcommand comes from anywhere but the call's own words
  'q() { cb "$@"; }\nq merge-green --go\n',
  'q() { cb "$@" 2>&1 | head -1; }\nids=$(q merge-green --go)\n',
  'q() { cb "$@" --go; }\nq merge-green\n',
  'q() { cb run "$@"; }\nq() { cb "$@"; }\nq merge-green --go\n',
  'q() { cb "$@"; }\neval q merge-green --go\n',
  'q() { cb "$@"; }\nf=q; $f merge-green --go\n',
  'q() { cb "$@"; }\nq "$@"\n',
  'q() { cb "$@"; }\nq $cmd --go\n',
  'q() { cb "$@"; }\nsource ./lib.sh\nq jobs\n',
  'q() { cb "$@"; }\n. ./lib.sh\n',
  'q() { cb "$1" "$@"; }\nq merge-green --go\n',
  'time { cb "$@"; }\n',
  'q() { cb "$@"; }\n',
  // a comment hides nothing that is not one
  'x=#; cb merge-green --go\n', 'echo a#b; cb merge-green --go\n', '[ $# -gt 0 ] && cb merge-green --go\n', 'echo ${#x}; cb merge-green --go\n',
  '# a note on source\ncb merge-green --go\n', 'echo "$p: $(cb merge-green --go)"\n# source\n',
  // R1 on 792: a # inside ${ } is no comment, on one line or after a line break in the braces, with a quoted } inside them too
  'echo ${x/ #/y} ; cb merge-green --go\n', 'echo ${x% #*} ; cb merge-green --go\n', 'echo ${x/\n#/y} ; cb merge-green --go\n',
  'echo ${x/"}"/y} " #" ; cb merge-green --go\n', 'echo "${x/ #/y}" ; cb merge-green --go\n', 'x=$(\n# c\n) ; cb merge-green --go\n',
  // in a file bash runs, a merge after a string that ends in an escaped backslash ("a\\" ends there)
  'echo "a\\\\" ; cb merge-green --go ; echo \\"b"\n',
  // a merge a bash script hands to PowerShell: bash passes a" ; gh pr merge 1 ; echo "b to pwsh, which runs it
  'pwsh -c "a\\" ; gh pr merge 1 ; echo \\"b"\n', 'pwsh -Command "a\\" ; cb merge-green --go ; echo \\"b"\n',
  'pwsh -c "iex (\'gh pr \' + \'merge 5\')"\n', 'X=1 pwsh -c "iex (\'gh pr \' + \'merge 5\')"\n', 'cat <<E\nx $(pwsh -c "iex (\'gh pr \' + \'merge 5\')")\nE\n',
];

test('#7357: a script that merges, or hands cb a subcommand it cannot read, stays refused', () => {
  const open: string[] = [];
  for (const body of HELD) for (const role of ROLES) for (const command of ['bash x.sh', './x.sh']) if (ask(body, role, command)) open.push(`${role} ${command}: ${body}`);
  assert.deepEqual(open, []);
});

test('#7357: a script of many wrapper calls, or one long wrapper line, is read in linear time', () => {
  // eight wrappers and a call of each per line (200 KB against 50 KB); and one wrapper whose body is one long line of statements
  const defs = Array.from({ length: 8 }, (_, k) => `q${k}() { cb "$@" 2>&1 | head -1; }\n`).join('');
  const calls = (kb: number) => { let s = defs; for (let k = 0; s.length < kb * 1000; k++) s += `x=$(q${k % 8} run test --sha a${k} --card ${k})\n`; return s; };
  const line = (kb: number) => `q() { ${'true; '.repeat(kb * 200)}cb "$@"; }\nq jobs\n`;
  const run = (text: string) => sized((again: number) => evaluate({ tool: 'shell', command: 'bash x.sh' + ' '.repeat(again), role: 'builder', shell: 'bash',
    protectedBranches: ['main'], readScript: () => text } as never), text);
  withinBudgetOrGrowth('#7357 many wrapper calls', run(calls(200)), run(calls(50)), machineBudget());
  withinBudgetOrGrowth('#7357 one long wrapper line', run(line(200)), run(line(50)), machineBudget());
});

test('#7357: a PowerShell script is still read as PowerShell reads \\" (no escape), under a bash hook too', () => {
  const body = '$a = "a\\" ; gh pr merge 1 ; echo \\"b"\n';
  const open: string[] = [];
  for (const role of ROLES) for (const [command, shell] of [['pwsh -File x.ps1', 'bash'], ['pwsh x.ps1', 'bash'], ['pwsh -File x.ps1', 'powershell'], ['./x.ps1', 'powershell']])
    if (ask(body, role, command, shell)) open.push(`${role} ${shell} ${command}`);
  assert.deepEqual(open, []);
});
