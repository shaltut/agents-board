// #6913: a DB recipe may name a check that its lane's test stack already runs (stackRunning): when it passes, the job skips
// the stack gap (it starts no stack); and the job log gives each step's time. Real runJob, a local origin, no board or Docker.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { runJob } from '../cli/runner-job.ts';
import { loadConfig } from '../cli/recipes.ts';

const tempRoot = resolve(tmpdir());
const root = mkdtempSync(join(tempRoot, 'cb-gapcheck-'));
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
git('init', '-q', '--bare', origin);
git('init', '-q', '-b', 'main');
git('remote', 'add', 'origin', origin);
writeFileSync(join(work, 'lock.txt'), 'v1');
writeFileSync(join(work, 'ok.mjs'), `console.log('ℹ pass 1'); console.log('ℹ fail 0');\n`);
// the check: exits 0 when the lane's stack "runs" (WARM=1), and proves it sees the lane's env
writeFileSync(join(work, 'warm.mjs'), `if (process.env.TEST_STACK_PROJECT !== 'it-2') process.exit(3); process.exit(process.env.WARM === '1' ? 0 : 1);\n`);
git('add', '.');
git('commit', '-qm', 'fixtures');
git('push', '-q', 'origin', 'main');
const sha = git('rev-parse', 'HEAD');
let seq = 0;
const config = (recipe: Record<string, unknown>) => JSON.stringify({ slots: 2, dbLanes: 2, laneEnv: ['TEST_STACK_PROJECT'], log: { host: '127.0.0.1', port: 1, peers: [] }, projects: {
  gap: { base: join(root, 'slots'), git: origin, lockfile: 'lock.txt', install: ['node', '-e', 'void 0'], installTimeout: 60,
    recipes: { itest: { db: true, steps: [['node', 'ok.mjs'], ['node', 'ok.mjs']], timeout: 60, env: { TEST_STACK_PROJECT: 'it-{lane}' }, ...recipe } } } } });
async function dbJob(recipe: Record<string, unknown>) {
  const id = ++seq;
  let turns = 0;
  const result = await runJob({ id, project: 'gap', recipe: 'itest', sha, params: {} },
    { cfg: loadConfig(config(recipe)), home, slot: 1, lane: 2, stop: new AbortController().signal, dockerInfo: ['node', '-e', 'void 0'],
      stackTurn: async () => { turns++; return 5000; } });
  return { result, turns, log: readFileSync(join(home, 'logs', `${id}.log`), 'utf8') };
}

test('#6913: a lane stack the check finds running skips the stack gap', async () => {
  const { result, turns, log } = await dbJob({ stackRunning: ['node', 'warm.mjs'], env: { TEST_STACK_PROJECT: 'it-{lane}', WARM: '1' } });
  assert.equal(result?.state, 'passed', log);
  assert.equal(turns, 0, log);
  assert.match(log, /runner: this lane's test stack already runs: no stack gap/);
});

test('#6913: a stack the check does not find running waits its turn, as a recipe with no check does', async () => {
  for (const recipe of [{ stackRunning: ['node', 'warm.mjs'] }, {}]) {
    const { result, turns, log } = await dbJob(recipe);
    assert.equal(result?.state, 'passed', log);
    assert.equal(turns, 1, log);
    assert.match(log, /runner: waited 5 s so this runner's test stacks do not start together/);
  }
});

test('#6913: the job log gives each step its time', async () => {
  const { log } = await dbJob({});
  assert.match(log, /runner: step times: 1 \(node\) \d+\.\d s, 2 \(node\) \d+\.\d s$/m);
  // a failing step's own last lines are its output, not the times
  const failed = await dbJob({ steps: [['node', '-e', 'console.error("last words"); process.exit(1)']] });
  assert.match(failed.result!.summary, /last words/);
  assert.doesNotMatch(failed.result!.summary, /step times/);
  assert.match(failed.log, /runner: step times: 1 \(node\) /);
});

test('#6913: stackRunning is for DB recipes and is a command', () => {
  assert.throws(() => loadConfig(config({ db: false, env: {}, stackRunning: ['node', 'warm.mjs'] })), /stackRunning.*DB recipes only/);
  assert.throws(() => loadConfig(config({ stackRunning: 'node warm.mjs' })), /stackRunning/);
});
