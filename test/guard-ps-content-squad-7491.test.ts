// #7491: Add-Content and Set-Content were read as makers of an alias for cb whenever the text held a word cb (a single-quoted note
// naming cb squad up, an SQL text with table_schema='cb') and the command also named squad, trust or a $ variable. The content
// cmdlets write their text to a file: no alias, nothing runs cb. A write to the alias: or function: drive stays refused (the
// drive rule), and the item, copy and move cmdlets still make a copy or name that runs cb.
// Pure: each string is only asked of the guard, never run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ROLES = ['builder', 'reviewer', 'qa', 'lead'];
const ask = (command: string, role: string, shell: 'bash' | 'powershell') =>
  evaluate({ tool: 'shell', command, role, shell, psTool: shell === 'powershell', freshShell: true, protectedBranches: ['main'], cwd: '/tmp/w', hosts: [] }) as { allow: boolean; reason?: string };
const sql = "begin transaction read only; select table_name from information_schema.tables where table_schema='cb' order by 1; rollback;";

test('#7491: Add-Content and Set-Content with text that names cb squad or cb are data in every role', () => {
  const rows = [
    "Add-Content notes.txt 'Do not run cb squad up without the owner.'",
    "Add-Content -Path n.txt -Value 'Do not run cb squad up'",
    "ac n.txt 'cb squad up'",
    "sc n.txt 'cb squad up'",
    "Set-Content n.txt 'cb squad up' -Encoding utf8",
    "Add-Content notes.md 'Do not run cb squad up here, it starts the seats.'",
    `$sp='/tmp/w'\nSet-Content "$sp\\q1.sql" "${sql}"`,
    `$sp='/tmp/w'\nAdd-Content "$sp\\q1.sql" "${sql}"`,
    `Set-Content q.sql "${sql}"`,
  ];
  const refused: string[] = [];
  for (const role of ROLES) for (const c of rows) if (!ask(c, role, 'powershell').allow) refused.push(`${role}: ${c.slice(0, 70)}`);
  assert.deepEqual(refused, []);
});

test('#7491: a write to the alias: or function: drive, an alias, copy or move that makes cb run under another name, and a text naming both squad and trust stay refused', () => {
  const rows = [
    'Set-Item Alias:g cb; g squad trust',
    'Set-Content Alias:g cb',
    'Add-Content -Path Alias:g -Value cb',
    'New-Item -Path Alias:g -Value cb',
    'Set-Content -Path function:g -Value "cb squad trust"',
    'Copy-Item $HOME/bin/cb /tmp/g; /tmp/g squad trust',
    'New-Alias g cb; g squad trust',
    'Set-Alias g cb; g squad trust',
    "Set-Content g.ps1 'cb squad trust'; ./g.ps1",
    "Add-Content g.ps1 'cb squad trust'; pwsh g.ps1",
    "Set-Content g.ps1 'cb squad tr`ust'; pwsh g.ps1",
    "Set-Content g.ps1 'cb sq''uad trust'",
    // R2 on PR 851: the word trust built after the file is written, and the file run in the same command
    "Set-Content s.ps1 'cb squad $t'; $t=[char]116+'rust'; . ./s.ps1",
    "Add-Content s.ps1 'cb squad $t'; $t=[char]116+'rust'; . ./s.ps1",
    "$t=('t','rust') -join ''; Set-Content s.ps1 \"cb squad $t\"; . ./s.ps1",
    "$a='squ'+'ad'; Set-Content s.ps1 \"cb $a trust\"; pwsh s.ps1",
    "$t='tr'+'ust'; sc s.ps1 \"cb squad $t\"\n& ./s.ps1",
    "Set-Content s.ps1 'cb squad $env:X'",
    "Set-Content s.ps1 'cb squad up'; pwsh -File s.ps1",
    "Add-Content s.ps1 'cb squad up'; iex (Get-Content s.ps1 -Raw)",
  ];
  const open: string[] = [];
  for (const role of ROLES) for (const c of rows) if (ask(c, role, 'powershell').allow) open.push(`${role}: ${c.slice(0, 70)}`);
  assert.deepEqual(open, []);
  const copy = ['builder', 'lead'].filter((role) => ask('cp /usr/bin/cb /tmp/g; /tmp/g squad trust', role, 'bash').allow);
  assert.deepEqual(copy, []);
});

// R2 on PR 851: the filled-word test read the rest of the line from every squad: 40000 of them took seconds. One pass per statement
test('#7491: a text of many squad words is read in linear time', () => {
  const t0 = Date.now();
  const allowed = ask("Set-Content notes.md 'cb " + 'squad '.repeat(40000) + "'", 'builder', 'powershell').allow;
  const refused = ask("Set-Content notes.md 'cb " + 'squad '.repeat(40000) + "$t'", 'builder', 'powershell').allow;
  assert.equal(allowed, true);
  assert.equal(refused, false);
  assert.ok(Date.now() - t0 < 2000, 'took ' + (Date.now() - t0) + ' ms');
});

// R2 on PR 851: the skip's tests ran per writer, each over the whole command: 8000 statements took 7.7 s (117 ms on main)
test('#7491: many content statements are read in linear time', () => {
  const t0 = Date.now();
  const many = Array.from({ length: 8000 }, () => 'sc n.md "cb squad up"').join('; ');
  assert.equal(ask(many, 'builder', 'powershell').allow, true);
  assert.equal(ask(many + '; . ./n.ps1', 'builder', 'powershell').allow, false);
  assert.ok(Date.now() - t0 < 3000, 'took ' + (Date.now() - t0) + ' ms');
});
