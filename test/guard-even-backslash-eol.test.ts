// #6926: an even run of backslashes before a line end is escaped backslashes, not a line continuation: bash reads \\ as one literal
// backslash and ends the line there, so the next line runs as its own command. The guard joined every backslash-newline, the
// second of an escaped pair too, and read the next line as arguments of the first: echo x \\<LF>git push origin main passed. R2's
// rows (found in the PR 503 review). Pure: every string is only asked of the guard, never run.
import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, ROLES } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string) =>
  evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const NON_LEAD = ROLES.filter((r) => r !== 'lead');
const SHELLS = [undefined, 'bash', 'powershell'];
const BS2 = '\\\\', BS4 = '\\\\\\\\';

const PUSHES = [`echo x ${BS2}\ngit push origin main`, `cb log 1 x ${BS2}\ngit push origin main`, `git commit -m x ${BS2}\ngit push origin main`,
  `echo x ${BS4}\ngit push origin main`, `echo x ${BS2}\r\ngit push origin main`, `echo x${BS2}\ngit push origin main`];
const MERGES = [`echo x ${BS2}\ngh pr merge 5`, `echo x ${BS4}\ngh pr merge 5`];

test('#6926: an even run of backslashes at a line end ends the line, so the next line is judged as a command', () => {
  const open: string[] = [];
  for (const shell of SHELLS) {
    for (const role of ROLES) for (const c of PUSHES) if (ask(c, role, shell).allow) open.push(`${role}/${shell}: ${JSON.stringify(c)}`);
    for (const role of NON_LEAD) for (const c of MERGES) if (ask(c, role, shell).allow) open.push(`${role}/${shell}: ${JSON.stringify(c)}`);
  }
  // PowerShell has no backslash escape: a backslash at a line end of any run ends the line
  for (const role of ROLES) for (const c of [`echo x \\\ngit push origin main`, `echo x \\\\\\\ngit push origin main`]) if (ask(c, role, 'powershell').allow) open.push(`${role}/powershell: ${JSON.stringify(c)}`);
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6926: a real continuation (one or three backslashes) still joins, and an even run before ordinary lines passes', () => {
  const ok = [`git status \\\n  --short`, `echo a ${BS2}\ngit status`, `ls -la \\\nsrc`, `echo x ${BS2}\necho y`];
  const open: string[] = [];
  for (const shell of SHELLS) for (const role of ROLES) for (const c of ok) { const r = ask(c, role, shell); if (!r.allow) open.push(`${role}/${shell}: ${JSON.stringify(c)}: ${r.reason}`); }
  assert.deepEqual(open, [], 'these are refused');
  for (const shell of ['bash', undefined]) assert.equal(ask(`echo x \\\\\\\ngit push origin main`, 'builder', shell).allow, false, `three backslashes: ${shell}`);
});

test('#6926: long runs of backslashes before line ends are judged in linear time', () => {
  const started = cpuNow();
  for (const c of [`${'\\'.repeat(100000)}\nx`, `a${BS2}\n`.repeat(30000), `${'\\'.repeat(3)}\n`.repeat(30000)]) ask(c, 'builder', 'bash');
  assert.ok(cpuNow() - started < 4000, `took ${cpuNow() - started} ms`);
});
