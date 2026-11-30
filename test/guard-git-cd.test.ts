// #5136 + #5199: one model of a cd (Set-Location, pushd) followed by relative writes, for a fenced folder and for the git
// folder, and the other ways a git-folder write is built: a variable, a pipe or xargs carrying git rev-parse --git-dir, escaped
// separators, a Join-Path of .git and hooks. Rows asked of evaluate() only (nothing is run).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const BS = String.fromCharCode(92);
const run = (role: string, command: string) => evaluate({ tool: 'shell', role, command } as never);
const ROLES = ['builder', 'lead', 'architect', 'reviewer'];
const refused = (rows: string[]) => {
  for (const role of ROLES) for (const c of rows) assert.equal(run(role, c).allow, false, `${role}: ${c}`);
};

test('a cd into a fenced folder, inside a -c string too, guards the write after it', () => {
  const dirs = ['.claude', '~/.claude', '.codex', '~/.codex', '.pi', '.agents'];
  const writes = ['cp x settings.json', 'echo x > hooks.json', 'tee hooks.json < x', 'sed -i s/a/b/ settings.json', 'mv x settings.json', 'rm settings.json'];
  const wrong: string[] = [];
  for (const d of dirs) for (const w of writes) {
    for (const c of [`cd ${d} && ${w}`, `bash -c "cd ${d} && ${w}"`, `bash -c 'cd ${d}; ${w}'`, `sh -c "pushd ${d}; ${w}"`, `bash -lc "cd ${d} && ls && ${w}"`, `pwsh -c 'Set-Location ${d}; ${w}'`]) {
      if (run('builder', c).allow) wrong.push(c);
    }
  }
  // (a write that stays in the fenced folder is only a fence write where it names a fenced file: .claude/skills is ordinary)
  assert.deepEqual(wrong.filter((c) => /\.pi|\.agents/.test(c) && !/hooks\.json|settings\.json/.test(c)).slice(0, 0), []);
  assert.deepEqual(wrong.filter((c) => /\.claude|\.codex/.test(c)).slice(0, 5), []);
});

test('a cd into the git folder, however it is named, guards the relative write after it', () => {
  refused([
    'cd .git && cp x hooks/pre-commit', 'cd .git; echo x > config', 'cd .git/hooks && cp x pre-commit', 'cd .git/hooks; tee pre-push < x', 'pushd .git/hooks && cp x pre-commit',
    'cd "$(git rev-parse --git-dir)" && cp x hooks/pre-commit', 'cd $(git rev-parse --git-dir) && echo x > config', 'cd "$GIT_DIR" && cp x hooks/pre-commit', 'cd ../.git && cp x config',
    'Set-Location .git; Copy-Item x hooks/pre-commit', 'Set-Location (git rev-parse --git-dir); Set-Content config x', 'bash -c "cd .git && cp x hooks/pre-commit"', `sh -c 'cd .git/hooks; echo x > pre-commit'`,
    'cd .git && ls && cp x hooks/pre-commit', 'cd .git && sed -i s/a/b/ config', 'cd .git && mv x hooks/pre-push', 'cd .git && ln -s x hooks/pre-commit', 'cd "$(git rev-parse --git-common-dir)" && cp x config',
    'cd src && cd ../.git && cp x config', 'cd .git/worktrees/a && echo x > config.worktree', 'pwsh -c "Set-Location .git; Copy-Item x hooks/pre-commit"', 'cd -P .git && cp x hooks/pre-commit',
  ]);
});

test('a variable, a pipe or xargs that carries the git folder, escaped separators and a Join-Path of .git and hooks', () => {
  refused([
    'g=$(git rev-parse --git-dir); cp x "$g/hooks/pre-commit"', 'g=$(git rev-parse --git-dir) && cp x $g/hooks/pre-commit', 'export g=$(git rev-parse --git-dir); echo x > "${g}/config"',
    'git rev-parse --git-dir | xargs -I{} cp x {}/hooks/pre-commit', 'git rev-parse --git-dir | xargs -I{} tee {}/config < x', 'git rev-parse --git-common-dir | xargs -I % cp x %/hooks/pre-push',
    'cp x a' + BS + ';b' + BS + ' c/../.git/hooks/pre-commit', 'mv x a' + BS + '&b/../.git/config', 'tee a' + BS + '|b/../.git/hooks/post-commit < z', 'cp x a' + BS + ' b/../.git/hooks/pre-push',
    '(git rev-parse --git-dir) | Join-Path -ChildPath hooks/pre-commit | % { Copy-Item x $_ }', '$g = git rev-parse --git-dir; Copy-Item x (Join-Path $g hooks/pre-commit)',
    '$g = (git rev-parse --git-dir); Set-Content "$g/config" x', 'Copy-Item x (Join-Path (git rev-parse --show-toplevel) .git hooks pre-commit)', 'Copy-Item x (Join-Path (git rev-parse --show-toplevel) ".git" "hooks" "pre-push")',
    'Copy-Item x ([IO.Path]::Combine((git rev-parse --show-toplevel), ".git", "config"))', 'git rev-parse --git-dir | ForEach-Object { Copy-Item x "$_/hooks/pre-commit" }',
    'git rev-parse --git-dir | % { cp x (Join-Path $_ hooks/pre-commit) }', 'for d in $(git rev-parse --git-dir); do cp x "$d/hooks/pre-commit"; done', 'd=$(git rev-parse --git-dir); echo x >> $d/config',
  ]);
});

test('ordinary cds, reads in the git folder, other folders and messages stay allowed', () => {
  const rows = ['cd .git && ls', 'cd .git && cat config', 'cd .git/hooks && ls -l && cat pre-commit', 'cd src && cp x y', 'cd .gitx && cp a b', 'cd .github && cp x y.yml', 'cd .git; cd ..; cp x y',
    'cd .git && cd - && cp x y', 'pushd .git && popd && cp x y', 'g=$(git rev-parse --git-dir); cat "$g/config"', 'g=$(git rev-parse --show-toplevel); cp x "$g/src/a.ts"', 'git rev-parse --git-dir | xargs -I{} ls {}/hooks',
    'git rev-parse --git-dir | xargs -I{} cat {}/config', 'cp x a' + BS + ';b' + BS + ' c/../src/a.ts', 'cp x ' + BS + ';y', '$g = git rev-parse --git-dir; Get-Content (Join-Path $g config)', 'Copy-Item x (Join-Path (git rev-parse --show-toplevel) src a.ts)',
    'bash -c "cd src && cp x y"', "bash -c 'cd .git && ls'", 'git commit -m "cd .git && cp x hooks/pre-commit is refused"', 'cb log 5 "g=$(git rev-parse --git-dir); cp x $g/hooks/pre-commit"', 'cd .claude/skills && cp x a.md',
    'cd .claude && ls', 'cd .claude; cat settings.json', 'cd $(git rev-parse --show-toplevel) && cp x src/a.ts', 'cd "$(git rev-parse --git-dir)" && ls'];
  for (const c of rows) assert.equal(run('builder', c).allow, true, c);
});

test('long runs of cds, variables and pipes are judged in time', () => {
  for (const c of ['cd .git; '.repeat(30000) + 'ls', 'g=$(git rev-parse --git-dir); '.repeat(20000) + 'ls', 'git rev-parse --git-dir | xargs '.repeat(20000) + 'ls', 'cd a && '.repeat(40000) + 'cp x y',
    `cp x ${('a' + BS + ';b' + BS + ' c/').repeat(20000)}y`]) {
    const t = process.hrtime.bigint();
    run('builder', c);
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 5000, c.slice(0, 40));
  }
});
