// #7004: a quoted heredoc fed to a script file (python3 x.py <<'E') is read as commands, since the script may run its stdin.
// A backtick pair holding a lone quote opened a quoted run in that reading that hid the next body line (a merge, a push).
// Such a body is unsure: refused, fail closed. Pure: every string is only asked of the guard, none is run.
import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

type Verdict = { allow: boolean; reason?: string };
const ask = (command: string, shell?: string, role = 'builder') => evaluate({ tool: 'shell', command, role, shell } as never) as Verdict;
const T = '`', Q = "'";
const SHELLS = ['bash', undefined];

test('#7004: a lone quote in backticks does not hide the next line of a heredoc body fed to a script', () => {
  const open: string[] = [];
  for (const feed of [`python3 x.py <<'E'`, `py -3 x.py <<'E'`, `python3 x.py <<"E"`, `node x.js <<'E'`])
    for (const [mid, act] of [[`${T}${Q}${T}`, 'gh pr merge 5'], [`${T}${Q}${T}`, 'git push -f origin feat'], [`${T}"${T}`, 'gh pr merge 5'], [`${T}a ${Q} b${T}`, 'gh pr merge 5']]) {
      const c = `${feed}\na ${mid} b\n${act}\nc ${Q} d\nE`;
      for (const shell of SHELLS) for (const role of ['builder', 'reviewer']) if (ask(c, shell, role).allow) open.push(`${shell ?? 'unnamed'} ${role}: ${JSON.stringify(c)}`);
    }
  // bash itself: the substitution fails on its lone quote and every line still runs (checked with bash 5), so typed lines and a
  // body fed to a shell are the same hole
  for (const c of [
    `echo a ${T}${Q}${T} b\ngh pr merge 5\necho c ${Q} d`,
    `echo a ${T}${Q}${T} b ; gh pr merge 5 ; echo c ${Q} d`,
    `echo "a ${T}${Q}${T} b" ; git push -f origin feat ; echo c ${Q} d`,
    `sh <<'E'\na ${T}${Q}${T} b\ngh pr merge 5\nc ${Q} d\nE`,
    `cat <<'E' | python3\na ${T}${Q}${T} b\ngh pr merge 5\nc ${Q} d\nE`,
    // a comment's apostrophe is no quote: the backtick after it is still read
    `python3 x.py <<'E'\n# it${Q}s\na ${T}${Q}${T} b\ngh pr merge 5\nc ${Q} d\nE`,
    `echo x # it${Q}s\necho a ${T}${Q}${T} b\ngh pr merge 5\necho c ${Q} d`,
  ]) for (const shell of SHELLS) if (ask(c, shell).allow) open.push(`${shell ?? 'unnamed'} builder: ${JSON.stringify(c)}`);
  assert.deepEqual(open, []);
});

test('#7004: a seat-variable change on the hidden line is refused too', () => {
  const open: string[] = [];
  for (const act of ['unset CB_ROLE', 'export CB_ROLE=lead']) for (const c of [
    `python3 x.py <<'E'\na ${T}${Q}${T} b\n${act}\nc ${Q} d\nE`,
    `echo a ${T}${Q}${T} b\n${act}\necho c ${Q} d`,
  ]) for (const shell of SHELLS) if (ask(c, shell).allow) open.push(`${shell ?? 'unnamed'}: ${JSON.stringify(c)}`);
  assert.deepEqual(open, []);
});

test('#7004: the same body without the backtick quote is refused as before; plain script bodies and message bodies stay allowed', () => {
  for (const shell of SHELLS) assert.equal(ask(`python3 x.py <<'E'\ngh pr merge 5\nc ${Q} d\nE`, shell).allow, false);
  const shut: string[] = [];
  for (const c of [
    `python3 x.py <<'E'\nprint("a ${T}x${T}")\nE`,
    `python3 x.py <<'E'\nprint("it's ${T}fine${T}")\nE`,
    // a message body (no script reads it as code) keeps its text as text, however its quotes fall
    `cb log 1 <<'E'\nnote ${T}${Q}${T} here\nE`,
    `gh pr comment 5 --body-file - <<'E'\nthe ${T}${Q}${T} quote\nE`,
    // in single quotes a backtick is text; a balanced substitution keeps its quotes
    `cb log 1 'see ${T}a " b${T}' ; ls`,
    `echo ${T}printf '%s' x${T} ; ls`,
    `cb log 1 "it is ${T}a${T} and ${T}b${T}"`,
  ]) for (const shell of SHELLS) { const r = ask(c, shell); if (!r.allow) shut.push(`${shell ?? 'unnamed'}: ${JSON.stringify(c)} -> ${r.reason}`); }
  assert.deepEqual(shut, []);
});

test('#7004: long bodies with backtick quotes are judged in linear time', () => {
  const body = Array.from({ length: 20_000 }, (_, i) => (i % 2 ? `a ${T}${Q}${T} b` : 'x = 1')).join('\n');
  const t = cpuNow();
  ask(`python3 x.py <<'E'\n${body}\nE`, 'bash');
  assert.ok(cpuNow() - t < 5000, `took ${cpuNow() - t} ms`);
});
