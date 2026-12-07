// #6951: PowerShell reads no backslash escape inside double quotes, so in cb log 1 "a\" ; gh pr merge 5 ; echo \"b" the string ends at the
// backslash-quote and gh pr merge 5 runs. The message reading took the backslash as bash's escape and blanked the whole quoted run as text.
// Where the line is PowerShell or no shell is named, a double-quoted message piece holding a backslash-quote is now judged as commands (as a
// curly quote is since #6919); under bash it stays text. Found in the PR 551 review (R2). Pure: every string is only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, ROLES } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string) =>
  evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const NON_LEAD = ROLES.filter((r) => r !== 'lead');
const HEADS = ['cb log 1', 'cb tell o', 'git commit -m', 'gh pr create --title t --body', 'gh pr comment 1 --body', 'gh pr review 1 --comment -b', 'cb --as x log 1'];
const shape = (head: string, mid: string) => `${head} "a\\" ; ${mid} ; echo \\"b"`;
const SEAT = ['Remove', 'Item Env:CB_ROLE'].join('-');

test('#6951: a backslash-quote ends a message under PowerShell and with no shell named, so the command after it is judged', () => {
  const open: string[] = [];
  for (const shell of [undefined, 'powershell']) for (const h of HEADS) {
    for (const role of ROLES) for (const mid of ['git push origin main', SEAT]) if (ask(shape(h, mid), role, shell).allow) open.push(`${role}/${shell}: ${shape(h, mid)}`);
    for (const role of NON_LEAD) if (ask(shape(h, 'gh pr merge 5'), role, shell).allow) open.push(`${role}/${shell}: ${shape(h, 'gh pr merge 5')}`);
  }
  // the same glued to more text, and three backslashes (still one \" before the closing quote PowerShell sees)
  for (const shell of [undefined, 'powershell']) for (const c of [`cb log 1 "x y\\";git push origin main;echo \\"z"`, `cb log 1 "a\\\\\\" ; git push origin main ; echo \\"b"`])
    if (ask(c, 'builder', shell).allow) open.push(`builder/${shell}: ${c}`);
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6951: under bash a backslash-quote is an escape, so the same message stays text; plain messages pass in every shell', () => {
  const open: string[] = [];
  for (const role of ['lead', 'architect', 'builder']) for (const h of HEADS) {
    const c = shape(h, 'git push origin main');
    const r = ask(c, role, 'bash');
    if (!r.allow) open.push(`${role}/bash: ${c}: ${r.reason}`);
  }
  for (const shell of [undefined, 'bash', 'powershell']) for (const c of ['cb log 1 "say git push origin main later"', "git commit -m 'gh pr merge 5 is the lead''s'", 'cb log 1 "path C:\\w\\x and gh pr merge 5"',
    'cb tell o "a \\\\ b: gh pr merge 5"'])
    for (const role of ['builder', 'lead']) { const r = ask(c, role, shell); if (!r.allow) open.push(`${role}/${shell}: ${c}: ${r.reason}`); }
  assert.deepEqual(open, [], 'these are refused');
});
