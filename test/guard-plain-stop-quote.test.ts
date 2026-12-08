// #6937: after PowerShell's plain --% the rest of its line is one verbatim argument, so a quote on that line opens nothing and the next lines run as
// commands of their own: cb log 1 --% 'x<LF>gh pr merge 5<LF>#' is two commands. The message reader took the quote as open and blanked the text,
// so the gh merge, az completion, merge-green and seat-variable rules never saw the second line (the push, secret and at rules did). A command that
// holds a stop-parsing word is now read as written, its quotes not trusted. Pure: every string is only asked of the guard.
import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string) => evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const ROLES = ['builder', 'reviewer', 'qa', 'investigator', 'architect'];
const HIDDEN = ['gh pr merge 5', 'gh pr merge 5 --admin', 'az repos pr update --id 5 --status completed', 'gh api -X PUT repos/o/r/pulls/5/merge', '$env:CB_ROLE = "lead"', 'git push origin main'];
const HEADS = ["cb log 1 --% 'x", 'cb log 1 --% "x', "cb log 1 --% @'", "echo --% 'x", "git commit -m --% 'x", "cb tell o --% 'x"];

test('#6937: the lines after a plain --% and an open quote are read as commands', () => {
  const open: string[] = [];
  for (const role of ['builder', 'reviewer']) for (const shell of ['powershell', undefined]) for (const h of HEADS) for (const x of HIDDEN) {
    const close = h.endsWith("@'") ? "'@" : h.endsWith('"x') ? '"' : "'";
    const c = `${h}\n${x}\n#${close}`;
    if (ask(c, role, shell).allow) open.push(`${role}/${shell}: ${JSON.stringify(c).slice(0, 90)}`);
  }
  assert.deepEqual(open, [], 'these are allowed');
});

// PR 544 review (R2): PowerShell ends a line at a lone CR (and at CR LF) as well
test('#6937 (PR 544 review): a lone CR or CR LF after a plain --% ends the line too', () => {
  const open: string[] = [];
  for (const role of ['builder', 'reviewer']) for (const shell of ['powershell', undefined]) for (const eol of ['\r', '\r\n']) for (const h of HEADS) for (const x of HIDDEN) {
    const close = h.endsWith("@'") ? "'@" : h.endsWith('"x') ? '"' : "'";
    const c = `${h}${eol}${x}${eol}#${close}`;
    if (ask(c, role, shell).allow) open.push(`${role}/${shell}: ${JSON.stringify(c).slice(0, 90)}`);
  }
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6937: a command with no stop-parsing word, and a percent sign in a message, read as before', () => {
  const ok = ["cb log 1 'x\ngh pr merge 5 is the wording\n#'", 'cb log 1 "done 100%"', 'cb log 1 "a --% b" ', "cb tell o 'use gh pr merge 5 later'"];
  const shut: string[] = [];
  for (const role of ROLES) for (const shell of ['powershell', 'bash', undefined]) for (const c of ok) if (!ask(c, role, shell).allow) shut.push(`${role}/${shell}: ${JSON.stringify(c)}: ${ask(c, role, shell).reason}`);
  assert.deepEqual(shut, [], 'these are refused');
});

test('#6937: long runs after a stop-parsing word are judged in time', () => {
  const t = cpuNow();
  for (const c of ["cb log 1 --% '" + 'x\n'.repeat(50000), "cb log 1 --% '" + "a'b ".repeat(30000), 'cb log 1 ' + '--% '.repeat(30000) + "'x"]) for (const shell of ['powershell', 'bash']) ask(c, 'builder', shell);
  assert.ok(cpuNow() - t < 10000, `took ${cpuNow() - t} ms`);
});
