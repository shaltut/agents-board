// #7343: a script's text is held to the lead-only rules (#7149), and #7341 reads a variable the script sets once, at its top level, to a
// literal, as that literal. A variable set more than once, or inside a block (if, a function, after &&), was left as written, so
// T=node, T=gh, then $T pr merge 5 was allowed as script text where the same lines typed are refused. Such a variable is now also
// read as each gh, az or cb value the script gives it, beside the reading as written: it can only refuse more. Pure: every script is
// only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';
import { machineBudget, sized, withinBudgetOrGrowth } from './guard-timing.ts';

const ask = (script: string, role = 'builder') => (evaluate({ tool: 'shell', command: 'bash x.sh', role, shell: 'bash', protectedBranches: ['main'],
  readScript: () => `${script}\n` } as never) as { allow: boolean }).allow;
const M = ['mer', 'ge'].join(''), MG = 'merge-' + 'green', V = '$' + 'T';

test('#7343: a variable the script sets to gh, az or cb more than once, or in a block, is read as that value', () => {
  const open: string[] = [];
  for (const s of [
    // the card's rows
    `T="node --test"\nT="gh pr"\n${V} ${M} 5`, `T=node\nT=gh\n${V} pr ${M} 5`,
    // set in a block, a function, after && or ||, with local or export, or for one command only
    `if x; then T=gh; fi\n${V} pr ${M} 5`, `if x; then T=gh; else T=node; fi\n${V} pr ${M} 5`, `f() { local T=gh; ${V} pr ${M} 5; }\nf`,
    `export T=gh\nT=node\n${V} pr ${M} 5`, `x && T=gh\n${V} pr ${M} 5`, `x || T=gh\n${V} pr ${M} 5`, `T=gh true\n${V} pr ${M} 5`,
    `case $1 in a) T=gh;; *) T=node;; esac\n${V} pr ${M} 5`,
    // spelled as a path, with .exe, with its quotes split, quoted or braced where used
    `T=node\nT=/usr/bin/gh\n${V} pr ${M} 5`, `T=node\nT=gh.exe\n${V} pr ${M} 5`, `T=node\nT="g""h"\n${V} pr ${M} 5`, `T=node\nT='g'h\n${V} pr ${M} 5`,
    `T=node\nT=gh\n"${V}" pr ${M} 5`, `T=node\nT=gh\n\${T} pr ${M} 5`, `T=node\nT=gh\nnice ${V} pr ${M} 5`,
    // az and cb
    `T=node\nT=az\n${V} repos pr update --auto-complete true`, `T=node\nT="cb ${MG}"\n${V} --go`, `T=node\nT='cb ${MG}'\n${V} --go`,
    // two such variables
    `T=node\nT=gh\nU=x\nU=pr\n${V} $U ${M} 5`,
    // a value for each of nine different gh commands: more than the guard reads out
    Array.from({ length: 9 }, (_, k) => `T="gh x${k}"\n`).join('') + `${V} pr ${M} 5`,
  ]) if (ask(s)) open.push(s);
  assert.deepEqual(open, []);
});

test('#7343: a variable set twice to other programs, or to gh for a read, is allowed as before', () => {
  const shut: string[] = [];
  for (const s of [
    `T="node --test"\nT="pnpm test"\n${V} a.test.ts`, `T=gh\nT=gh\n${V} pr view 5`,
    `T=node\nT=gh\necho ${V}`, `if x; then T=gh; else T=node; fi\n${V} --version`, `T=node\nT=gh\n${V} pr list`,
    // a comment with a quote, and a set-once program beside them (#7341's reading)
    `# the lead's kit\nP="node --test"\nT=gh\nT=gh\n${V} pr view 5\n$P a.test.ts`,
  ]) if (!ask(s)) shut.push(s);
  assert.deepEqual(shut, []);
});

test('#7343: the lead still may', () => {
  assert.equal(ask(`T=node\nT=gh\n${V} pr ${M} 5`, 'lead'), true);
});

test('#7343: a script of many such sets and uses is read in linear time', () => {
  // each unit: a name set twice, to node and to gh, then used for a read (200 KB against 50 KB)
  const unit = (k: number) => `V${k}=node\nV${k}="gh pr"\nf${k}() { $V${k} view "$1"; }\n`;
  const script = (kb: number) => { let s = ''; for (let k = 0; s.length < kb * 1000; k++) s += unit(k); return s; };
  const run = (text: string) => sized((again: number) => evaluate({ tool: 'shell', command: 'bash x.sh' + ' '.repeat(again), role: 'builder', shell: 'bash',
    protectedBranches: ['main'], readScript: () => text } as never), text);
  withinBudgetOrGrowth('#7343 script sets twice and uses', run(script(200)), run(script(50)), machineBudget());
});

test('#7343 (R3): many values for one name, and a long value used many times, are read in linear time and refused past the limit', () => {
  const run = (text: string) => sized((again: number) => evaluate({ tool: 'shell', command: 'bash x.sh' + ' '.repeat(again), role: 'builder', shell: 'bash',
    protectedBranches: ['main'], readScript: () => text } as never), text);
  // one name set to ever more different gh commands, never used (each set was looked up among all the values kept so far); the
  // echo of another variable puts a $ in the text, so the sets are collected (R3: with none, the reading returned before them)
  const values = (kb: number) => { let s = 'echo "$X"\n'; for (let k = 0; s.length < kb * 1000; k++) s += `T="gh ${k}"\n`; return s; };
  withinBudgetOrGrowth('#7343 values of one name', run(values(200)), run(values(50)), machineBudget());
  // a long value used as often as it is long: what is read out grows with the product (a gh read, so every line is judged)
  const copies = (kb: number) => `T=node\nT="gh pr view ${'a'.repeat(kb * 50)}"\n` + `${V}\n`.repeat(kb * 50);
  withinBudgetOrGrowth('#7343 long value used often', run(copies(200)), run(copies(50)), machineBudget());
  assert.equal(ask(copies(2)), false); // what would be read out passes 8 times the script: refused
  assert.equal(ask(`T=node\nT="gh pr"\n${V} view 1\n${V} view 2\n${V} view 3`), true);
  assert.equal(ask(values(5)), true); // many values, none used: nothing is read out
});
