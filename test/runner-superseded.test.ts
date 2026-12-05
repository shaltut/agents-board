// #6430: a runner that claims a job whose sha is no longer the tip of any origin branch that holds it (the branch moved on) ends it
// as superseded without running it. Real runJob against a local origin: no board, database or Docker.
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

// feat: a1 then a2 (a1 is superseded once a2 is pushed); the branch other holds b1 only
git('checkout', '-q', '-b', 'feat');
const a1 = commit('a1');
git('push', '-q', 'origin', 'feat');
git('checkout', '-q', '-b', 'other', 'main');
const b1 = commit('b1');
git('push', '-q', 'origin', 'other');
git('checkout', '-q', 'feat');
const a2 = commit('a2');
git('push', '-q', 'origin', 'feat');
const mainTip = (() => { git('checkout', '-q', 'main'); const m = commit('m2'); git('push', '-q', 'origin', 'main'); return m; })();
const baseSha = git('rev-parse', `${mainTip}~1`);

let seq = 0;
async function runAt(sha: string) {
  const id = ++seq, project = `sup-${id}`;
  const cfg = loadConfig(JSON.stringify({ slots: 1, log: { host: '127.0.0.1', port: 1, peers: [] }, projects: {
    [project]: { base: join(root, 'slots'), git: origin, lockfile: 'lock.txt', install: ['node', '-e', 'void 0'], installTimeout: 60,
      recipes: { t: { steps: [['node', 'ok.mjs']], timeout: 60 } } },
  } }));
  const result = await runJob({ id, project, recipe: 't', sha, params: {} }, { cfg, home, slot: 1, stop: new AbortController().signal });
  return { result: result!, log: readFileSync(join(home, 'logs', `${id}.log`), 'utf8') };
}

test('a job at a commit that a branch moved past is superseded, names the branch and its tip, and runs nothing', async () => {
  const { result, log } = await runAt(a1);
  assert.equal(result.superseded, true);
  assert.equal(result.summary, `superseded: branch feat is now at ${a2.slice(0, 7)}`);
  assert.ok(!log.includes('ℹ pass 1'), 'the recipe ran');
  assert.match(log, /runner: superseded: branch feat is now at /);
});

test('a job at a branch tip runs, even when the same commit is also deep in another branch', async () => {
  const t = await runAt(a2);
  assert.equal(t.result.superseded, undefined);
  assert.equal(t.result.state, 'passed');
  const o = await runAt(b1);
  assert.equal(o.result.state, 'passed');
});

test('a job at a main commit that a feature branch grew from runs: only commits a branch holds beyond main can be superseded', async () => {
  const { result } = await runAt(baseSha);
  assert.equal(result.superseded, undefined);
  assert.equal(result.state, 'passed');
});

test('supersededBy: only a sha that no branch tip equals and a non-default branch holds; a branch is named, the default never', () => {
  const tips = new Map([['origin/main', 'm2'], ['origin/feat', 'a2'], ['origin/x', 'x1']]);
  assert.deepEqual(supersededBy('a1', ['origin/feat'], tips, 'origin/main'), { branch: 'feat', tip: 'a2' });
  assert.deepEqual(supersededBy('a1', ['origin/HEAD -> origin/main', 'origin/feat'], tips, 'origin/main'), { branch: 'feat', tip: 'a2' });
  assert.equal(supersededBy('a1', ['origin/HEAD -> origin/main', 'origin/main', 'origin/feat'], tips, 'origin/main'), null, 'the default branch holds it: a main commit that feat grew from');
  assert.equal(supersededBy('a1', ['origin/main'], tips, 'origin/main'), null, 'only the default branch holds it');
  assert.equal(supersededBy('a2', ['origin/feat'], tips, 'origin/main'), null, 'it is a tip');
  assert.equal(supersededBy('x1', ['origin/feat', 'origin/x'], tips, 'origin/main'), null, 'it is a tip of another branch');
  assert.equal(supersededBy('a1', [], tips, 'origin/main'), null);
  // no default branch known: nothing is excluded by name, a held sha that is no tip still counts
  assert.deepEqual(supersededBy('a1', ['origin/main'], tips, null), { branch: 'main', tip: 'm2' });
  // several branches hold it: the lexically first is named, so the message is stable
  assert.deepEqual(supersededBy('a1', ['origin/zed', 'origin/feat'], new Map([['origin/zed', 'z'], ['origin/feat', 'a2']]), 'origin/main'), { branch: 'feat', tip: 'a2' });
});
