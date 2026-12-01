import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #4847: git's own subcommands are case-sensitive (git PUSH is "not a git command", checked in Git Bash on Windows with git 2.53),
// but git also runs an external git-<name> program, and on a case-insensitive file system (Windows, the Mac's default) git HTTP-PUSH
// runs git-http-push.exe (it printed http-push's usage). So the names of the externals that push are compared without regard to
// case. Only judged with evaluate(), never run.
const ask = (command: string, role = 'builder') => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
const run = (refused: string[], allowed: string[]) => {
  for (const role of ['builder', 'reviewer', 'lead']) {
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`), ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
  }
};

test('#4847: http-push in any case pushes past the branch rules, as the lowercase names do', () => {
  run([
    'git http-push origin feat/x', 'git HTTP-PUSH origin feat/x', 'git Http-Push origin feat/x', 'git hTTp-pUsh --all https://x/y.git', 'git HTTP-PUSH --all https://x/y.git',
    'git -C x HTTP-PUSH origin x', 'git -C x -c core.x=y HTTP-PUSH origin x', 'git --no-pager Http-Push origin x',
    'sudo git HTTP-PUSH origin x', 'echo git HTTP-PUSH origin x', 'env A=1 git HTTP-PUSH origin x', 'x=$(git HTTP-PUSH origin x)', 'cd y && git HTTP-PUSH origin x', 'git HTTP-PUSH', 'git http-push',
  ], [
    // git's own names stay case-sensitive, and ordinary pushes and words are unchanged
    'git status', 'git log --oneline', 'git log --oneline HTTP-PUSH', 'cb log 1 "git HTTP-PUSH is refused"',
    'ls HTTP-PUSH', 'grep -rn HTTP-PUSH src',
  ]);
});

test('#4847: ordinary pushes and commits that name http-push as text are unchanged', () => {
  for (const role of ['builder', 'lead']) {
    for (const c of ['git push origin feat/x', 'git commit -m "http-push"', 'git commit -m "HTTP-PUSH is refused"']) assert.equal(ask(c, role).allow, true, role + ': ' + c);
  }
});

test('#4847: the externals that push are read in linear time, in any case', () => {
  const cases: [string, (k: number) => string][] = [
    ['http-push words', (k) => 'git HTTP-PUSH '.repeat(2000 * k) + 'x'], ['git words then http-push', (k) => 'git -C x '.repeat(5000 * k) + 'Http-Push origin x'],
    ['mixed case names', (k) => 'git hTtP-PuSh a; '.repeat(3000 * k)], ['long argument', (k) => 'git HTTP-PUSH ' + 'a'.repeat(100000 * k)],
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
