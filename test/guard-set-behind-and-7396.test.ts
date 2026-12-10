// #7396 (P1, holds the guard install): main refuses two everyday shapes the installed guard allows, found with evaluate() over what seats typed: (1) a script path held in a
// variable the command sets to a literal behind && (cd /w/a && S=/tmp/s; bash $S/runset.sh a b): "a script named by a variable the command does not set to a literal path"
// (first refused by the bundle of #7238); (2) a delete spelled with the safe form of the variable (rm -rf "${S:?}/$p" after S=/tmp/s/scratchpad): refused as a target the guard
// cannot read (first refused by #7206). A value set where it may not run leaves the name unknown, and a script word that holds it is now read both ways: with the literal,
// and with the name unset (empty: $S/runset.sh is then /runset.sh); each reading is a script to read, and both are judged. ${S:?}, ${S:?message} and ${S?} are the variable
// when it is set (the shell stops when it is not), so a literal set in the same text fills them like $S. Stays refused: the script text at either reading refused, the name
// written twice, set from a substitution, read, or a loop, and a ${S:?} whose name the text does not set. Frees only what the installed guard allows (Q4317).
// Pure: every string is only asked of the guard, none is run; readScript hands it the text of a script by path.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ROLES = ['builder', 'reviewer', 'qa', 'investigator', 'architect', 'lead'];
const SHELLS = ['bash', undefined] as const;
const GOOD = 'echo done\n';
const BAD = 'gh pr merge 5\n';
const ask = (command: string, role: string, shell: string | undefined, scripts: Record<string, string> = {}) =>
  (evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main'], readScript: (path: string) => scripts[path] ?? null } as never) as { allow: boolean }).allow;

// a script whose text is fine at the literal path; with the name unset the reading is /runset.sh, which is no file there (nothing runs), or a file that is read as any
const FINE = { '/tmp/s/runset.sh': GOOD };
const FINE_BOTH = { '/tmp/s/runset.sh': GOOD, '/runset.sh': GOOD };
const ALLOWED = [
  'cd /w/a && S=/tmp/s; bash $S/runset.sh a b', 'cd /w/a && S=/tmp/s; f=a; bash $S/runset.sh $f >/dev/null; grep x $S/out.txt', 'cd /w/a && S=/tmp/s; bash "$S/runset.sh" a',
  'true && S=/tmp/s; bash $S/runset.sh', 'cd x || S=/tmp/s; bash $S/runset.sh', 'S=/tmp/s; bash $S/runset.sh', 'cd /w/a && S=/tmp/s; sh $S/runset.sh; bash $S/runset.sh',
];
const NO_FIX_NEEDED = [
  'S=/tmp/s/scratchpad; for p in a b; do rm -rf "${S:?}/$p"; mkdir -p "$S/$p"; done', 'S=/tmp/s; rm -rf "${S:?}/x"', 'S=/tmp/s; rm -rf "${S:?needs S}/x"', 'S=/tmp/s; rm -rf "${S?}/x"', 'S=/tmp/s; rm -rf ${S:?}/x/y',
  'S=/tmp/s/w; cd /; rm -rf "${S:?}"',
];
const REFUSED = [
  // the delete's variable is a literal that is a root or the temp root, or holds a glob (read as the literal, as $S is: stricter than main for the first four, which main allows)
  'S=/tmp; rm -rf "${S:?}"', 'S=/tmp; rm -rf "${S:?}/"', 'S=/; rm -rf "${S:?}"', 'S=/tmp; rm -rf "${S:?}/*"', 'S=/tmp; cd /tmp && rm -rf "${S:?}"/*', 'S=/tmp/s; S=/tmp; rm -rf "${S:?}"',
  // the script word: a name the text sets twice, from a substitution, by read or a loop, or not at all
  'cd /w/a && S=/tmp/s; S=/tmp/t; bash $S/runset.sh', 'cd /w/a && S=$(echo /tmp/s); bash $S/runset.sh', 'cd /w/a && read S; bash $S/runset.sh', 'bash $S/runset.sh', 'cd /w/a && bash $S/runset.sh',
  'cd /w/a && S=/tmp/s; eval "S=/tmp/x"; bash $S/runset.sh', 'cd /w/a && S=/tmp/s; source ./x.sh; bash $S/runset.sh', 'cd /w/a && S=/tmp/s; T=$S; bash $T/runset.sh',
];

test('#7396: a script path held in a variable set behind && is read with the literal and with the name unset, and allowed when both are fine, for every role and shell', () => {
  const shut: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of ALLOWED) for (const files of [FINE, FINE_BOTH]) if (!ask(c, role, shell, files)) shut.push(`${role}/${shell ?? 'unnamed'}: ${JSON.stringify(c)}`);
  assert.deepEqual(shut, []);
});

test('#7396: the safe spelling ${S:?} of a variable the text sets to a literal is that literal in a delete, for every role in bash', () => {
  const shut: string[] = [];
  // (bash only: with no shell named the text is read as PowerShell too, where ${S:?} is a variable of another name: refused, as before)
  for (const role of ROLES) for (const c of NO_FIX_NEEDED) if (!ask(c, role, 'bash')) shut.push(`${role}/bash: ${JSON.stringify(c)}`);
  assert.deepEqual(shut, []);
});

test('#7396: the script text at either reading refused, and every other form, stay refused', () => {
  const open: string[] = [];
  for (const role of ROLES.filter((r) => r !== 'lead')) for (const shell of SHELLS) {
    for (const c of REFUSED) if (ask(c, role, shell, FINE)) open.push(`${role}/${shell ?? 'unnamed'}: ${JSON.stringify(c)}`);
    for (const c of ALLOWED.slice(0, 3)) {
      if (ask(c, role, shell, { ...FINE_BOTH, '/tmp/s/runset.sh': BAD })) open.push(`${role}/${shell ?? 'unnamed'}, bad literal path: ${JSON.stringify(c)}`);
      if (ask(c, role, shell, { ...FINE_BOTH, '/runset.sh': BAD })) open.push(`${role}/${shell ?? 'unnamed'}, bad unset path: ${JSON.stringify(c)}`);
    }
  }
  assert.deepEqual(open, []);
});
