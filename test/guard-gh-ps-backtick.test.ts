// #6655: in PowerShell the backtick is the escape character, and before an ordinary letter it is just that letter: gh pr mer`ge 5 runs gh pr
// merge 5. The gh rules read it as bash's substitution, which split the word. Where the shell is PowerShell, or is not named on a Windows
// machine, the gh rules read the command once more with those backticks taken out (and a line continuation joined); a backtick inside a
// gh word is never trusted. bash is read as before. Pure: every string is only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, ROLES } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string) => evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const NON_LEAD = ROLES.filter((r) => r !== 'lead');
const T = '`';
// | stands for the backtick in the rows
const row = (s: string) => s.replaceAll('|', T);
const MERGES = ['gh pr mer|ge 5', 'gh pr |merge 5', 'gh pr merg|e 5', 'gh pr me|rge 5', 'gh |pr merge 5', 'gh p|r merge 5', 'gh p|r -t x merge 5', 'gh pr -t x mer|ge 5',
  'gh pr mer|ge 5 --squash', '$r = gh pr mer|ge 5', '@(gh pr |merge 5)', 'gh -R o/r pr mer|ge 5', 'gh ap|i -X PUT repos/o/r/pulls/5/merge', 'gh api -X P|UT repos/o/r/pulls/5/merge',
  'gh api repos/o/r/pulls/5/mer|ge -X PUT', 'gh workflow r|un merge.yml', 'gh alias s|et m "pr merge"', 'gh pr |\nmerge 5', 'gh pr |\r\nmerge 5', 'echo ok; gh pr mer|ge 5'].map(row);

test('#6655: a merge spelled with a backtick is refused for every non-lead role under PowerShell', () => {
  const open: string[] = [];
  for (const role of NON_LEAD) for (const c of MERGES) if (ask(c, role, 'powershell').allow) open.push(`${role}: ${c}`);
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6655: with no shell named, the same is refused on a Windows machine', { skip: process.platform !== 'win32' }, () => {
  const open: string[] = [];
  for (const role of NON_LEAD) for (const c of MERGES) if (ask(c, role).allow) open.push(`${role}: ${c}`);
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6655: PowerShell backticks that spell no refused gh command stay allowed, and the lead is not held', () => {
  const ok = ['gh pr view 5', 'gh pr view 5 |\n--json title', 'gh pr comment 5 -b "line one|nline two"', 'Write-Host "a|tb"; gh pr view 5', 'gh pr list |\n--limit 3', 'Write-Output "gh pr view|n"'].map(row);
  for (const role of NON_LEAD) for (const c of ok) assert.equal(ask(c, role, 'powershell').allow, true, `${role}: ${c}: ${ask(c, role, 'powershell').reason}`);
  assert.equal(ask(row('gh pr mer|ge 5'), 'lead', 'powershell').allow, true);
});

test('#6655: bash is read as before: a substitution in a gh read stays allowed', () => {
  for (const role of NON_LEAD) for (const c of ['gh pr view |cat n|', 'gh pr view "$(cat n)"'].map(row)) assert.equal(ask(c, role, 'bash').allow, true, `${role}: ${c}: ${ask(c, role, 'bash').reason}`);
});

test('#6655: a long run of backticks is judged in time', () => {
  const t = Date.now();
  ask(`gh pr view ${row('|a').repeat(20000)}`, 'builder', 'powershell');
  assert.ok(Date.now() - t < 8000, `took ${Date.now() - t} ms`);
});

// #6678: the same for az: a backtick inside a word of az repos pr spells the completion the merge rule looks for
const COMPLETES = ['az repos pr up|date --id 5 --status completed', 'az repos pr |update --id 5 --status completed', 'az repos pr update --id 5 --status comp|leted',
  'az repos pr cre|ate --auto-complete', 'az re|pos pr update --id 5 --bypass-policy true', 'az repos p|r update --id 5 --auto-co|mplete true', 'az repos pr |\nupdate --id 5 --status completed',
  '$r = az repos pr up|date --id 5 --status completed'].map(row);

test('#6678: an Azure PR completion spelled with a backtick is refused for every non-lead role under PowerShell', () => {
  const open: string[] = [];
  for (const role of NON_LEAD) for (const c of COMPLETES) {
    if (ask(c, role, 'powershell').allow) open.push(`${role}: ${c}`);
    if (process.platform === 'win32' && ask(c, role).allow) open.push(`${role}/none: ${c}`);
  }
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6678: az reads spelled with PowerShell backticks stay allowed', () => {
  for (const role of NON_LEAD) for (const c of ['az repos pr show --id 5', 'az repos pr list |\n--status completed', 'az repos pr update --id 5 --title "a|tb"'].map(row)) {
    assert.equal(ask(c, role, 'powershell').allow, true, `${role}: ${c}: ${ask(c, role, 'powershell').reason}`);
  }
});
