// #7288: a fenced path held in a bash array was written past the fence (a=(x .claude/settings.json); rm "${a[@]}"): #7010
// reads a variable the same command sets, but only a scalar name=value. An array the command sets once, to literal words,
// before any use (a=(...), declare -a / local -a, [k]=v items, an associative one) is read as its words where it is expanded
// (${a[@]}, ${a[*]}, ${a[i]}, $a). Any other array is read as on main (the lead's ruling): a known limit. Pure: every string
// is only asked of the guard, except the growth row, which times it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';
import { machineBudget, timeFreshGuard } from './guard-timing.ts';

const ask = (command: string, role: string, shell?: string) =>
  (evaluate({ tool: 'shell', command, role, shell, freshShell: true, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;
const SHELLS = ['bash', undefined];
const F = '.claude/settings.json';

test('#7288: a write through a bash array that holds a fenced path is refused', () => {
  const open: string[] = [];
  for (const c of [
    // the card's row, and the other expansions
    `a=(x ${F}); rm "\${a[@]}"`, `a=(x ${F}); rm \${a[*]}`, `a=(x ${F}); rm "\${a[1]}"`, `a=(${F}); rm $a`, `a=(x '${F}'); echo y > "\${a[1]}"`,
    // declared, spaced, indexed and associative items
    `declare -a a=(x ${F}); rm "\${a[@]}"`, `local -a a=(${F}); cp y "\${a[0]}"`,
    `a=( x ${F} ); rm "\${a[@]}"`, `a=([0]=${F}); rm "\${a[@]}"`, `declare -A m=([k]=${F}); rm "\${m[k]}"`,
    // fed to xargs
    `a=(x ${F}); printf '%s\\0' "\${a[@]}" | xargs -0 rm`,
    // (a known limit, as on main, by the lead's ruling: an array set twice or appended to, one whose items are not literal, one
    // set by read, mapfile or a loop, and one used before it is set are not read as words)
  ]) for (const role of ['builder', 'reviewer']) for (const shell of SHELLS) if (ask(c, role, shell)) open.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  assert.deepEqual(open, []);
});

test('#7288: ordinary arrays, a fenced file in an array only read, and a count stay allowed', () => {
  const shut: string[] = [];
  for (const c of [
    `files=(*.ts); rm "\${files[@]}"`, `a=(x y); rm "\${a[@]}"`, `a=(${F}); cat "\${a[@]}"`, `a=(${F}); cat "\${a[@]}" > out.txt`,
    `a=(x ${F}); echo "\${#a[@]}"`, `a=(one two); rm "\${a[@]}"; cat ${F}`, `a=(x y); a+=(z); cp "\${a[@]}" /tmp/`,
    // a later assignment does not change how an earlier use is read (R3 on cb5072b7)
    `a=(README.md); cp "\${a[0]}" report.txt; a=(${F}); cat "\${a[0]}"`, `a=(README.md report.txt); cp "\${a[@]}"; a=(${F}); cat "\${a[@]}"`,
  ]) for (const shell of SHELLS) if (!ask(c, 'builder', shell)) shut.push(`${shell ?? 'unnamed'}: ${c}`);
  assert.deepEqual(shut, []);
});

test('#7288: many appends to one array are read in linear time (R3 on 458f6f5f)', () => {
  const appends = (kb: number) => 'a=(x); ' + 'a+=(y); '.repeat(Math.ceil(kb * 1000 / 8)) + 'rm "${a[@]}"';
  timeFreshGuard('#7288, 200 KB of appends to one array', appends(200), appends(50), 'main', machineBudget());
});
