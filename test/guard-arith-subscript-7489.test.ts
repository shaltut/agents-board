// #7489: bash reads a variable named in an arithmetic context ($(( )), $[ ], (( )), let, declare -i, [[ -eq ]]) as an expression, and the
// subscript of a[...] in it is expanded, so L='a[$(cmd)]'; echo $((L)) runs cmd. The guard must read the text such a variable holds
// as it reads a plain $( ): refused for a seat, as it would be typed out. Stricter only: a number, a text with no $( or backtick, and a name
// that is no variable of the line stay allowed. Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string, freshShell = false) =>
  (evaluate({ tool: 'shell', command, role, shell, freshShell, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;
const SHELLS = ['bash', undefined];
const merge = 'gh pr ' + 'merge 5';
const SET = `L='a[$(${merge})]'`;
const SET_TICK = `L='a[\`${merge}\`]'`;

test('#7489: a variable holding a subscript with a command, read by arithmetic expansion, is refused', () => {
  const open: string[] = [];
  const reads = [
    'echo $((L))', 'echo $(( L ))', 'echo $((L+1))', 'echo $(($L))', 'echo $((${L}))', 'echo "$((L))"', 'x=$((L))', 'echo $[L]',
    '((L))', '(( x = L ))', 'if ((L)); then :; fi', 'for ((i=L;i<2;i++)); do :; done', 'let x=L', 'let L', 'declare -i x=L', 'declare -i x; x=L',
    '[[ L -eq 1 ]]', '[[ 1 -lt L ]]',
  ];
  for (const set of [SET, SET_TICK]) for (const r of reads)
    for (const role of ['builder', 'reviewer']) for (const shell of SHELLS) for (const fresh of [false, true])
      if (ask(`${set}; ${r}`, role, shell, fresh)) open.push(`${role}/${shell ?? 'unnamed'}/${fresh ? 'fresh' : 'kept'}: ${set}; ${r}`);
  assert.deepEqual(open, []);
});

test('#7489: a number, a harmless text and a name the line does not set stay allowed', () => {
  const shut: string[] = [];
  for (const c of [
    'L=5; echo $((L+1))', "L='a[1]'; echo $((L))", 'x=1; echo $((x))', 'echo $((1+2))', '((i++))', 'let i=i+1', '[[ $x -eq 1 ]]', 'declare -i n=3',
    "L='a[$(date)]'; echo $((L))", "L='$(date)'; echo \"$L\"", `L='$(date)'; echo $((N))`, 'for ((i=0;i<3;i++)); do echo $i; done',
  ]) for (const role of ['builder', 'reviewer']) for (const shell of SHELLS) if (!ask(c, role, shell)) shut.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  assert.deepEqual(shut, []);
});
