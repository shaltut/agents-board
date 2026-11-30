// #5137: the edit-tool fence covers the git folder (.git/config, hooks, a worktree's .git file), like the shell write rule
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const edit = (role: string | null, p: string) => evaluate({ tool: 'edit', role, paths: [p] } as never);

test('an edit of the git folder or a .git file is blocked for every role seat', () => {
  for (const role of ['builder', 'lead']) {
    for (const p of ['.git/config', '.git/hooks/pre-commit', '.git', '.git/worktrees/x/config.worktree', String.raw`C:\w\t1\.git`,
      String.raw`C:\repo\.git\hooks\post-checkout`, '/r/.git/modules/m/config', 'a/./.git/config', 'a/b/../.git/config', '.GIT/config',
      '.git./config', '.git::$DATA', 'GIT~1/config', '../x/.git/info/attributes']) {
      assert.equal(edit(role, p).allow, false, `${role} ${p}`);
    }
  }
});

test('similar names stay ordinary work, and a hand-started session keeps the base rules', () => {
  for (const p of ['.gitignore', '.github/workflows/a.yml', 'src/git/a.ts', 'my.git/x', 'x.gitattributes', 'docs/.gitkeep']) {
    assert.equal(edit('builder', p).allow, true, p);
  }
  assert.equal(edit(null, '.git/config').allow, true);
});

const sh = (role: string | null, command: string) => evaluate({ tool: 'shell', role, command } as never);

test('#5138: core.hooksPath for one git call or in the environment is refused for a role seat', () => {
  for (const role of ['builder', 'lead', 'reviewer']) {
    for (const c of ['git -c core.hooksPath=/tmp/h commit -m x', 'git -c core.hookspath=hooks status', 'git -c CORE.HOOKSPATH=false commit -m x',
      'git --config-env=core.hooksPath=HP commit -m x', 'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/tmp/h git commit -m x',
      'git commit -c core.hooksPath=/tmp/h -m x'.replace('commit -c', '-c').replace('-m x', 'commit -m x')]) {
      assert.equal(sh(role, c).allow, false, `${role}: ${c}`);
    }
  }
});

test('#5138: other -c settings, an empty hooksPath and a hand-started session stay allowed', () => {
  assert.equal(sh('builder', 'git -c user.name=a commit -m x').allow, true);
  assert.equal(sh('builder', 'git -c core.hooksPath= commit -m x').allow, true);
  assert.equal(sh('builder', 'git commit -m "core.hooksPath docs"').allow, true);
  assert.equal(sh(null, 'git -c core.hooksPath=/tmp/h commit -m x').allow, true);
});
