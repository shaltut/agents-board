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

// round 2: the pipe's group is carried by what it holds, not by one spelling of its closer
const GROUPS: ((c: string) => string)[] = [
  (c) => `{ eval '${c}';} | sh`,
  (c) => `{ { eval '${c}'; }; } | sh`,
  (c) => `{ eval '${c}'\n} | sh`,
  (c) => `{ eval '${c}'\r\n} | sh`,
  (c) => `{\neval '${c}'; } | sh`,
  (c) => `{\r\neval '${c}'; } | sh`,
  (c) => `{ eval '${c}'; true; } | sh`,
  (c) => `( eval '${c}'; true ) | sh`,
  (c) => `if true; then eval '${c}'; fi | sh`,
  (c) => `for i in 1; do eval '${c}'; done | sh`,
  (c) => `while true; do eval '${c}'; done | sh`,
  (c) => `until false; do eval '${c}'; done | sh`,
  (c) => `case x in x) eval '${c}';; esac | sh`,
  (c) => `select i in 1; do eval '${c}'; done | sh`,
  (c) => `{ bash -c '${c}'; true; } | bash`,
];

test('#6353 round 2: a force push in message text that a quoted head hands to a piped shell from inside a group, loop or branch is refused', () => {
  const open: string[] = [];
  for (const wrap of GROUPS) for (const head of HEADS) for (const push of FORCED) {
    const c = wrap(head(push));
    if (ask(c).allow) open.push(JSON.stringify(c));
  }
  assert.deepEqual(open, [], 'these force pushes are allowed');
});

test('#6353 round 2: the same groups not piped to a shell, or piped with nothing refused in them, stay allowed', () => {
  const allowed: string[] = [];
  for (const wrap of GROUPS) {
    allowed.push(wrap(`git commit -m "x; git push origin feat/x"`), wrap(`git log -1`));
    allowed.push(wrap(`git commit -m "x; git push -f"`).replace(/\| (?:sh|bash)$/, '| cat'));
    allowed.push(wrap(`git commit -m "x; git push -f"`).replace(/ \| (?:sh|bash)$/, ''));
  }
  for (const c of allowed) assert.equal(ask(c).allow, true, `${JSON.stringify(c)}: ${ask(c).reason}`);
});

test('#6353 round 2: the group forms are judged in time', () => {
  const body = `git commit -m "${'a; '.repeat(1500)}git push -f origin feat/x"`;
  const t = process.hrtime.bigint();
  for (const wrap of GROUPS.slice(0, 8)) assert.equal(ask(wrap(body)).allow, false);
  assert.ok(Number(process.hrtime.bigint() - t) / 1e9 < 8, 'under 8 s');
});

// round 3: a leading ! (pipeline negation) before the group or the head does not hide it
const BANG: ((c: string) => string)[] = [
  (c) => `! { eval '${c}'; } | sh`,
  (c) => `! { eval '${c}'; true; } | sh`,
  (c) => `cd . && ! { eval '${c}'; } | sh`,
  (c) => `! eval '${c}' | sh`,
  (c) => `! { bash -c '${c}'; } | bash`,
  (c) => `!  { eval '${c}';} | sh`,
  (c) => `true; ! { eval '${c}'; } |& sh`,
];

test('#6353 round 3: a force push in message text that a quoted head hands to a piped shell after a leading ! is refused', () => {
  const open: string[] = [];
  for (const wrap of BANG) for (const head of HEADS) for (const push of FORCED) {
    const c = wrap(head(push));
    if (ask(c).allow) open.push(JSON.stringify(c));
  }
  assert.deepEqual(open, [], 'these force pushes are allowed');
});

test('#6353 round 3: the same with a leading !, not piped to a shell, piped with nothing refused, or a named push, stay allowed', () => {
  const allowed: string[] = [];
  for (const wrap of BANG) {
    allowed.push(wrap(`git commit -m "x; git push origin feat/x"`), wrap(`git log -1`));
    allowed.push(wrap(`git commit -m "x; git push -f"`).replace(/\|&? (?:sh|bash)$/, '| cat'));
    allowed.push(wrap(`git commit -m "x; git push -f"`).replace(/ \|&? (?:sh|bash)$/, ''));
  }
  allowed.push(`! git commit -m "x; git push -f origin feat/x"`, `! { git commit -m "x; git push -f origin feat/x"; } | cat`, `! git push origin feat/x`);
  for (const c of allowed) assert.equal(ask(c).allow, true, `${JSON.stringify(c)}: ${ask(c).reason}`);
});

// round 3: the cheap test before the stdin reading (a command with no shell word in it is not read again per rule) must say yes to
// every spelling of a shell the reading itself knows
test('#6353 round 3: the shell a quoted head is piped to may be spelled any way the guard reads, and a group of it is still refused', () => {
  const stages = ['sh', "'sh'", '"sh"', '/bin/sh', 'SH', 'bash.exe', 'env bash', 'sudo -u x bash', 'xargs sh -c', 'source /dev/stdin', '. /dev/stdin', 'pwsh', 'fish', 'script -qc x'];
  const open: string[] = [];
  for (const stage of stages) for (const wrap of [(c: string) => `eval '${c}' | ${stage}`, (c: string) => `{ eval '${c}'; } | ${stage}`, (c: string) => `! { eval '${c}'; true; } | ${stage}`]) {
    const c = wrap(`git commit -m "x; git push -f origin feat/x"`);
    if (ask(c).allow) open.push(JSON.stringify(c));
  }
  assert.deepEqual(open, [], 'these force pushes are allowed');
});
