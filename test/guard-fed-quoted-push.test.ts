// #6353: a force push written inside the text of a message command that a quoted head (eval '..', bash -c '..', a group or subshell)
// hands to a shell through a pipe is read as code by the role push rules, as it is when the message command stands bare before the
// pipe. Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role = 'builder') => evaluate({ tool: 'shell', command, role, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };

// -f, --force and a + refspec, each with the tails that name no protected branch (the raw main rule already refuses the ones that do)
const FORCED = ['git push -f', 'git push -f origin', 'git push -f origin feat/x', 'git push -f origin HEAD', 'git push --force origin feat/x', 'git push origin +feat/x', 'git push --force-with-lease origin feat/x'];
const HEADS: ((t: string) => string)[] = [
  (t) => `git commit -m "x; ${t}"`,
  (t) => `git commit --allow-empty -m "x; ${t}"`,
  (t) => `cb log 1 "x; ${t}"`,
];
const FED: ((c: string) => string)[] = [
  (c) => `eval '${c}' | sh`,
  (c) => `bash -c '${c}' | sh`,
  (c) => `sh -c '${c}' | bash`,
  (c) => `{ eval '${c}'; } | sh`,
  (c) => `(bash -c '${c}') | sh`,
  (c) => `eval '${c}' |& sh`,
];

test('#6353: a force push in message text that a quoted head pipes to a shell is refused', () => {
  const open: string[] = [];
  for (const wrap of FED) for (const head of HEADS) for (const push of FORCED) {
    const c = wrap(head(push));
    if (ask(c).allow) open.push(c);
  }
  assert.deepEqual(open, [], 'these force pushes are allowed');
});

test('#6353: the same without a pipe to a shell, a push of a named branch, and output only shown are still allowed', () => {
  const allowed = [
    // not fed: the message command's output goes nowhere a shell reads
    ...HEADS.flatMap((head) => FORCED.flatMap((push) => [`eval '${head(push)}'`, `bash -c '${head(push)}'`, `trap '${head(push)}' EXIT`])),
    // fed, but nothing a role rule refuses is in it
    `eval 'git commit -m "x; git push origin feat/x"' | sh`,
    `bash -c 'git commit -m "x; git status"' | sh`,
    `eval 'git commit -m "x; git push -f"' | cat`,
    `eval 'git commit -m "x; git push -f"' | head -3`,
    `eval 'git log -1' | sh`,
  ];
  for (const c of allowed) assert.equal(ask(c).allow, true, `${c}: ${ask(c).reason}`);
});

test('#6353: the refusal says it is a force push, and a read-only role is refused for any push in it', () => {
  const c = `eval 'git commit -m "x; git push -f origin feat/x"' | sh`;
  assert.match(ask(c).reason ?? '', /force push|-f/);
  const p = `eval 'git commit -m "x; git push origin feat/x"' | sh`;
  assert.equal(ask(p, 'reviewer').allow, false);
});

test('#6353: a long fed quoted head is judged in time', () => {
  const body = `git commit -m "${'a; '.repeat(2000)}git push -f origin feat/x"`;
  const t = process.hrtime.bigint();
  const a = ask(`eval '${body}' | sh`);
  const b = ask(`bash -c '${body}' | sh`);
  assert.equal(a.allow, false);
  assert.equal(b.allow, false);
  assert.ok(Number(process.hrtime.bigint() - t) / 1e9 < 5, 'under 5 s');
});
