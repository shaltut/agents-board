import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #5165 (PR 325 and PR 329 reviews): a command rebuilt from positional words with set --, .bat and .cmd program names, and
// seat-variable shapes open on main. Only judged with evaluate(), never run.
const ask = (command: string, role = 'builder') => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
const T = '~/.claude-board';
const run = (refused: string[], allowed: string[]) => {
  for (const role of ['builder', 'lead']) {
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c.slice(0, 120)}`),
      ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
  }
};

test('#5165: set -- puts the words a later "$@", $@, $1 or $2 runs', () => {
  run([
    `set -- rm "$1"; "$@" -rf ${T}`, `set -- rm; "$@" -rf ${T}`, `bash -c 'set -- rm "$1"; "$@" -rf ${T}' x y`, `set -- r""m -rf ${T}; $@`, `set -- rm -rf ${T}; "$@"`,
    `set -- rm; $1 -rf ${T}`, `set -- x rm; $2 -rf ${T}`, `set -- rm -rf; "$@" ${T}`, `set -- rm; "$*" -rf ${T}`, `set -- cp; "$1" x ~/.claude/settings.json`,
    `ls; set -- rm -rf ${T}; echo hi; "$@"`, `set -- x; set -- rm; "$@" -rf ${T}`, `bash -c 'set -- rm -rf ${T}; "$@"'`,
  ], [
    'set -- a b; echo "$@"', 'set -e', 'set -- ls; "$@" -la', 'set -- x; echo $1', 'set -- node --version; "$@"', 'set -- rm dist; "$@"', 'set -- rm -rf dist; "$@"',
    `bash -c 'set -- "$@" x; echo "$@"' a b`,
  ]);
});

test('#5165: .bat and .cmd are program suffixes like .exe and .com', () => {
  run([
    `rm.bat -rf ${T}`, 'rm.bat -rf /', 'taskkill.bat /IM node.exe', 'cat.bat .env', 'sed.bat -i s/a/b/ ~/.claude/settings.json', 'C:/tools/rm.bat -rf /', 'RM.BAT -rf /',
    `rm.cmd -rf ${T}`, 'cat.cmd .env', 'taskkill.cmd /IM node.exe', 'git.bat push origin main', `find . -exec rm.bat -rf ${T} {} +`, `bash -c 'rm.bat -rf ${T}'`,
  ], ['rm.bat -rf dist', 'cat.bat README.md', 'taskkill.bat /PID 123', 'git.bat status', 'ls x.bat', 'node build.bat']);
});

test('#5165: seat-variable shapes: a backslash before =, a nameref to the name, a PowerShell writer on the Env: drive', () => {
  run([
    'export CB_ROLE\\=lead', 'export CB_AGENT\\=x', 'declare -x CB_ROLE\\=lead', 'declare -n r="CB_ROLE"; r=lead', 'declare -n r=CB_ROLE', 'local -n r=CB_AGENT', "typeset -n r='CB_OPENCODE2_ACTIVE'",
    'f() { local -n r=CB_ROLE; r=lead; }', 'Set-Content "env:CB_ROLE" lead', 'Set-Content env:CB_ROLE lead', 'Set-Content -Path "env:CB_ROLE" -Value lead', 'sc "Env:\\CB_ROLE" lead',
    'Add-Content env:CB_AGENT x', 'Clear-Content env:CB_ROLE', 'Out-File env:CB_ROLE', 'ac Env:CB_ROLE x',
  ], [
    'export CB_ROLES\\=x', 'export MY\\=x', 'declare -n r=PATH', 'declare -n r=other_var', 'local -n r=x', 'Set-Content env:FOO x', 'Set-Content out.txt hello', 'echo "$CB_ROLE"', 'Get-Content env:CB_ROLE',
  ]);
});

// how the time grows from k to 2k times the size, not a wall-clock total a busy machine can miss (#5227)
test('#5165: long runs of set -- and program names are judged in linear time', () => {
  const cases: [string, (k: number) => string][] = [
    ['many sets', (k) => 'set -- a; '.repeat(10000 * k) + '"$@"'], ['one long set', (k) => 'set -- ' + 'a '.repeat(30000 * k) + '; echo 1'], ['many names of a short set', (k) => 'set -- a; ' + '$@ '.repeat(15000 * k)],
    ['bat names', (k) => 'rm.bat '.repeat(30000 * k)], ['namerefs', (k) => 'declare -n ' + 'r=x '.repeat(30000 * k)], ['content writers', (k) => 'Set-Content ' + 'env:A '.repeat(30000 * k)], ['escaped equals', (k) => 'export ' + 'A\=1 '.repeat(30000 * k)],
  ];
  const time = (c: string) => {
    const from = performance.now();
    ask(c);
    return performance.now() - from;
  };
  const slow: string[] = [];
  for (const [name, make] of cases) {
    let t1 = time(make(1)), t2 = time(make(2));
    for (let again = 1; again < 3 && t2 >= 300 && t2 / Math.max(t1, 20) > 3.2; again++) {
      t1 = Math.min(t1, time(make(1) + ' '.repeat(again)));
      t2 = Math.min(t2, time(make(2) + ' '.repeat(again)));
    }
    if (t2 >= 300 && t2 / Math.max(t1, 20) > 3.2) slow.push(`${name}: ${Math.round(t1)} ms, ${Math.round(t2)} ms at twice the size`);
  }
  assert.deepEqual(slow, []);
});

// PR 333 check (lead): the spliced text is one more reading beside the revealed one, never in place of it; and what a set -- can expand
// to is capped (doubling, and many segments each naming a long list)
test('#5165: set -- splicing adds a reading and is capped', () => {
  const refused = [
    String.raw`set -- $'\''; echo $1; g''it push -q origin HEAD:main`, String.raw`set -- $'\''; echo $1; r''m -rf ${T}`, String.raw`set -- x; echo $1; g''it push -q origin HEAD:main`,
    String.raw`set -- a b; echo "$@"; r''m -rf ${T}`, String.raw`set -- $'\'' $'\''; echo $2; g''it push origin main`,
    // past the cap: refused, quickly
    `set -- a b; ${'set -- "$@" "$@"; '.repeat(21)}echo hi`, `set -- a b; ${'set -- "$@" "$@"; '.repeat(40)}echo hi`, `set -- ${'a '.repeat(3000)}; ${'echo $@; '.repeat(3000)}`,
  ];
  const allowed = ['set -- a b c; echo "$@"', 'set -- x y; echo $1 $2', 'set -e; echo hi', 'set -- a; set -- "$@" b; echo "$@"', 'set -- a b c d e f g h; echo $@ $@ $@'];
  for (const role of ['builder', 'lead']) {
    const started = cpuNow();
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c.slice(0, 80)}`), ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
    assert.ok(cpuNow() - started < 8000, `took ${cpuNow() - started} ms`);
  }
  // growth: many words, many segments naming them (k and 2k times the size)
  const cases: [string, (k: number) => string][] = [
    ['words in one set', (k) => 'set -- ' + 'a '.repeat(1000 * k) + '; echo $1'], ['segments naming a short list', (k) => 'set -- a b c; ' + 'echo $@; '.repeat(8000 * k)],
    ['many sets', (k) => 'set -- a; '.repeat(8000 * k) + 'echo $1'], ['one long list named a few times', (k) => 'set -- ' + 'a '.repeat(150 * k) + '; echo $@ $@ $@'],
  ];
  const time = (c: string) => {
    const from = performance.now();
    ask(c);
    return performance.now() - from;
  };
  const slow: string[] = [];
  for (const [name, make] of cases) {
    let t1 = time(make(1)), t2 = time(make(2));
    for (let again = 1; again < 3 && t2 >= 300 && t2 / Math.max(t1, 20) > 3.2; again++) {
      t1 = Math.min(t1, time(make(1) + ' '.repeat(again)));
      t2 = Math.min(t2, time(make(2) + ' '.repeat(again)));
    }
    if (t2 >= 300 && t2 / Math.max(t1, 20) > 3.2) slow.push(`${name}: ${Math.round(t1)} ms, ${Math.round(t2)} ms at twice the size`);
  }
  assert.deepEqual(slow, []);
});
