// #6968: outside a single-quoted string PowerShell's backtick escapes the character after it, so `' and `" are no quotes
// there. Read as bash, such a quote paired with the next one and hid the statements between (a merge, a seat-variable
// change). Where the line is PowerShell or no shell is named it is also judged with them spelled as plain characters.
// Pure: every string is only asked of the guard, none is run.
import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

type Verdict = { allow: boolean; reason?: string };
const ask = (command: string, shell?: string, role = 'builder') => evaluate({ tool: 'shell', command, role, shell } as never) as Verdict;
const T = '`';

test('#6968: a backtick-escaped quote outside a string does not hide the statements after it', () => {
  const open: string[] = [];
  for (const c of [
    `echo ${T}' x ; gh pr merge 5 ; echo 'y'`,
    `echo ${T}' "x" ; gh pr merge 5 ; echo 'y'`,
    `echo ${T}" x ; gh pr merge 5 ; echo "y"`,
    `echo ${T}’ x ; gh pr merge 5 ; echo 'y'`,
    `cb log 1 "p ${T}" q" ; gh pr merge 5 ; echo "r"`,
    `cb log 1 "p ${T}" q" ; $env:CB_ROLE = 'lead' ; echo "r"`,
    `cb tell X "a ${T}" b" ; git push origin main ; echo "c"`,
    `echo ${T}${T}${T}' x ; gh pr merge 5 ; echo 'y'`,
    // a quote in a comment is no quote: the rest of the line is still read
    `echo ${T}' x ; gh pr merge 5 ; echo 'y' # it's`,
    `echo ${T}' x ; gh pr merge 5 ; echo 'y' <# it's #>`,
    `echo ${T}' x # it's\ngh pr merge 5 ; echo 'y'`,
    // PR 589 review: a here-string is text up to its closing line, so a lone quote in it opens nothing
    `echo @"\nsay "hi\n"@ ; echo ${T}' x ; gh pr merge 5 ; echo 'y'`,
    `echo @'\nit's\n'@ ; echo ${T}' x ; gh pr merge 5 ; echo 'y'`,
    // in argument mode a=# is one word (no comment); after an operator = it starts one: read both ways
    `echo a=#${T}' x ; gh pr merge 5 ; echo 'y'`,
  ]) {
    for (const shell of ['powershell', undefined]) {
      for (const role of ['builder', 'reviewer']) if (ask(c, shell, role).allow) open.push(`${shell ?? 'unnamed'} ${role}: ${c}`);
    }
  }
  assert.deepEqual(open, []);
});

test('#6968: escaped quotes in plain text and messages stay allowed', () => {
  const shut: string[] = [];
  for (const c of [
    `echo ${T}' x`,
    `cb log 1 "it${T}"s fine"`,
    `cb tell X "say ${T}"hi${T}" now"`,
    `echo 'it''s' ; ls`,
    `echo 'a ${T}' ; ls`,
    `echo ${T}${T}' x' ; ls`,
    // a quote PowerShell leaves open is a parse error there (nothing runs): bash's reading alone, as before
    `ls $HOME "${T}pwd${T}/${T}date${T}" opencode.json`,
  ]) {
    for (const shell of ['powershell', undefined]) {
      const r = ask(c, shell);
      if (!r.allow) shut.push(`${shell ?? 'unnamed'}: ${c} -> ${r.reason}`);
    }
  }
  assert.deepEqual(shut, []);
});

test('#6968: a heredoc body keeps its own escaped quotes, and a << a backtick-quote hid is no heredoc', () => {
  const blocked = `cb log 1 "a ${T}" <<'E' b"\ngh pr merge 5\nE`;
  for (const shell of ['powershell', undefined]) assert.equal(ask(blocked, shell).allow, false, `${shell}: ${blocked}`);
  const body = `python3 - <<'E'\nprint("${T}x${T}")\nE\nls ; echo 'a' "b"`;
  for (const shell of ['powershell', undefined]) assert.equal(ask(body, shell).allow, true, `${shell}: ${body}`);
});

test('#6968: a single-quoted string keeps its backtick plain: the quote after it still closes', () => {
  assert.equal(ask(`cb log 1 'a ${T}' ; gh pr merge 5`, 'powershell').allow, false);
});

test('#6968: a long line of escaped quotes is read in linear time', () => {
  const line = `echo ${`${T}' ${T}" 'a' "b" `.repeat(20000)}`;
  const t = cpuNow();
  ask(line, 'powershell');
  assert.ok(cpuNow() - t < 4000, `took ${cpuNow() - t} ms`);
});
