// #6438: is a pull request's merge ref based on an old tip of its base branch? Pure: the branch lists (by name, as originBranches and
// the runner's for-each-ref read them) and tips are given.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { originBranches, staleBase } from '../cli/runner-job.ts';

const tips = new Map([['main', 'm3'], ['pr-head', 'h2'], ['release', 'r1'], ['fix/x', 'm1']]);

test('staleBase: the default branch holds the base but is ahead of it: stale, naming that branch and its tip', () => {
  assert.deepEqual(staleBase('m1', ['main', 'pr-head'], ['pr-head'], tips, 'main'), { branch: 'main', tip: 'm3' });
});

test('staleBase: the default branch at the base makes it current; nothing held, or only the head\'s own branch, is current', () => {
  assert.equal(staleBase('m3', ['main'], [], tips, 'main'), null);
  assert.equal(staleBase('h1', ['pr-head'], ['pr-head'], tips, 'main'), null, 'only the head branch holds it');
  assert.equal(staleBase('m1', [], [], tips, 'main'), null);
});

test('staleBase: a branch left at the old base, or a release branch, never makes a stale ref current while the default branch holds the base', () => {
  // fix/x was merged by fast-forward and left at m1; main moved on to m3: the merge ref's base m1 is stale
  assert.deepEqual(staleBase('m1', ['fix/x', 'main'], [], tips, 'main'), { branch: 'main', tip: 'm3' });
  assert.deepEqual(staleBase('r1', ['main', 'release'], [], tips, 'main'), { branch: 'main', tip: 'm3' }, 'a release branch at that base is no proof');
});

test('staleBase: a default branch that already holds the head (a merged PR) is still the one judged, not another branch', () => {
  assert.deepEqual(staleBase('m1', ['main', 'release'], ['main'], tips, 'main'), { branch: 'main', tip: 'm3' });
  assert.deepEqual(staleBase('m1', ['fix/x', 'main', 'release'], ['main', 'release'], tips, 'main'), { branch: 'main', tip: 'm3' });
});

test('staleBase: only when the default branch does not hold the base are the other branches read (the head\'s own never), the first by name', () => {
  assert.equal(staleBase('r1', ['release'], [], tips, 'main'), null, 'a branch whose tip is the base');
  assert.equal(staleBase('r1', ['release', 'fix/x'], [], new Map([['release', 'r1'], ['fix/x', 'r9']]), 'main'), null, 'one of them is at it');
  assert.deepEqual(staleBase('r0', ['release', 'pr-head'], ['pr-head'], tips, 'main'), { branch: 'release', tip: 'r1' });
  assert.deepEqual(staleBase('x', ['release', 'fix/x'], [], tips, null), { branch: 'fix/x', tip: 'm1' }, 'no default branch known: the first by name');
  assert.equal(staleBase('x', ['HEAD'], [], tips, 'main'), null, 'a HEAD name is not a branch');
});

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