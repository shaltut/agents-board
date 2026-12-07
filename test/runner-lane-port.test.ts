// #6368: a DB job whose stack cannot start because a host port is taken is not failed: runJob hands it back (result.requeue), naming
// the lane and the port in the log. Real runJob, a local origin, a stand-in for `docker info`: no board, database or Docker.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { runJob } from '../cli/runner-job.ts';
import { loadConfig } from '../cli/recipes.ts';

const tempRoot = resolve(tmpdir());
const root = mkdtempSync(join(tempRoot, 'cb-lane-'));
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
// the stack-up step: prints what docker prints for a taken port, or fails some other way, as MODE says
writeFileSync(join(work, 'up.mjs'), `const m = process.env.MODE, port = process.env.TEST_STACK_PG_PORT;
if (m === 'bind') { console.error('Error response from daemon: driver failed programming external connectivity on endpoint x: Bind for 0.0.0.0:' + port + ' failed: port is already allocated'); process.exit(1); }
if (m === 'fixed') { console.error('Error response from daemon: failed to set up container networking: driver failed programming external connectivity on endpoint x: failed to bind host port 0.0.0.0:6379/tcp: address already in use'); process.exit(1); }
if (m === 'bind28') { console.error('Error response from daemon: failed to set up container networking: driver failed programming external connectivity on endpoint x: failed to bind host port 0.0.0.0:' + port + '/tcp: address already in use'); process.exit(1); }
if (m === 'exit') { console.error('last words of the step'); process.exit(1); }
if (m === 'bare') { console.error('port is already allocated'); process.exit(1); }
if (m === 'unhealthy') { console.error('dependency failed to start: container cb-runner-it-1-postgres-1 is unhealthy'); process.exit(1); }
if (m === 'tests') { console.log('ℹ pass 1'); console.log('ℹ fail 1'); console.error('address already in use is a word a test may print'); process.exit(1); }
console.log('ℹ pass 1'); console.log('ℹ fail 0');
`);
git('add', '.');
git('commit', '-qm', 'fixtures');
git('push', '-q', 'origin', 'main');
const sha = git('rev-parse', 'HEAD');
let seq = 0;
async function dbJob(mode: string, lane: number | undefined = 2, step = 0, memHeld?: () => string | null, dockerInfo = ['node', '-e', 'void 0']) {
  const id = ++seq, project = `lane-${id}`;
  const cfg = loadConfig(JSON.stringify({ slots: 2, dbLanes: 2, laneEnv: ['TEST_STACK_PROJECT', 'TEST_STACK_PG_PORT'], log: { host: '127.0.0.1', port: 1, peers: [] }, projects: {
    [project]: { base: join(root, 'slots'), git: origin, lockfile: 'lock.txt', install: ['node', '-e', 'void 0'], installTimeout: 60,
      recipes: { itest: { db: true, steps: step === 0 ? [['node', 'up.mjs']] : [['node', '-e', 'void 0'], ['node', 'up.mjs']], timeout: 60,
        env: { MODE: mode, TEST_STACK_PROJECT: 'it-{lane}', TEST_STACK_PG_PORT: '5544{lane}' } } } },
  } }));
  const result = await runJob({ id, project, recipe: 'itest', sha, params: {} },
    { cfg, home, slot: 1, lane, stop: new AbortController().signal, dockerInfo, memHeld });
  return { result, log: readFileSync(join(home, 'logs', `${id}.log`), 'utf8') };
}

test('a DB job whose stack-up hits a taken host port is handed back, naming its lane and the port', async () => {
  const { result, log } = await dbJob('bind', 2);
  assert.ok(result);
  assert.deepEqual(result.requeue, { lane: 2, port: '55442' });
  assert.equal(result.state, 'error', 'a runner that does not know requeue ends it as an error, as before');
  assert.match(result.summary, /DB lane 2.*host port 55442 is already in use/);
  assert.match(log, /runner: DB lane 2 cannot start its test stack: host port 55442 is already in use/);
});

test('the lane in the message is the lane the job ran in', async () => {
  const { result } = await dbJob('bind', 1);
  assert.deepEqual(result!.requeue, { lane: 1, port: '55441' });
});

test('any other stack-up failure is as before: no hand-back for a test failure, an unhealthy container, or a later step', async () => {
  const t = await dbJob('tests', 2);
  assert.equal(t.result!.requeue, undefined);
  assert.equal(t.result!.state, 'failed');
  const u = await dbJob('unhealthy', 2);
  assert.equal(u.result!.requeue, undefined);
  assert.equal(u.result!.state, 'failed');
  // the port words in a step after the stack-up step are a test's output, not the stack
  const later = await dbJob('bind', 2, 1);
  assert.equal(later.result!.requeue, undefined);
  const ok = await dbJob('ok', 2);
  assert.equal(ok.result!.state, 'passed');
  assert.equal(ok.result!.requeue, undefined);
});

