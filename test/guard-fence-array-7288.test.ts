// #7288: a fenced path held in a bash array was written past the fence (a=(x .claude/settings.json); rm "${a[@]}"): #7010
// reads a variable the same command sets, but only a scalar name=value. An array the command sets once, to literal words,
// before any use (a=(...), declare -a / local -a, [k]=v items, an associative one) is read as its words where it is expanded
// (${a[@]}, ${a[*]}, ${a[i]}, $a). Any other array is read as on main (the lead's ruling): a known limit. Pure: every string
// is only asked of the guard, except the growth row, which times it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';
import { machineBudget, timeFreshGuard } from './guard-timing.ts';

const decision = (command: string, role: string, shell?: string) =>
  evaluate({ tool: 'shell', command, role, shell, freshShell: true, protectedBranches: ['main'] } as never);
const ask = (command: string, role: string, shell?: string) => decision(command, role, shell).allow;
const SHELLS = ['bash', undefined];
const F = '.claude/settings.json';

test('#7288: the rename check uses the array element at the copy statement', () => {
  for (const shell of SHELLS) {
    for (const source of ['git', '/usr/bin/gh', 'az']) {
      const command = 'a=(' + source + '); cp "${a[0]}" report.txt; a=(README.md)';
      assert.equal(ask(command, 'builder', shell), false, command);
    }
    assert.equal(ask('a=(README.md); read a; cp "${a[0]}" report.txt', 'builder', shell), false);
  }
});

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
  ]) for (const shell of SHELLS) {
    const result = decision(c, 'builder', shell);
    if (!result.allow) shut.push(`${shell ?? 'unnamed'}: ${c}: ${result.reason}`);
  }
  assert.deepEqual(shut, []);
});

// R3 on ec20d4e8: every use of a whole array was spelled out, so n items used m times made n*m text for the fence to scan. The
// lead's ruling: past a cap on what the arrays expand to, the command is refused; no ordinary line comes near it
// (the fenced file only read, which main allows, makes the fence scan the whole expanded text)
const glued = (k: number) => 'a=(' + 'x '.repeat(k) + '); ' + 'cat "${a[@]}"; '.repeat(k) + `cat ${F}`;
test('#7288: arrays that expand past the cap are refused, ordinary ones are not', () => {
  assert.equal(ask(glued(400), 'builder', 'bash'), false);
  assert.equal(ask(`a=(${'src/a.ts '.repeat(50)}); ` + 'cat "${a[@]}"; '.repeat(20), 'builder', 'bash'), true);
});

test('#7288: items and uses growing together are read in linear time (R3 on ec20d4e8)', () => {
  const sized = (kb: number) => glued(Math.ceil(kb * 1000 / 17)); // 2 + 15 characters per item and use
  timeFreshGuard('#7288, 40 KB of items and uses of one array', sized(40), sized(10), 'main', machineBudget());
});

test('#7288: many appends to one array are read in linear time (R3 on 458f6f5f)', () => {
  const appends = (kb: number) => 'a=(x); ' + 'a+=(y); '.repeat(Math.ceil(kb * 1000 / 8)) + 'rm "${a[@]}"';
  timeFreshGuard('#7288, 200 KB of appends to one array', appends(200), appends(50), 'main', machineBudget());
});
