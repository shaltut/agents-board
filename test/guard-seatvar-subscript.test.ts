// #6962: an array subscript on a seat variable (CB_ROLE[0]=lead) is an assignment the shell takes as the array element; bash exports no arrays,
// so a child of that shell has no CB_ROLE at all, which is what the refused export -n CB_ROLE does. Every setter and the bare form are refused like
// the plain name. Reads and plain words stay allowed. Pure: every string is only asked of the guard.
import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string) => evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const ROLES = ['builder', 'reviewer', 'qa', 'investigator', 'architect'];
const SHELLS = ['bash', undefined];

test('#6962: a seat variable with a subscript before = or += is refused in every setter', () => {
  const open: string[] = [];
  const names = ['CB_ROLE', 'CB_AGENT', 'CB_CAPS', 'CB_OPENCODE2_ACTIVE', 'cb_role'];
  for (const role of ROLES) for (const shell of SHELLS) for (const n of names) {
    for (const c of [`${n}[0]=lead`, `${n}[0]=lead claude`, `export ${n}[0]=lead`, `declare ${n}[0]=lead`, `declare -a ${n}[0]=x`, `typeset ${n}[1]=x`, `local ${n}[0]=x`, `readonly ${n}[0]=x`,
      `let ${n}[0]=1`, `${n}[0]+=x`, `${n}[ 0 ]=x`, `${n}[$i]=x`, `${n}[-1]=x`, `x=1; ${n}[0]=lead`, `true && ${n}[0]=lead`, `bash -c '${n}[0]=lead; claude'`, `(${n}[0]=lead)`, `{ ${n}[0]=lead; }`]) {
      if (ask(c, role, shell).allow) open.push(`${role}/${shell}: ${JSON.stringify(c)}`);
    }
  }
  assert.deepEqual(open, [], 'these are allowed');
});

// R2, PR 566: a subscript of any length, one with a newline in it, a default assignment of an element, an increment, an array declaration
test('#6962 (PR 566 review): long and multi-line subscripts, ${x[1]:=b}, increments and array declarations are refused too', () => {
  const open: string[] = [];
  const names = ['CB_ROLE', 'CB_AGENT', 'CB_CAPS', 'CB_OPENCODE2_ACTIVE', 'cb_role'];
  for (const role of ROLES) for (const shell of SHELLS) for (const n of names) {
    for (const c of [`${n}[$((0))${' '.repeat(450)}]=b`, `${n}[\n0]=b`, `${n}[\n${' '.repeat(600)}0\n]+=b`, ': ${' + n + '[1]:=b}', ': ${' + n + '[1]=b}',
      `((${n}[1]++))`, `((${n}++))`, `(( ++${n} ))`, `((${n}--))`, `((${n}[1]--))`, `declare -a ${n}`, `typeset -a ${n}`, `local -a ${n}`, `declare -A ${n}`, `declare -ga ${n}`,
      `declare ${n}[1]`, `declare -x -a ${n}`,
      // round 2 (R2): every arithmetic assignment operator, in let and (( )), and an element assigned by an expansion inside double quotes
      `((${n}[1]-=1))`, `((${n}[1]*=2))`, `((${n}[1]<<=1))`, `((${n}[1]>>=1))`, `((${n}[1]|=1))`, `((${n}[1]%=3))`, `((${n}[1]/=3))`, `((${n}[1]&=3))`, `((${n}[1]^=3))`,
      `((${n}-=1))`, `((${n}*=2))`, `((${n}<<=1))`, `let ${n}[1]*=2`, `let ${n}*=2`, `let "${n}[1]*=2"`, `let "${n}*=2"`, `let '${n}-=1'`, `let "${n}=2"`, `let "x=1" "${n}=2"`,
      'echo "${' + n + '[1]:=b}"', ': "${' + n + '[1]=b}"',
      // round 3 (R2): a message argument in double quotes is expanded by bash too, so the assignment runs there
      'cb log 1 "${' + n + '[1]:=b}"', 'cb tell x "a ${' + n + '[1]:=b} b"', 'git commit -m "${' + n + '[1]:=b}"', 'gh pr create --title t --body "${' + n + '[1]:=b}"',
      'cb done 5 "${' + n + '[0]=x}"', 'cb log 1 "uses ${' + n + '[1]:=b} in a note"', 'bash -c \'cb log 1 "${' + n + '[1]:=b}"\'']) {
      if (ask(c, role, shell).allow) open.push(`${role}/${shell}: ${JSON.stringify(c).slice(0, 80)}`);
    }
  }
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6962: reads and plain words with a subscript that assign nothing stay allowed', () => {
  const ok = ['echo "${CB_ROLE:=x}"', '[ "$CB_ROLE" != x ]', '[[ CB_ROLE >= 1 ]]', 'i=3; ((i-=1)); let j*=2', 'x[1]-=2', 'let "i=1"', 'cb log 1 "uses ${CB_ROLE[1]} in a note"', "cb log 1 'uses ${CB_ROLE[1]:=b} in a note'", 'cb log 1 "uses CB_ROLE[0]=x in a note"', 'cb tell x "${CB_ROLE[0]}"', 'echo "${CB_ROLE:-x}"', 'declare -x FOO', 'declare -a arr; echo $CB_ROLE', 'i=0; ((i++))', 'echo $((i++)) CB_ROLE', 'local -a items', 'echo ${#CB_ROLE[@]}',
'echo ${CB_ROLE[0]}', 'echo $CB_ROLE', 'echo "${CB_ROLE[@]}"', 'grep "CB_ROLE[0]=" notes.txt', 'echo CB_ROLE[0]', 'ls CB_ROLE[0]', '[[ CB_ROLE[0] == x ]]', 'echo x[0]=1',
    'MYVAR[0]=x', 'echo $CB_ROLE[0]',
    'cb log 1 "CB_ROLE[0]= and \\${CB_ROLE[1]:=b} are refused now"', 'cb log 1 "the \\${CB_ROLE[1]:=b} shape"'];
  const shut: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of ok) if (!ask(c, role, shell).allow) shut.push(`${role}/${shell}: ${JSON.stringify(c)}: ${ask(c, role, shell).reason?.slice(0, 60)}`);
  assert.deepEqual(shut, [], 'these are refused');
});

test('#6962: a long run of subscripts is judged in time', () => {
  const t = cpuNow();
  for (const c of ['echo ' + 'CB_ROLE['.repeat(30000), 'echo ' + 'CB_ROLE[0] '.repeat(20000), 'CB_ROLE' + '['.repeat(100000), 'echo ' + 'CB_ROLE[ '.repeat(20000) + '=', 'declare ' + '-a '.repeat(60000), 'declare -a ' + 'CB_ROLE '.repeat(30000), '((' + 'CB_ROLE++ '.repeat(30000), 'echo ' + 'CB_ROLE[x] '.repeat(20000)]) ask(c, 'builder', 'bash');
  assert.ok(cpuNow() - t < 12000, `took ${cpuNow() - t} ms`);
});

test('#6962: an escaped backslash before the dollar leaves the expansion live, so it is refused', () => {
  for (const role of ROLES) assert.equal(ask('cb log 1 "a \\\\${CB_ROLE[1]:=b}"', role, 'bash').allow, false, role);
});