// a taken port is the lane's own only when it is one of the lane's laneEnv values; a fixed port in the compose file (a redis on 6379)
// is the recipe's, and benching every lane for it costs the runner its whole DB capacity
test('a taken port that is not one of its own lane ports fails the job as before, and so does a bare "port is already allocated"', async () => {
  const f = await dbJob('fixed', 2);
  assert.equal(f.result!.requeue, undefined);
  assert.equal(f.result!.state, 'failed');
  const b = await dbJob('bare', 2);
  assert.equal(b.result!.requeue, undefined);
  assert.equal(b.result!.state, 'failed');
});

test('docker 28 wording of a taken lane port is handed back too', async () => {
  const { result } = await dbJob('bind28', 1);
  assert.deepEqual(result!.requeue, { lane: 1, port: '55441' });
});

// #6673: memory is read again just before a DB job's stack comes up (its stack turn), as jobs claimed together all saw the same
// free memory at claim time: under the minimum, the job is handed back for another runner and its lane is not set aside
test('a DB job whose stack would start while free memory is under the minimum is handed back before its stack-up', async () => {
  const note = 'free memory 9.6 GB is under the 16 GB this runner keeps free (runner.json minFreeMb)';
  const { result, log } = await dbJob('ok', 2, 0, () => note);
  assert.ok(result);
  assert.deepEqual(result.requeue, { lane: 2, port: null, memory: true });
  assert.equal(result.state, 'error', 'a runner that does not know requeue ends it as an error, as before');
  assert.equal(result.summary, `DB lane 2 did not start its test stack: ${note}`);
  assert.match(log, /runner: DB lane 2 did not start its test stack: free memory 9\.6 GB is under the 16 GB/);
  assert.doesNotMatch(log, /ℹ pass 1/, 'the stack-up step never ran');
  const ok = await dbJob('ok', 2, 0, () => null);
  assert.equal(ok.result!.state, 'passed');
  assert.equal(ok.result!.requeue, undefined);
});

// #6745: Docker down is the machine's fault, not the job's: the job is handed back (requeue.docker) with words that say what to do,
// whether Docker was already down when the job started or died while it ran. The runner then claims no DB job until Docker answers.
// a stand-in for `docker info` that answers up `ups` times, then down
const flaky = (ups: number) => {
  const f = join(root, `docker-${++seq}-${process.pid}.count`);
  return ['node', '-e', `const fs = require('fs'), f = ${JSON.stringify(f)}; const n = fs.existsSync(f) ? +fs.readFileSync(f, 'utf8') : 0; fs.writeFileSync(f, String(n + 1)); process.exit(n < ${ups} ? 0 : 1)`];
};

test('Docker not running when a DB job starts: handed back, nothing run, words that say what to do', async () => {
  const { result, log } = await dbJob('ok', 2, 0, undefined, flaky(0));
  assert.ok(result);
  assert.deepEqual(result.requeue, { docker: true });
  assert.equal(result.state, 'error', 'a board that cannot take it back ends it as an error');
  assert.match(result.summary, /^error: Docker is not running on the runner machine/);
  assert.match(result.summary, /start Docker/i);
  assert.doesNotMatch(log, /pass 1/, 'the recipe never ran');
  assert.match(log, /runner: Docker is not running/);
});

test('Docker that dies while a DB job runs: the failed step is handed back, not failed', async () => {
  const { result, log } = await dbJob('tests', 2, 0, undefined, flaky(1));
  assert.deepEqual(result!.requeue, { docker: true });
  assert.match(result!.summary, /^error: Docker is not running on the runner machine/);
  assert.match(log, /runner: Docker is not running/);
});

test('a DB job that fails while Docker still answers fails as before', async () => {
  const { result } = await dbJob('tests', 2, 0, undefined, flaky(5));
  assert.equal(result!.requeue, undefined);
  assert.equal(result!.state, 'failed');
});
test('the Docker check after a failed step never shows in the step\'s last lines', async () => {
  const { result } = await dbJob('exit', 2, 0, undefined, ['node', '-e', "console.log('DOCKER-REPORT'); console.error('DOCKER-WARNING')"]);
  assert.equal(result!.state, 'failed');
  assert.match(result!.summary, /last words of the step/);
  assert.doesNotMatch(result!.summary, /DOCKER-/);
});