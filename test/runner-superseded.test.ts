// #6430: a runner that claims a job whose sha no origin branch holds as its tip any more (the branch moved on) asks the board to end it
// (cb.job_supersede) and runs nothing when the board says a newer job covers it; else it runs. Real runJob against a local origin, the
// board's answer given by a stand-in: no board, database or Docker.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { runJob, supersededBy } from '../cli/runner-job.ts';
import { loadConfig } from '../cli/recipes.ts';

const tempRoot = resolve(tmpdir());
const root = mkdtempSync(join(tempRoot, 'cb-sup-'));
after(() => {
  assert.equal(dirname(resolve(root)), tempRoot);
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});
const work = join(root, 'work'), origin = join(root, 'origin.git'), home = join(root, 'home');
mkdirSync(work);
const env = { ...process.env, GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@test.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@test.invalid' };
writeFileSync(env.GIT_CONFIG_GLOBAL, '');
const git = (...args: string[]) => execFileSync('git', args, { cwd: work, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
git('init', '-q', '--bare', '-b', 'main', origin);
git('init', '-q', '-b', 'main');
git('remote', 'add', 'origin', origin);
writeFileSync(join(work, 'lock.txt'), 'v1');
writeFileSync(join(work, 'ok.mjs'), "console.log('ℹ pass 1'); console.log('ℹ fail 0');\n");
git('add', '.');
git('commit', '-qm', 'base');
git('push', '-q', 'origin', 'main');
const commit = (name: string) => { writeFileSync(join(work, `${name}.txt`), name); git('add', '.'); git('commit', '-qm', name); return git('rev-parse', 'HEAD'); };
const base0 = git('rev-parse', 'HEAD');

// feat: a1 then a2 (a1 is superseded once a2 is pushed); other holds b1 only; aaa-feat grew from base0 (a name that sorts before main)
git('checkout', '-q', '-b', 'feat');
const a1 = commit('a1');
git('push', '-q', 'origin', 'feat');
git('checkout', '-q', '-b', 'other', 'main');
const b1 = commit('b1');
git('push', '-q', 'origin', 'other');
git('checkout', '-q', '-b', 'aaa-feat', 'main');
const c1 = commit('c1');
git('push', '-q', 'origin', 'aaa-feat');
git('checkout', '-q', 'feat');
const a2 = commit('a2');
git('push', '-q', 'origin', 'feat');
git('checkout', '-q', 'main');
const mainTip = commit('m2');
git('push', '-q', 'origin', 'main');
// a pull request as GitHub keeps it, whose head branch moves on after the merge ref was made
git('checkout', '-q', '-b', 'pr5-head', 'main');
const h0 = commit('h0'); // the PR head when the job was queued
const h1 = commit('h1'); // the head the merge ref holds
git('push', '-q', 'origin', 'HEAD:refs/heads/pr5');
git('checkout', '-q', '-b', 'pr5-merge', 'main');
git('merge', '-q', '--no-ff', '-m', 'merge 5', 'pr5-head');
const mergeSha = git('rev-parse', 'HEAD');
git('push', '-q', 'origin', 'HEAD:refs/pull/5/merge');
git('checkout', '-q', 'pr5-head');
const h2 = commit('h2');
git('push', '-q', 'origin', 'HEAD:refs/heads/pr5', 'HEAD:refs/pull/5/head'); // #6652: the runner merges the PR head itself
git('checkout', '-q', 'main');

let seq = 0;
async function runAt(sha: string, answer: 'superseded' | 'run' | 'gone' | null, pr: number | null = null, recorded: string[][] = [], reuse?: string) {
  const id = ++seq, project = reuse ?? `sup-${id}`;
  const cfg = loadConfig(JSON.stringify({ slots: 1, log: { host: '127.0.0.1', port: 1, peers: [] }, projects: {
    [project]: { base: join(root, 'slots'), git: origin, lockfile: 'lock.txt', install: ['node', '-e', 'void 0'], installTimeout: 60,
      recipes: { t: { steps: [['node', 'ok.mjs']], timeout: 60 } } },
  } }));
  const asked: [string, string][] = [];
  const supersede = answer === null ? undefined : async (branch: string, tip: string) => { asked.push([branch, tip]); return answer; };
  const recordMerge = async (base: string, head: string) => { recorded.push([base, head]); };
  const result = await runJob({ id, project, recipe: 't', sha, params: {}, pr }, { cfg, home, slot: 1, stop: new AbortController().signal, supersede, recordMerge });
  return { result: result!, asked, log: readFileSync(join(home, 'logs', `${id}.log`), 'utf8') };
}

test('a job at a commit that a branch moved past asks the board, naming the branch and its full tip; when the board ended it nothing runs', async () => {
  const { result, asked, log } = await runAt(a1, 'superseded');
  assert.equal(result.superseded, true);
  assert.deepEqual(asked, [['feat', a2]]);
  assert.ok(!log.includes('ℹ pass 1'), 'the recipe ran');
  assert.match(log, /runner: superseded: branch feat is now at /);
});

test('when the board says no newer job covers it, the job runs as it always did', async () => {
  const { result, asked } = await runAt(a1, 'run');
  assert.equal(asked.length, 1);
  assert.equal(result.superseded, undefined);
  assert.equal(result.state, 'passed');
});

test('when the board says the job is gone (ended or moved meanwhile), nothing is started and no result is sent', async () => {
  const { result, asked, log } = await runAt(a1, 'gone');
  assert.equal(result, null);
  assert.equal(asked.length, 1);
  assert.ok(!log.includes('ℹ pass 1'), 'the recipe ran');
});

test('a runner with no board call runs the job (a board from before job_supersede)', async () => {
  const { result } = await runAt(a1, null);
  assert.equal(result.state, 'passed');
});

test('a job at a branch tip runs without asking, even when the same commit is also deep in another branch', async () => {
  const t = await runAt(a2, 'superseded');
  assert.deepEqual([t.result.state, t.asked.length], ['passed', 0]);
  const o = await runAt(b1, 'superseded');
  assert.deepEqual([o.result.state, o.asked.length], ['passed', 0]);
  const c = await runAt(c1, 'superseded');
  assert.deepEqual([c.result.state, c.asked.length], ['passed', 0]);
});

test('a main commit that a feature branch grew from runs, even when a branch sorting before main also holds it', async () => {
  const { result, asked } = await runAt(base0, 'superseded');
  assert.equal(result.state, 'passed');
  assert.equal(asked.length, 0, 'main holds it: not asked');
  const m = await runAt(mainTip, 'superseded');
  assert.deepEqual([m.result.state, m.asked.length], ['passed', 0]);
});

test('a PR job is never superseded, even when the head moved after it was queued', async () => {
  const recorded: string[][] = [];
  const { result, asked, log } = await runAt(h0, 'superseded', 5, recorded);
  assert.equal(asked.length, 0);
  assert.equal(result.superseded, undefined);
  assert.equal(result.state, 'passed', result.summary);
  // #6652: the head as it is now (h2), merged on main by the runner, not GitHub's merge ref (which holds h1)
  const m = /^PR #5 merge ([0-9a-f]{40}) = base ([0-9a-f]{40}) \+ head ([0-9a-f]{40}) /.exec(result.summary);
  assert.deepEqual([m?.[2], m?.[3]], [mainTip, h2], result.summary);
  assert.notEqual(m?.[1], mergeSha);
  assert.ok(result.summary.includes(`the PR head moved since it was queued at ${h0}`), result.summary);
  assert.deepEqual(recorded, [[mainTip, h2]], 'the merge\'s base and head are handed to the board before the recipe');
  void h1;
  assert.ok(log.includes('ℹ pass 1'));
});

// #6652 (lead): the superseded check's default branch is main, then master, never the slot clone's origin/HEAD. A job's code owns the
// slot's .git between the runner's git calls and the fetch never rewrites that symref: pointed at a branch that does not hold an old main
// commit, it made that commit read as superseded. Last in the file: it moves main on
test('a job that repoints the slot\'s origin/HEAD does not make an old main commit superseded', async () => {
  git('checkout', '-q', 'main');
  commit('m3'); // mainTip is now an old main commit, held by main (and pr5), and by no branch tip
  git('push', '-q', 'origin', 'main');
  const first = await runAt(mainTip, 'superseded', null, [], 'sup-head');
  assert.deepEqual([first.result.state, first.asked.length], ['passed', 0], 'main holds it: not asked');
  execFileSync('git', ['-C', join(root, 'slots', 'sup-head-1'), 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/feat'], { env }); // what a job could leave
  const again = await runAt(mainTip, 'superseded', null, [], 'sup-head');
  assert.deepEqual([again.result.state, again.asked.length], ['passed', 0], 'still main, not origin/HEAD\'s feat: not asked, run');
});

test('supersededBy: only a sha that no branch tip equals and the default branch does not hold; the first holder by name, never the default', () => {
  const tips = new Map([['main', 'm3'], ['feat', 'a2'], ['x/y', 'x1'], ['aaa', 'z1']]);
  assert.deepEqual(supersededBy('a1', ['feat'], tips, 'main'), { branch: 'feat', tip: 'a2' });
  assert.deepEqual(supersededBy('a1', ['feat', 'x/y'], tips, 'main'), { branch: 'feat', tip: 'a2' });
  assert.equal(supersededBy('a1', ['main', 'feat'], tips, 'main'), null, 'the default branch holds it');
  assert.equal(supersededBy('a1', ['aaa', 'main'], tips, 'main'), null, 'main holds it, whatever sorts first');
  assert.equal(supersededBy('a2', ['feat'], tips, 'main'), null, 'it is a tip');
  assert.equal(supersededBy('x1', ['feat', 'x/y'], tips, 'main'), null, 'it is a tip of another branch');
  assert.equal(supersededBy('a1', [], tips, 'main'), null);
  assert.deepEqual(supersededBy('a1', ['main'], tips, null), { branch: 'main', tip: 'm3' }, 'no default known: nothing is excluded');
});
