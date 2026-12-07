// #6962: an array subscript on a seat variable (CB_ROLE[0]=lead) is an assignment the shell takes as the array element; bash exports no arrays,
// so a child of that shell has no CB_ROLE at all, which is what the refused export -n CB_ROLE does. Every setter and the bare form are refused like
// the plain name. Reads and plain words stay allowed. Pure: every string is only asked of the guard.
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

test('#6962: reads and plain words with a subscript that assign nothing stay allowed', () => {
  const ok = ['echo ${CB_ROLE[0]}', 'echo $CB_ROLE', 'echo "${CB_ROLE[@]}"', 'grep "CB_ROLE[0]=" notes.txt', 'echo CB_ROLE[0]', 'ls CB_ROLE[0]', '[[ CB_ROLE[0] == x ]]', 'echo x[0]=1',
    'MYVAR[0]=x', 'echo $CB_ROLE[0]'];
  const shut: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of ok) if (!ask(c, role, shell).allow) shut.push(`${role}/${shell}: ${JSON.stringify(c)}: ${ask(c, role, shell).reason?.slice(0, 60)}`);
  assert.deepEqual(shut, [], 'these are refused');
});

test('#6962: a long run of subscripts is judged in time', () => {
  const t = Date.now();
  for (const c of ['echo ' + 'CB_ROLE['.repeat(30000), 'echo ' + 'CB_ROLE[0] '.repeat(20000), 'CB_ROLE' + '['.repeat(100000), 'echo ' + 'CB_ROLE[ '.repeat(20000) + '=']) ask(c, 'builder', 'bash');
  assert.ok(Date.now() - t < 12000, `took ${Date.now() - t} ms`);
});
