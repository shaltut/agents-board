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
