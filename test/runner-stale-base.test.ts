// #6430, #6438: the default branch the superseded check reads (originBranches). The stale-base check of #6438 went with GitHub's merge
// ref (#6652: a PR job is built on the current main by the runner, so its base is never stale). Pure: git's answers are given.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { originBranches } from '../cli/runner-job.ts';

test('originBranches: the default branch is main, then master, never the slot clone\'s origin/HEAD (a job can repoint that symref)', async () => {
  const asked: string[] = [];
  const git = (heads: string) => async (args: string[]) => {
    asked.push(args.join(' '));
    if (args[0] === 'for-each-ref') return { code: 0, out: heads };
    if (args[0] === 'symbolic-ref') return { code: 0, out: 'origin/evil\n' }; // what a job could leave behind
    return { code: 1, out: '' };
  };
  assert.equal((await originBranches(git('m3 main\ne1 evil\nr1 master\nm3 HEAD\n')))?.dflt, 'main');
  assert.equal((await originBranches(git('e1 evil\nr1 master\n')))?.dflt, 'master');
  assert.equal((await originBranches(git('e1 evil\n')))?.dflt, null);
  assert.ok(!asked.some((a) => a.startsWith('symbolic-ref')), 'origin/HEAD is not read');
});
