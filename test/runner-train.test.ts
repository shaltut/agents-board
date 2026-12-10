// #6647: a train job. The runner fetches each PR's head (refs/pull/<n>/head), refuses two that change the same file and a head no
// branch of origin holds, merges them onto the default branch's tip in order, and runs the recipe once on the result. A merge conflict
// fails the job naming the PR. Real runJob against a local origin: no board, database or Docker.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { runJob } from '../cli/runner-job.ts';
import { gitTooOld, trainOverlap } from '../cli/runner-merge.ts';
import { loadConfig } from '../cli/recipes.ts';
import { boardHello } from '../cli/runner-board.ts';

const tempRoot = resolve(tmpdir());
const root = mkdtempSync(join(tempRoot, 'cb-train-'));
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
const put = (files: Record<string, string>, msg: string) => {
  for (const [f, body] of Object.entries(files)) writeFileSync(join(work, f), body);
  git('add', '.'); git('commit', '-qm', msg); return git('rev-parse', 'HEAD');
};
git('init', '-q', '--bare', '-b', 'main', origin);
git('init', '-q', '-b', 'main');
git('remote', 'add', 'origin', origin);
// the recipe passes only when every file it is told to look for is in the tree it runs on
put({ 'lock.txt': 'v1', 'f.txt': 'one\n', 'check.mjs': "import { existsSync } from 'node:fs';\nconst miss = process.argv.slice(2).filter((f) => !existsSync(f));\nconsole.log(miss.length ? `missing ${miss}` : 'all there');\nconsole.log(`ℹ pass ${miss.length ? 0 : 1}`); console.log(`ℹ fail ${miss.length ? 1 : 0}`);\nprocess.exit(miss.length ? 1 : 0);\n" }, 'base');
git('push', '-q', 'origin', 'main');
const pr = (n: number, files: Record<string, string>, onBranch = true) => {
  git('checkout', '-q', '-b', `pr${n}`, 'main');
  const head = put(files, `pr ${n}`);
  if (onBranch) git('push', '-q', 'origin', `pr${n}`);
  git('push', '-q', 'origin', `HEAD:refs/pull/${n}/head`);
  git('checkout', '-q', 'main');
  return head;
};
const h21 = pr(21, { 'a.txt': 'a' });
const h22 = pr(22, { 'b.txt': 'b' });
pr(23, { 'a.txt': 'other a', 'c.txt': 'c' }); // changes a.txt as 21 does
pr(24, { 'f.txt': 'two from pr 24\n' }); // main changes the same line below: conflicts with main, not with 21
pr(25, { 'e.txt': 'e' }, false); // its head is on no branch of origin (a fork)
const mainTip = put({ 'f.txt': 'two from main\n' }, 'main moves');
git('push', '-q', 'origin', 'main');

let seq = 0;
async function runTrain(train: unknown, files: string[] = ['a.txt', 'b.txt'], extra: { pr?: unknown } = {}, reuse?: string) {
  const id = ++seq, project = reuse ?? `train-${id}`;
  const cfg = loadConfig(JSON.stringify({ slots: 1, log: { host: '127.0.0.1', port: 1, peers: [] }, projects: {
    [project]: { base: join(root, 'slots'), git: origin, lockfile: 'lock.txt', install: ['node', '-e', 'void 0'], installTimeout: 60,
      recipes: { t: { steps: [['node', 'check.mjs', ...files]], timeout: 60 } } },
  } }));
  const result = await runJob({ id, project, recipe: 't', sha: '0'.repeat(40), params: {}, train, ...extra }, { cfg, home, slot: 1, stop: new AbortController().signal });
  const slot = join(root, 'slots', `${project}-1`);
  return { result: result!, log: readFileSync(join(home, 'logs', `${id}.log`), 'utf8'), slotGit: (...a: string[]) => execFileSync('git', ['-C', slot, ...a], { env, encoding: 'utf8' }).trim() };
}

test('two file-disjoint PRs are merged onto main in order and the recipe runs once on the result', async () => {
  const { result, log, slotGit } = await runTrain([21, 22]);
  assert.equal(result.state, 'passed', result.summary);
  const merge = slotGit('rev-parse', 'HEAD');
  assert.ok(result.summary.startsWith(`train PR #21, #22 on main ${mainTip.slice(0, 12)}: merge ${merge.slice(0, 12)} (heads #21 ${h21.slice(0, 12)}, #22 ${h22.slice(0, 12)}). `), result.summary);
  assert.deepEqual(slotGit('log', '--first-parent', '--format=%s', '-3').split('\n'), ['train: merge PR #22', 'train: merge PR #21', 'main moves']);
  assert.equal(slotGit('rev-parse', 'HEAD^2'), h22);
  assert.equal(slotGit('rev-parse', 'HEAD^1^2'), h21);
  assert.equal((log.match(/all there/g) ?? []).length, 1);
  // #6683: the fetch refs do not stay in the slot clone
  for (const name of ['refs/cb-train/21', 'refs/cb-train/22', 'refs/cb-pr/21', 'refs/cb-pr/22']) {
    assert.throws(() => slotGit('show-ref', '--verify', '--quiet', name), `${name} is still in the slot`);
  }
});

