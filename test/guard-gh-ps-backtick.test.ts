// #6655: in PowerShell the backtick is the escape character, and before an ordinary letter it is just that letter: gh pr mer`ge 5 runs gh pr
// merge 5. The gh rules read it as bash's substitution, which split the word. Where the shell is PowerShell, or is not named on a Windows
// machine, the gh rules read the command once more with those backticks taken out (and a line continuation joined); a backtick inside a
// gh word is never trusted. bash is read as before. Pure: every string is only asked of the guard.
import { cpuNow } from './guard-timing.ts';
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
  const t = cpuNow();
  ask(`gh pr view ${row('|a').repeat(20000)}`, 'builder', 'powershell');
  assert.ok(cpuNow() - t < 8000, `took ${cpuNow() - t} ms`);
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

// PR 452 review (rv452): PowerShell also builds a character from its code, `u{67} in a double-quoted word or after the call operator, and
// a backtick before a character that is not a letter is still just that character (--status`=completed)
const CODED = ['gh pr "m|u{65}rge" 5', 'gh pr "mer|u{67}e" 5', '& "g|u{68}" pr merge 5', 'az repos pr "|u{75}pdate" --id 5 --status completed',
  'az repos pr update --id 5 --status "|u{63}ompleted"', 'az repos pr update --id 5 "--auto-|u{63}omplete" true', '& "a|u{7a}" repos pr update --id 5 --status completed',
  'az repos pr update --id 5 --status|=completed'].map(row);

test('#6655 (PR 452 review): a coded character or a backtick before a sign spells no merge past the guard, under PowerShell', () => {
  const open: string[] = [];
  const more = ['gh pr "m|u{000065}rge" 5', 'gh pr "|u{6D}erge" 5', 'gh pr "|u{006d}erge" 5', '$r = & "g|u{0068}" pr merge 5', 'az repos pr update --id 5 --auto-complete|=true'].map(row);
  for (const role of NON_LEAD) for (const c of [...CODED, ...more]) if (ask(c, role, 'powershell').allow) open.push(`${role}: ${c}`);
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6655 (PR 452 review): with no shell named on a Windows machine, the coded gh rows and the sign row are refused too', { skip: process.platform !== 'win32' }, () => {
  const open: string[] = [];
  for (const role of NON_LEAD) for (const c of [CODED[0]!, CODED[2]!, CODED[7]!]) if (ask(c, role).allow) open.push(`${role}: ${c}`);
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6655 (PR 452 review): coded characters and escapes that spell nothing refused stay allowed', () => {
  const ok = ['gh pr view 5 --json title -q "|u{2713}"', 'gh pr comment 5 -b "done |u{1F600}"', 'Write-Host "|u{67}ood"; gh pr view 5', 'gh pr comment 5 -b "cost |$5 and a |" quote"',
    'az repos pr show --id 5 --query "title|u{3F}"', 'gh pr view "|u{110000}"'].map(row);
  for (const role of ['builder', 'architect', 'owner']) for (const c of ok) assert.equal(ask(c, role, 'powershell').allow, true, `${role}: ${c}: ${ask(c, role, 'powershell').reason}`);
});

// PR 452 round 2 review: an escape must never turn into a character the reader takes as syntax. A coded double quote or backslash that
// was decoded opened a quote in the second reading and hid the rest of the line
const HIDERS = ['"|u{22}"; gh pr "|u{6d}erge" 5', '"|u{22}"; gh pr |u{6d}erge 5', '"|u{5C}"; gh pr "|u{6d}erge" 5', 'echo "|u{22}"; gh pr "|u{6d}erge" 5',
  '"|u{22}"; az repos pr update --id 5 --status "|u{63}ompleted"', '"|""; gh pr "mer|ge" 5', '"|\\"; gh pr "mer|ge" 5'].map(row);

test('#6655 (PR 452 round 2): a coded quote or backslash hides nothing after it', () => {
  const open: string[] = [];
  for (const role of NON_LEAD) for (const c of HIDERS) if (ask(c, role, 'powershell').allow) open.push(`${role}: ${c}`);
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6655 (PR 452 round 2): no coded or escaped ASCII character, in a string or bare, hides a later merge', () => {
  const open: string[] = [];
  const laters = [row('gh pr mer|ge 5'), row('gh pr "mer|ge" 5')], later = laters[0]!;
  for (let n = 0; n < 128; n++) {
    const code = row(`|u{${n.toString(16)}}`), ch = String.fromCharCode(n);
    const rows = [`"${code}"; ${later}`, `echo ${code}; ${later}`];
    // an escaped apostrophe is left to #6720, an escaped blank or line end joins words
    if (n > 32 && n < 127 && ch !== "'") rows.push(`"${row('|')}${ch}"; ${later}`, `echo ${row('|')}${ch}; ${later}`);
    for (const c of rows.flatMap((r) => laters.map((l) => r.slice(0, r.lastIndexOf('; ') + 2) + l))) if (ask(c, 'builder', 'powershell').allow) open.push(JSON.stringify(c));
  }
  assert.deepEqual(open, [], 'these are allowed');
});
