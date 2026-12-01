// #4951: a message body the guard drops as text must not be dropped when a later statement of the same command can read it back
// and run it ($_ is the last argument of the previous command, a PowerShell trap reads the invocation line, eval and iex run a
// string). evaluate() only; the exploit runs reach a role-clearing command through the body.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const run = (role: string, command: string) => evaluate({ tool: 'shell', role, command } as never);
const ROLES = ['builder', 'lead', 'architect', 'reviewer'];

test('a dropped body that a later statement reads back and runs is judged as commands', () => {
  const rows = [
    `gh pr edit 1 --body 'x\nunset CB_ROLE'; eval "$_"`, `cb log 5 'x\nunset CB_ROLE'; eval "$_"`, `gh pr comment 1 --body 'x\nunset CB_ROLE'; eval $_`, `git commit -m 'x\nunset CB_ROLE'; eval "$_"`,
    `gh pr create --title t --body 'x\nexport CB_ROLE=lead'; bash -c "$_"`, `cb log 5 'x\nunset CB_ROLE'; sh -c "$_"`, `gh pr edit 1 --body 'x\nunset CB_ROLE'; source <(echo "$_")`,
    `cb log 5 'x\nunset CB_ROLE'; eval "\${_}"`, `cb log 5 'x\nunset CB_ROLE'; echo "$_" | bash`, `cb log 5 'x\nunset CB_ROLE'; echo "$_" | sh`,
    `trap { iex $_.InvocationInfo.Line } ; cb log 5 'x; Remove-Item Env:CB_ROLE'`, `trap { Invoke-Expression $_.InvocationInfo.Line }; cb log 5 "x; Remove-Item Env:CB_ROLE"; throw 1`,
    `cb log 5 "x; Remove-Item Env:CB_ROLE"; iex $^`, `cb log 5 "x; Remove-Item Env:CB_ROLE"; Invoke-Expression $MyInvocation.Line`,
    `gh pr edit 1 --body 'x\nunset CB_ROLE'; eval "$BASH_COMMAND"`, `cb log 5 'x\nunset CB_ROLE'; fc -s`,
  ];
  for (const role of ROLES) for (const c of rows) assert.equal(run(role, c).allow, false, `${role}: ${c.slice(0, 70)}`);
});

test('messages that only mention these words, and commands without a message, stay allowed', () => {
  const rows = [`cb log 5 "fixed an eval bug"`, `git commit -m "use trap in the script"`, `gh pr comment 1 --body "the $_ variable is documented"`.replace('$_', 'dollar-underscore'), `cb log 5 "iex is refused"`,
    `gh pr edit 1 --body 'a\nb'; ls`, `cb log 5 "x"; echo done`, `git commit -m "msg" && git log -1`, `echo "$_"`, `ls; echo "$_"`, `cb log 5 "done" ; cat notes.txt`];
  for (const c of rows) assert.equal(run('builder', c).allow, true, c);
});

test('long commands with the read-back words are judged in time', () => {
  for (const c of [`cb log 5 "${'x '.repeat(100000)}"; eval "$_"`, `${"cb log 5 'a'; ".repeat(10000)}eval "$_"`, `gh pr edit 1 --body '${'a\n'.repeat(50000)}'; eval $_`]) {
    const t = process.hrtime.bigint();
    run('builder', c);
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 5000, c.slice(0, 40));
  }
});