test('two PRs that change the same file are refused on the runner too, naming the pair and the file; nothing runs', async () => {
  const { result, log } = await runTrain([21, 23]);
  assert.equal(result.state, 'error');
  assert.match(result.summary, /^error: PR #21 and PR #23 both change a\.txt: a train takes PRs that change different files/);
  assert.ok(!log.includes('all there') && !log.includes('missing'), 'the recipe ran');
});

test('a merge conflict fails the job, naming the PR that conflicted, what it went onto, and the files', async () => {
  const { result, log } = await runTrain([21, 24]);
  assert.equal(result.state, 'error');
  assert.match(result.summary, new RegExp(`^error: merge conflict: PR #24 does not merge onto main ${mainTip.slice(0, 12)} \\+ PR #21 \\(f\\.txt\\): rebase it on main, or leave it out of the train`));
  assert.ok(!log.includes('all there') && !log.includes('missing'), 'the recipe ran');
});

test('a PR whose head is on no branch of origin, and a PR with no head on origin, are refused by number', async () => {
  const fork = await runTrain([21, 25]);
  assert.equal(fork.result.state, 'error');
  assert.match(fork.result.summary, /^error: PR #25 is not from a branch of this repo/);
  const none = await runTrain([21, 99]);
  assert.equal(none.result.state, 'error');
  assert.match(none.result.summary, /^error: PR #99 has no head on origin/);
});

test('a train row the runner cannot trust is a bad job row: one PR, a repeat, a non-number, or a pr beside it', async () => {
  for (const t of [[21], [21, 21], [21, 'x'], [21, 0], 'x', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]]) {
    const { result } = await runTrain(t);
    assert.equal(result.summary, 'error: bad job row', JSON.stringify(t));
  }
  const both = await runTrain([21, 22], undefined, { pr: 21 });
  assert.equal(both.result.summary, 'error: bad job row');
});

test('the runner says it runs trains in its hello, so the board hands it train jobs (and an older runner none)', async () => {
  const text = JSON.stringify({ slots: 1, log: { host: '127.0.0.1', port: 1, peers: [] }, projects: {
    p: { base: join(root, 'slots'), git: origin, lockfile: 'lock.txt', install: ['node', '-e', 'void 0'], installTimeout: 60, recipes: { t: { steps: [['node', 'x']], timeout: 60 } } } } });
  let caps: unknown;
  await boardHello(async (fn, args) => {
    if (fn !== 'runner_hello_receipt') return null;
    caps = args.caps;
    return { ended: 0, started_at: '2026-01-01T10:00:00Z' };
  }, 'pc', 'http://127.0.0.1:1', text, loadConfig(text), () => {});
  assert.ok(Array.isArray(caps) && caps.includes('train') && caps.includes('pr') && caps.includes('claim_no'), JSON.stringify(caps));
});

test("a job that points the slot clone's origin/HEAD at another branch does not move later merges off main", async () => {
  const first = await runTrain([21, 22]);
  assert.equal(first.result.state, 'passed', first.result.summary);
  first.slotGit('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/pr24'); // what a job's code could leave behind
  const project = `train-${seq}`;
  const again = await runTrain([21, 22], undefined, {}, project);
  assert.equal(again.result.state, 'passed', again.result.summary);
  assert.ok(again.result.summary.startsWith(`train PR #21, #22 on main ${mainTip.slice(0, 12)}: `), again.result.summary);
});

test('gitTooOld: below 2.38 names the version; 2.38 and newer, or no version, is fine', () => {
  assert.equal(gitTooOld('git version 2.37.3\n'), '2.37.3');
  assert.equal(gitTooOld('git version 1.9.1'), '1.9.1');
  assert.equal(gitTooOld('git version 2.38.0'), null);
  assert.equal(gitTooOld('git version 2.53.0.windows.3'), null);
  assert.equal(gitTooOld('git version 3.0.0'), null);
  assert.equal(gitTooOld(''), null);
});

test('trainOverlap: the first pair in train order that shares a file, else null', () => {
  assert.equal(trainOverlap([[1, ['a', 'b']], [2, ['c']], [3, ['d']]]), null);
  assert.deepEqual(trainOverlap([[1, ['a']], [2, ['c', 'x']], [3, ['x', 'a']]]), { a: 1, b: 3, file: 'a' });
  assert.deepEqual(trainOverlap([[1, ['a']], [2, ['c', 'x']], [3, ['x']]]), { a: 2, b: 3, file: 'x' });
});
