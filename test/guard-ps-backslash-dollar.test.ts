// #6961: PowerShell reads no backslash escape. In a double-quoted message a \ before $( is a literal backslash, and the $( ) after
// it is a subexpression that runs. Where the line is PowerShell such a message is judged as commands; bash's \$( stays text.
// Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

type Verdict = { allow: boolean; reason?: string };
const ask = (command: string, shell?: string) => evaluate({ tool: 'shell', command, role: 'reviewer', shell } as never) as Verdict;
const B = '\\';

test('#6940: escaped message text after a quoted path follows the named shell', () => {
  const command = `"$S/g.sh"; cb tell X "a ${B}$(gh pr merge 5) b"`;
  for (const shell of ['powershell', undefined]) assert.equal(ask(command, shell).allow, false);
  assert.deepEqual(ask(command, 'bash'), { allow: true });
});

test('#6940: a PowerShell foreach body can build a status string', () => {
  const command = `foreach ($f in 'a.txt','b.txt') { "$f errors=$($e.Count) " + $f }`;
  assert.deepEqual(ask(command, 'powershell'), { allow: true });
  assert.equal(ask(command).allow, false);
  assert.equal(ask(command + '; & $program $verb', 'powershell').allow, false);
  assert.equal(ask(command.replace('$e.Count', 'gh pr merge 5'), 'powershell').allow, false);
});

test('#6961: where the line is PowerShell, a backslash before $( in a double-quoted message does not hide the subexpression', () => {
  const open: string[] = [];
  for (const c of [
    `cb tell X "a ${B}$(gh pr merge 5) b"`,
    `cb log 1 "a ${B}$(gh pr merge 5) b"`,
    `cb tell X "a ${B}$(gh pr merge 5)"; cb log 1 "x"`,
    `cb tell X "a ${B}${B}${B}$(gh pr merge 5) b"`,
    `cb tell X "a ${B}$($env:CB_ROLE='lead') b"`,
    `cb log 1 "a ${B}$(git push origin main) b" | tail -1`,
  ]) {
    const r = ask(c, 'powershell');
    if (r.allow) open.push(`${c} -> allowed`);
  }
  assert.deepEqual(open, []);
  assert.equal(ask(`cb tell X "a ${B}$(gh pr merge 5) b"`).allow, false, 'an unspecified shell may be PowerShell');
});

test('#6961: bash still reads \\$( as text, and plain PowerShell messages stay allowed', () => {
  const shut: string[] = [];
  for (const [c, shell] of [
    [`cb tell X "a ${B}$(gh pr merge 5) b"`, 'bash'],
    [`cb tell X "a ${B}$(date) b"`, 'powershell'],
    [`cb tell X "path C:${B}work${B}x is fine"`, 'powershell'],
    [`cb tell X "costs ${B}$5"`, 'powershell'],
  ] as const) {
    const r = ask(c, shell);
    if (!r.allow) shut.push(`${shell}: ${c} -> ${r.reason}`);
  }
  assert.deepEqual(shut, []);
});
