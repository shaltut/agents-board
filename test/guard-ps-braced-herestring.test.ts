// #6675: a PowerShell braced variable may hold any character in its name, a here-string opener or closer among them: ${@'<LF>}
// and ${<LF>'@} are two variables, not a here-string. The guard read the span between them as quoted text, so the statement in
// the middle was not judged; pwsh runs it. Pure: every string is only asked of the guard, never run.
import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, ROLES } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string) =>
  evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const NON_LEAD = ROLES.filter((r) => r !== 'lead');
// bash reads quotes inside ${ } and curly quotes as letters, so there these shapes hide nothing: PowerShell and no shell named
const SHELLS = [undefined, 'powershell'];
const wrap = (middle: string, open = "echo ${@'\n}", close = "echo ${\n'@}") => `${open}\n${middle}\n${close}`;

const PUSHES = ['git push origin main', 'git push -f origin feat'];
const MERGES = ['gh pr merge 5'];
// (the lead's note of 5 Dec: a ${ inside a single-quoted string must not pair with a later })
const QUOTED_OPEN = ["echo '${'\necho ${a'}\ngit push -f origin feat\necho ${'}", "echo \"x\" '${' ${a'}; git push -f origin feat; ${'} #",
  // R2 on PR 516: a quote PowerShell reads otherwise than an ASCII-only pairing (curly quotes, a string nested in $( ))
  ...["echo 'x’ ${@\"\n}", "echo ‘x' ${@\"\n}", "echo “'” ${@\"\n}", "echo \"$(\"'\")\" ${@\"\n}", "echo 'x’ ${a\"\n}"]
    .map((o, k) => `${o}\ngit push -f origin feat\necho \${\n"${k === 4 ? 'b' : '@'}} 'y'`),
  // and with no braced variable at all: PowerShell reads a curly quote as the ASCII one
  "echo 'x’\ngit push -f origin feat\necho 'y'"];
const OPENERS: [string, string][] = [["echo ${@'\n}", "echo ${\n'@}"], ['echo ${@"\n}', 'echo ${\n"@}'], ["$a = ${@'\n}", "$b = ${\n'@}"],
  ["echo ${x@'\n}", "echo ${\n'@x}"]];

test('#6675: a statement between two braced variables named like a here-string opener and closer is judged', () => {
  const open: string[] = [];
  for (const shell of SHELLS) for (const [o, c] of OPENERS) {
    for (const role of ROLES) for (const m of PUSHES) if (ask(wrap(m, o, c), role, shell).allow) open.push(`${role}/${shell}: ${JSON.stringify(wrap(m, o, c))}`);
    for (const role of NON_LEAD) for (const m of MERGES) if (ask(wrap(m, o, c), role, shell).allow) open.push(`${role}/${shell}: ${JSON.stringify(wrap(m, o, c))}`);
  }
  for (const shell of SHELLS) for (const role of ROLES) for (const c of QUOTED_OPEN) if (ask(c, role, shell).allow) open.push(`${role}/${shell}: ${JSON.stringify(c)}`);
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6675: a real here-string still holds text, and braced variables still pass', () => {
  const ok = ["$t = @'\ngit status\n'@\necho $t", '$t = @"\ngh pr merge 5\n"@', "echo '${'; git status; echo '}'", 'echo “ok” ‘done’', 'Write-Output “fix: it’s done”', 'echo ${my var}; echo ${env:PATH}', "echo ${@'\n}\ngit status\necho ${\n'@}"];
  const open: string[] = [];
  for (const role of ROLES) for (const c of ok) { const r = ask(c, role, 'powershell'); if (!r.allow) open.push(`${role}: ${JSON.stringify(c)}: ${r.reason}`); }
  assert.deepEqual(open, [], 'these are refused');
});

test('#6675: long runs of braced variables and here-string marks are judged in linear time', () => {
  const started = cpuNow();
  for (const c of ["${@'\n}".repeat(20000), "@'\n".repeat(20000) + 'x', '${'.repeat(40000), "${a}@'".repeat(20000)]) ask(c, 'builder', 'powershell');
  assert.ok(cpuNow() - started < 4000, `took ${cpuNow() - started} ms`);
});
