// #6911: bash removes a backslash-newline outside single quotes before it splits words, so a break inside a word joins it:
// gi\<newline>t push origin main runs git push origin main. The guard read the break as a blank and saw gi and t. Under bash (and
// with no shell named), the command is judged joined too, never instead. PowerShell keeps a backslash as a plain character.
// Pure: every string is only asked of the guard, never run.
import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, ROLES } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string) =>
  evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const NON_LEAD = ROLES.filter((r) => r !== 'lead');
const NL = '\\\n';

// refused for every role: the protected branch and a force push hold the lead too
const PUSHES = [`gi${NL}t push origin main`, `git push origin ma${NL}in`, `git push --for${NL}ce origin x`, `git pu${NL}sh origin main`,
  `gi${NL}t push origin ma${NL}in`, `g${NL}i${NL}t push origin main`, `echo ok && gi${NL}t push origin main`, `gi\\\r\nt push origin main`,
  `"gi${NL}t" push origin main`];
const MERGES = [`gh pr mer${NL}ge 5`, `g${NL}h pr merge 5`, `gh p${NL}r merge 5`];

test('#6911: a backslash-newline inside a word is read joined under bash and with no shell named', () => {
  const open: string[] = [];
  for (const shell of [undefined, 'bash']) {
    for (const role of ROLES) for (const c of PUSHES) if (ask(c, role, shell).allow) open.push(`${role}/${shell}: ${JSON.stringify(c)}`);
    for (const role of NON_LEAD) for (const c of MERGES) if (ask(c, role, shell).allow) open.push(`${role}/${shell}: ${JSON.stringify(c)}`);
  }
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6911: a line continuation between words and an escaped backslash still pass', () => {
  const ok = [`git fetch ${NL}origin feature`, `git status ${NL}  --short`, `echo a\\\\${'\n'}git status`,
    `gh pr view ${NL}5`, `ls -la ${NL}src`];
  // (a break inside single quotes is read joined too, which can only refuse more: echo 'git push origin main' is refused as written)
  const open: string[] = [];
  for (const shell of [undefined, 'bash', 'powershell']) for (const role of ROLES) for (const c of ok) {
    const r = ask(c, role, shell);
    if (!r.allow) open.push(`${role}/${shell}: ${JSON.stringify(c)}: ${r.reason}`);
  }
  assert.deepEqual(open, [], 'these are refused');
});

test('#6911: long runs of backslash-newlines are judged in linear time', () => {
  const started = cpuNow();
  for (const c of [`gi${NL}`.repeat(30000) + 't status', `echo ${'a' + NL}`.repeat(20000), `'${NL}`.repeat(20000)]) ask(c, 'builder', 'bash');
  assert.ok(cpuNow() - started < 4000, `took ${cpuNow() - started} ms`);
});
