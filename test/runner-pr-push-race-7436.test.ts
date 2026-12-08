// #7436: the slot fetches origin's branches first and a PR's head (refs/pull/<n>/head) later. A push to the PR's branch in between
// left the new head on no branch the slot knew, and the job ended "not from a branch of this repo" though it was. When the head is on
// no branch, the branches are fetched once more and the head checked again; a fork's head (or a deleted branch's) is still refused,
// in the same words. PR jobs (mergeOnMain) and review jobs (reviewTarget) both. A local bare origin; the push comes from a git wrapper
// right before the pull ref's fetch.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reviewTarget } from '../cli/runner-job.ts';
import { mergeOnMain } from '../cli/runner-merge.ts';

const root = mkdtempSync(join(tmpdir(), 'cb-7436-'));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const work = join(root, 'work'), origin = join(root, 'origin.git');
mkdirSync(work);
const env = { ...process.env, GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@test.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@test.invalid' };
writeFileSync(env.GIT_CONFIG_GLOBAL, '');
const git = (...args: string[]) => execFileSync('git', args, { cwd: work, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
git('init', '-q', '--bare', '-b', 'main', origin);
git('init', '-q', '-b', 'main');
git('remote', 'add', 'origin', origin);
mkdirSync(join(work, '.claude', 'agents'), { recursive: true });
writeFileSync(join(work, '.claude', 'agents', 'rev.md'), '---\nname: rev\ndescription: reviews\n---\nReview the diff.\n');
writeFileSync(join(work, 'f.txt'), 'base\n');
git('add', '.'); git('commit', '-qm', 'base'); git('push', '-q', 'origin', 'main');
/** A new commit on branch b, pushed to the branch (unless fork) and to refs/pull/<n>/head. Its sha. */
const pushPr = (b: string, n: number, fork = false) => {
  git('checkout', '-q', '-B', b, 'main');
  writeFileSync(join(work, `${b}.txt`), `${Date.now()}-${Math.random()}\n`);
  git('add', '.'); git('commit', '-qm', `${b} ${n}`);
  if (!fork) git('push', '-q', '-f', 'origin', b);
  git('push', '-q', '-f', 'origin', `HEAD:refs/pull/${n}/head`);
  const sha = git('rev-parse', 'HEAD');
  git('checkout', '-q', 'main');
  return sha;
};
pushPr('pr7', 7);
pushPr('pr8', 8);

/** A slot clone with origin's branches as they are now, and a git that runs before[n]() just before the fetch of refs/pull/<n>/head. */
function slot(before: Record<number, () => void> = {}) {
  const dir = mkdtempSync(join(root, 'slot-'));
  execFileSync('git', ['clone', '-q', origin, dir], { env });
  const calls = { branches: 0 };
  const g = async (args: string[]) => {
    const pull = args.find((a) => /^\+refs\/pull\/\d+\/head:/.test(a));
    if (pull) before[Number(/\d+/.exec(pull)![0])]?.();
    if (args[0] === 'fetch' && args.some((a) => a.startsWith('+refs/heads/'))) calls.branches++;
    const r = spawnSync('git', args, { cwd: dir, env, encoding: 'utf8' });
    return { code: r.status, out: r.stdout, timedOut: false, startFailed: false, stopped: false };
  };
  return { g, calls };
}
const retry = { waits: [10, 10], log: () => {} };
const REVIEW = { agents: ['rev'], model: 'haiku', budgetUsd: 1, timeout: 60 };

test('#7436: a push to the PR branch between the branch fetch and the pull fetch: the PR job merges the new head', async () => {
  let pushed = '';
  const { g } = slot({ 7: () => { pushed = pushPr('pr7', 7); } });
  const t = await mergeOnMain(g, [7], new AbortController().signal, retry);
  assert.ok(t && !('error' in t), JSON.stringify(t));
  assert.equal(t.heads[0]!.sha, pushed, 'the head that was pushed in between');
});

test('#7436: a PR whose head is on no branch of origin (a fork) is still refused, after one more fetch of the branches', async () => {
  pushPr('fork9', 9, true);
  const { g, calls } = slot();
  const t = await mergeOnMain(g, [9], new AbortController().signal, retry);
  assert.ok(t && 'error' in t, JSON.stringify(t));
  assert.match(t.error, /PR #9 is not from a branch of this repo \(its head is on no branch of origin: a fork, or a deleted branch\)/);
  assert.equal(calls.branches, 1, 'the branches fetched once more, once');
});

test('#7436: a review job: a push in between is reviewed at the new head; a fork is still not reviewed', async () => {
  let pushed = '';
  const a = slot({ 8: () => { pushed = pushPr('pr8', 8); } });
  const r = await reviewTarget(a.g, new AbortController().signal, 8, 'rev', REVIEW, retry);
  assert.ok(r && !('error' in r), JSON.stringify(r));
  assert.equal(r.head, pushed);
  const b = slot();
  const f = await reviewTarget(b.g, new AbortController().signal, 9, 'rev', REVIEW, retry);
  assert.ok(f && 'error' in f, JSON.stringify(f));
  assert.match(f.error, /PR #9 is not from a branch of this repo/);
  assert.equal(b.calls.branches, 1);
});
