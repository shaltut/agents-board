// #4849: a command fed to a shell on its stdin (printf '...' | bash, bash <<< '...') is judged by every rule a typed command
// gets (danger, protected push, role rules, an unplaceable redirect), not a subset; a payload the guard cannot read refuses.
// Pure: evaluate() only; every command here is asked of the guard, never run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string | null = 'builder') => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] }) as { allow: boolean; kind?: string; reason?: string };
const refused = (rows: string[], role: string, why: RegExp) => {
  for (const c of rows) {
    const v = ask(c, role);
    assert.equal(v.allow, false, `${role} must be refused: ${c}`);
    assert.match(v.reason ?? '', why, c);
  }
};
const passes = (rows: string[], role = 'builder') => {
  for (const c of rows) assert.deepEqual(ask(c, role), { allow: true }, `${role} must pass: ${c}`);
};

test('a push to a protected branch handed to a shell is refused, however it is fed', () => {
  refused([
    String.raw`printf 'git push origin main\n' | bash`,
    String.raw`printf 'git push origin main\n' | sh`,
    "echo 'git push origin main' | sh",
    "bash <<< 'git push origin main'",
    String.raw`printf '%s\n' 'git push origin main' | bash`,
    String.raw`printf 'cd x\ngit push origin main\n' | bash`,
    String.raw`echo 'true' | tee /dev/null | printf 'git push origin main\n' | zsh`,
  ], 'builder', /protected branch main/);
});

test('a reviewer\'s git rules apply to what is handed to a shell', () => {
  refused([
    "bash <<< 'git commit -m x'",
    "bash <<< 'git push origin feat/x'",
    "echo 'git commit -m x' | bash",
    String.raw`printf 'git commit -m x\n' | bash`,
    String.raw`printf 'git push origin feat/x\n' | sh`,
  ], 'reviewer', /reviewer session reads and reports/);
});

test('a redirect handed to a shell whose target cannot be placed refuses, as a typed one does', () => {
  refused([
    String.raw`printf 'echo hi > "x\n' | bash`,
    `echo 'echo hi > "x' | bash`,
    `bash <<< 'echo hi > "x'`,
  ], 'builder', /cannot find where a redirect's target ends/);
});

test('a payload nested too deep to read refuses', () => {
  const nest = (n: number): string => (n === 0 ? 'git push origin main' : `echo ${JSON.stringify(nest(n - 1))} | sh`);
  assert.equal(ask(nest(1)).allow, false);
  assert.equal(ask(nest(6)).allow, false, 'deep nesting is refused, never passed');
});

test('ordinary pipes and shells that read their input as data stay allowed', () => {
  passes([
    'echo ls | bash',
    "echo hi | cat",
    "git log | bash -c 'cat'",
    "echo x | sh -c 'wc -l'",
    "printf '%s\n' a b | xargs -n1 echo",
    'echo hi | tee out.txt',
    "cat notes.txt | grep git",
    "bash <<< 'ls -la'",
    String.raw`printf 'ls\npwd\n' | bash`,
    "echo 'git status' | bash",
  ]);
  passes(["echo 'git status' | bash", "bash <<< 'git log --oneline'", "printf 'git diff' | sh"], 'reviewer');
});

test('the payload walk stays linear on a long pipeline and a long payload', () => {
  const t0 = Date.now();
  ask(`${"echo 'ls' | ".repeat(2000)}bash`);
  ask(`printf '${'ls\n'.repeat(20000)}' | bash`);
  ask(`bash <<< '${'ls; '.repeat(20000)}'`);
  assert.ok(Date.now() - t0 < 8000, `took ${Date.now() - t0} ms`);
});
