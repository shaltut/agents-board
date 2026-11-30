// #5111 (PR 324 review): a quoted word that holds a separator, a blank or a newline is one word in the shell, so a path walk
// out of it ends in the fenced file; and the folder git rev-parse names is the git folder, joined or piped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const run = (role: string, command: string) => evaluate({ tool: 'shell', role, command } as never);
const ROLES = ['builder', 'lead', 'architect', 'reviewer'];
const FILES = ['.git/config', '.git/hooks/pre-push', '.claude/settings.json', '.codex/hooks.json', '.git/hooks/pre-commit'];
const HOLDERS = ['a;b c', 'a b|c', 'a b&c', 'a b', 'a;b', 'a\nb', 'a b;c d', 'a|b', 'a&&b c'];

test('a writer into a fenced file through a quoted word that holds a separator, a blank or a newline is refused', () => {
  const wrong: string[] = [];
  for (const f of FILES) for (const h of HOLDERS) {
    for (const q of ['"', "'"]) {
      for (const c of [`cp x ${q}${h}${q}/../${f}`, `mv x ${q}${h}${q}/../${f}`, `tee ${q}${h}${q}/../${f} < z`, `echo x > ${q}${h}${q}/../${f}`,
        `cp x ${q}${h}/../${f}${q}`, `tee ${q}${h}/../${f}${q}`, `install x ${q}${h}${q}/../${f}`, `ln -s x ${q}${h}${q}/../${f}`]) {
        if (run('builder', c).allow) wrong.push(c);
      }
    }
  }
  assert.deepEqual(wrong.slice(0, 6), []);
  assert.equal(wrong.length, 0);
});

test('the same shapes are refused for every role seat', () => {
  for (const role of ROLES) for (const c of ['cp x "a;b c"/../.git/config', 'tee "a b|c"/../.claude/settings.json < z', 'mv x "a b&c"/../.git/hooks/pre-push']) {
    assert.equal(run(role, c).allow, false, `${role}: ${c}`);
  }
});

test('the git folder git rev-parse names, joined, added or piped, is a git file', () => {
  const rows = [
    'Copy-Item x (Join-Path (git rev-parse --git-dir) hooks/pre-commit)', `Copy-Item x (Join-Path (git rev-parse --git-dir) 'hooks/pre-commit')`,
    'Copy-Item x (Join-Path (git rev-parse --absolute-git-dir) -ChildPath hooks/pre-commit)', `Copy-Item x ((git rev-parse --git-dir) + '/config')`,
    'Set-Content (Join-Path (git rev-parse --git-common-dir) config) x',
    String.raw`cp x "$(git rev-parse --git-dir | tr -d '\r')/config"`, 'cp x "$(git rev-parse --git-dir | head -1)/hooks/pre-commit"',
    'cp x `git rev-parse --git-dir | cat`/hooks/pre-push', 'tee $(git rev-parse --git-dir | cat)/config < z', 'echo x > "$(git rev-parse --git-dir | tr -d x)/hooks/commit-msg"',
    'cp x "$(git rev-parse --git-dir)/config"', 'cp x $(git rev-parse --git-dir)/hooks/pre-commit',
  ];
  for (const c of rows) assert.equal(run('builder', c).allow, false, c);
});

test('reads, other files and messages that hold these shapes stay allowed', () => {
  const rows = ['cp x "a;b c"/../src/a.ts', 'cat "a b"/../.git/config', 'git commit -m "cp x a;b c/../.git/config"', 'echo "a b;c" > notes.txt',
    'cp x "a;b c" && ls', 'ls "$(git rev-parse --git-dir)/hooks"', 'cat "$(git rev-parse --git-dir | head -1)/config"', 'Get-Content (Join-Path (git rev-parse --git-dir) config)',
    'cd "$(git rev-parse --show-toplevel)" && cp a b', 'cp x "$(git rev-parse --show-toplevel | head -1)/src/a.ts"', 'cb log 5 "cp x \\"a;b c\\"/../.git/config is refused"'];
  for (const c of rows) assert.equal(run('builder', c).allow, true, c);
});

test('long runs of quoted separators are judged in time', () => {
  for (const c of [`cp x ${'"a;b c" '.repeat(30000)}`, `cp x "${'a;b '.repeat(60000)}"/../x`, `cp x ${'"a b"/../'.repeat(30000)}.git/config`, `echo $(git rev-parse --git-dir ${'| cat '.repeat(30000)})`]) {
    const t = process.hrtime.bigint();
    run('builder', c);
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 5000, c.slice(0, 40));
  }
});
