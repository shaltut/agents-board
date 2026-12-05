// #6438: is a pull request's merge ref based on an old tip of its base branch? Pure: the branch lists and tips are given.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { staleBase } from '../cli/runner-job.ts';

const tips = new Map([['origin/main', 'm3'], ['origin/pr-head', 'h2'], ['origin/release', 'r1']]);

test('staleBase: the default branch holds the base but is ahead of it: stale, naming that branch and its tip', () => {
  assert.deepEqual(staleBase('m1', ['origin/main', 'origin/pr-head'], ['origin/pr-head'], tips, 'origin/main'), { branch: 'main', tip: 'm3' });
});

test('staleBase: a branch whose tip is the base makes it current; the PR head\'s own branch never counts as the base branch', () => {
  assert.equal(staleBase('m3', ['origin/main'], [], tips, 'origin/main'), null);
  assert.equal(staleBase('r1', ['origin/main', 'origin/release'], [], tips, 'origin/main'), null, 'a release branch is at that base');
  assert.equal(staleBase('h1', ['origin/pr-head'], ['origin/pr-head'], tips, 'origin/main'), null, 'only the head branch holds it');
  assert.equal(staleBase('m1', [], [], tips, 'origin/main'), null);
});

test('staleBase: the default branch is named when several hold the base, else the first by name; HEAD lines are ignored', () => {
  assert.deepEqual(staleBase('x', ['origin/release', 'origin/main'], [], tips, 'origin/main'), { branch: 'main', tip: 'm3' });
  assert.deepEqual(staleBase('x', ['origin/release', 'origin/main'], [], tips, null), { branch: 'main', tip: 'm3' });
  assert.deepEqual(staleBase('x', ['origin/HEAD -> origin/main', 'origin/main'], [], tips, 'origin/main'), { branch: 'main', tip: 'm3' });
});
