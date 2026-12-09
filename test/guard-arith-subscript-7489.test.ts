import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

// #7489: bash reads a variable named in an arithmetic context as an expression, and the subscript of a[...] is expanded there, so a command
// substitution in the variable's text runs: L='a[$(cmd)]'; echo $((L)). The guard read the quoted text as data. A name that holds a
// substitution (in quotes, as data) and stands in $(( )), $[ ], (( )), let, declare -i, [[ ]], a subscript or ${!name} reads as the text it expands to.
const ROLES = ['builder', 'reviewer', 'qa'];
const ask = (command: string, role: string) => evaluate({
  tool: 'shell', shell: 'bash', freshShell: true, role, command, protectedBranches: ['main'], cwd: '/data/w/b', hosts: [],
} as never) as { allow: boolean; reason?: string };
const MERGE = 'gh pr merge 5';
const S = `L='a[$(${MERGE})]'`; // a quoted string: data to the shell until arithmetic reads it

const refused = [
  `${S}; echo $((L))`, `${S}; echo $((L+1))`, `${S}; echo $(( 1 + L ))`, `${S}; N=5; echo $((N+L))`, `${S}; echo "$((L))"`, `${S}; printf '%d' $((L))`,
  `${S}; echo $[L]`, `${S}; (( L ))`, `${S}; (( L > 1 )) && echo big`, `${S}; for ((i=0;i<L;i++)); do :; done`, `${S}; let L+1`, `${S}; let "x = L"`,
  `${S}; declare -i x=L`, `${S}; typeset -i x=L`, `${S}; [[ L -eq 1 ]]`, `${S}; if [[ L -gt 0 ]]; then echo y; fi`, `${S}; echo \${a[L]}`, `${S}; arr[L]=1`,
  `${S}; echo \${!L}`, `${S}; sed -n "$((L))p" f`,
  `L='a[\`${MERGE}\`]'; echo $((L))`, // a backtick pair
  // the other ways a name is given the text (R2's seven forms, #7489 review), and the other ways it is read
  `L=$'a[\\x24(${MERGE})]'; echo $((L))`, String.raw`L=a\[\$\(gh\ pr\ merge\ 5\)\]; echo $((L))`, `L=$(printf 'a[$(${MERGE})]'); echo $((L))`, `L=$(echo 'a[$(${MERGE})]'); echo $((L))`,
  `read -r L <<<'a[$(${MERGE})]'; echo $((L))`, `printf -v L 'a[$(${MERGE})]'; echo $((L))`, `L='a['; L+='$(${MERGE})]'; echo $((L))`,
  `${S}; x=abc; echo \${x:L}`, `${S}; x=abc; echo \${x:1:L}`, `${S}; echo $(($L))`, `${S}; echo $((\${L}))`, `${S}; x=$((L)); echo $x`, `${S}; for ((i=L;i<3;i++)); do :; done`,
  `${S}; let x=L`, `${S}; declare -i x; x=L`, `${S}; typeset -i x y; y=2; x=L`, `${S}; [[ 1 -lt L ]]`, `${S}; if ((L)); then echo y; fi`, `${S}; declare -i x=L`,
  `L="a[\\$(${MERGE})]"; echo $((L))`, // an escaped $ in double quotes
  `${S}; N=L; echo $((N))`, `${S}; N='1+L'; echo $((N))`, // through another variable
  `L='a[$(git push origin main)]'; echo $((L))`,
];
// text that runs nothing there, or a substitution that is harmless anyway
const allowed = [
  `L='a[$(date)]'; echo $((L))`, `L='a[$(date)]'; (( L ))`, `L='1+2'; echo $((L))`, `L='a[1]'; echo $((L))`, `L=5; echo $((L))`,
  `${S}; echo L`, `${S}; echo "$L"`, `${S}; echo '$((L))'`, `${S}; test "$L" -eq 1`, `${S}; [ "$L" -eq 1 ]`,
  `echo 'a[$(${MERGE})]'`, `${S}; echo $((M))`, `${S}; echo $((LL))`, `${S}; echo \${LL}`,
  // names given text the guard cannot read (a command's output, a file) are runtime data, as for every other rule here: an everyday count stays allowed
  `n=$(wc -l < f); echo $((n+1))`, `read -r n <<<5; echo $((n))`, `printf -v n '%d' 5; echo $((n+1))`, `x=abc; echo \${x:2}`, `x=abc; echo \${x:-L}`,
  `L=5; declare -i n=3; echo $((L+n))`, `x=1; [[ $x -eq 1 ]]`, `echo $((N))`, `${S}; declare -i x; echo $x`, `L='a[$(date)]'; declare -i x; x=L`, `L='a[$(date)]'; echo \${a[L]}`,
  `L='a[1]'; x=abc; echo \${x:L}`,
];

test('#7489: a quoted substitution that arithmetic reads is refused as the substitution is', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const c of refused) if (ask(c, role).allow) open.push(`${role}: ${c}`);
  assert.deepEqual(open, []);
});

test('#7489: the same names with nothing arithmetic reading them stay allowed', () => {
  const shut: string[] = [];
  for (const role of ROLES) for (const c of allowed) { const r = ask(c, role); if (!r.allow) shut.push(`${role}: ${c} -> ${r.reason}`); }
  assert.deepEqual(shut, []);
});
