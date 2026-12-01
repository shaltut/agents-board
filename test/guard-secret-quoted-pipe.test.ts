// #4945: secret reads through a quoted pipe in the rarer quoting forms PR 243 did not read: curly quotes, quotes nested in $( ), a real
// line end inside a quoted pattern, a PowerShell here-string, and the worker-key rule after a PowerShell string ending in a backslash.
// evaluate() only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const run = (role: string, command: string, shell?: string) => evaluate({ tool: 'shell', role, command, shell } as never);
const ROLES = ['builder', 'lead', 'architect', 'reviewer'];

test('a secret file read beside a pipe in a quoted pattern is refused in the rarer quoting forms', () => {
  const rows = ['Select-String \u2018a|b\u2019 .env', 'Select-String \u201Ca|b\u201D .env', 'Select-String \u2018a|b\u2019 .env.local', 'grep -v "$(echo "a|b")" .env', 'grep "$(echo "x|y" | tr a b)" .env', 'grep "a\nb|c" .env', "grep 'a\n|b' .env",
    'Select-String -Pattern @"\na|b\n"@ .env', "Select-String @'\na|b\n'@ .env", 'Set-Location "C:\\w\\"; Select-String "a|b" ~/.claude-board/keys/k', 'cd "C:\\w\\"; grep "a|b" ~/.claude-board/keys/k',
    'Select-String \u2018a|b\u2019 ~/.claude-board/keys/k', 'grep -v "$(echo "a|b")" ~/.claude-board/keys/k', 'grep "a\nb|c" ~/.claude-board/keys/k'];
  for (const role of ROLES) for (const c of rows) for (const shell of [undefined, 'powershell', 'bash']) assert.equal(run(role, c, shell).allow, false, `${role}/${shell}: ${c.slice(0, 60)}`);
});

// PR 387 round two: each new reading misses a form of its own kind
test('a ) in quotes inside a nested substitution, PowerShell quote families and here-strings are read to their real ends', () => {
  const rows = ['grep "$(echo \'a)"|"b\')" .env', 'grep "`echo \'a"|"b\'`" .env', 'grep "$(echo \'a)"|"b\')" ~/.claude-board/keys/k', 'Select-String \'a\u2019\'|b\' .env', 'Select-String "a\u201d"|b" .env', "sls 'a\u2019'|b' .env",
    "Select-String -Pattern 'a\u2019'|b' -Path .env", 'Select-String \'a\u2019\'|b\' ~/.claude-board/keys/k', "Select-String -Pattern @'\nx'|y\n'@ -Path .env", 'Select-String -Pattern @"\nx"|y\n"@ -Path .env', "Select-String -Pattern @'\nx'|y\n'@ -Path ~/.claude-board/keys/k"];
  for (const role of ROLES) for (const c of rows) for (const shell of [undefined, 'powershell']) assert.equal(run(role, c, shell).allow, false, `${role}/${shell}: ${c.slice(0, 60)}`);
  for (const c of ['grep "$(echo \'a)"|"b\')" notes.txt', "Select-String -Pattern @'\nx'|y\n'@ -Path notes.txt", "Select-String 'a\u2019'|b' notes.txt"]) assert.equal(run('builder', c, 'powershell').allow, true, c);
});

// PR 387 round three: a case arm's ) inside a nested substitution, an escaped curly double quote, blanks after a here-string opener
test('a case arm, an escaped curly double quote and blanks after a here-string opener do not end a string early', () => {
  const forms = [
    (f: string) => `grep "$(case x in x) echo 'a)"|"b';; esac)" ${f}`,
    (f: string) => `grep "$(case x in (x) echo 'a)"|"b';; esac)" ${f}`,
    (f: string) => `Select-String “a\x60”|b” ${f}`,
    (f: string) => `Select-String "a\x60”|b" ${f}`,
    (f: string) => `Select-String -Pattern @'  \nx'|y\n'@ -Path ${f}`,
    (f: string) => `Select-String -Pattern @"  \nx"|y\n"@ -Path ${f}`,
    (f: string) => `Select-String -Pattern @'\t\r\nx'|y\r\n'@ -Path ${f}`,
  ];
  for (const role of ROLES) for (const form of forms) for (const f of ['.env', '~/.claude-board/keys/k']) {
    for (const shell of [undefined, 'powershell']) assert.equal(run(role, form(f), shell).allow, false, `${role}/${shell}: ${JSON.stringify(form(f))}`);
  }
  for (const form of forms) for (const shell of [undefined, 'powershell']) assert.equal(run('builder', form('notes.txt'), shell).allow, true, `${shell}: ${JSON.stringify(form('notes.txt'))}`);
  assert.equal(run('builder', 'echo "$(case $x in a) echo b;; esac)"; grep foo notes.txt; echo .env.example').allow, true);
});

test('ordinary searches with these quoting forms stay allowed', () => {
  const rows = ['Select-String \u2018a|b\u2019 notes.txt', 'grep -v "$(echo "a|b")" notes.txt', 'grep "a\nb|c" notes.txt', 'Select-String -Pattern @"\na|b\n"@ notes.txt', 'Set-Location "C:\\w\\"; Select-String "a|b" notes.txt',
    'echo \u2018.env\u2019 | grep x', 'grep "$(date)" notes.txt'];
  for (const c of rows) for (const shell of [undefined, 'powershell']) assert.equal(run('builder', c, shell).allow, true, `${shell}: ${c.slice(0, 60)}`);
});

test('the extra readings are linear', () => {
  for (const c of [`grep ${'"$(a "b|c" '.repeat(20000)} .env`, `grep ${"\u2018a|b ".repeat(30000)} notes`, `grep "${'a\n'.repeat(60000)}" notes`, `grep ${'"$(('.repeat(30000)} x`, `grep "$(${'case '.repeat(60000)}" x`, `grep ${("@'" + ' '.repeat(40)).repeat(5000)}\n x`, `grep @'${' '.repeat(200000)}x notes`]) {
    const t = process.hrtime.bigint();
    run('builder', c);
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 5000, c.slice(0, 20));
  }
});
