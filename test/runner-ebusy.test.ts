// #4433: real node:test children with a made-up load error; no board, database or actual file lock.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { runJob } from '../cli/runner-job.ts';
import { loadConfig } from '../cli/recipes.ts';
import { retryEbusy } from '../cli/test-retry.ts';

const tempRoot = resolve(tmpdir());
const root = mkdtempSync(join(tempRoot, 'cb-ebusy-'));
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
writeFileSync(join(work, 'busy.test.mjs'), `import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const mark = new URL('./busy-count.txt', import.meta.url);
const count = fs.existsSync(mark) ? Number(fs.readFileSync(mark, 'utf8')) + 1 : 1;
fs.writeFileSync(mark, String(count));
const busy = () => Object.assign(new Error("EBUSY: resource busy or locked, open 'C:/runs/demo/node_modules/example/index.js'"), { code: 'EBUSY', syscall: 'open' });
if (process.env.BUSY_MODE !== 'runtime' && (count === 1 || process.env.BUSY_MODE === 'always')) throw busy();
test('the file loads', () => {
  if (process.env.BUSY_MODE === 'runtime') throw busy();
  assert.notEqual(process.env.BUSY_MODE, 'then-fail', 'second attempt assertion failed');
});
`);
writeFileSync(join(work, 'ok.test.mjs'), `import { test } from 'node:test';
import fs from 'node:fs';
const mark = new URL('./ok-count.txt', import.meta.url);
fs.writeFileSync(mark, String(fs.existsSync(mark) ? Number(fs.readFileSync(mark, 'utf8')) + 1 : 1));
if (process.env.BUSY_NOISE) process.stdout.write('x'.repeat(1_100_000) + '\\n');
test('another file passes', () => {});
`);
writeFileSync(join(work, 'bad.test.mjs'), `import { test } from 'node:test';
import assert from 'node:assert/strict';
test('unrelated assertion fails', () => assert.fail('an unrelated failure'));
`);
git('add', '.');
git('commit', '-qm', 'fixtures');
git('push', '-q', 'origin', 'main');
const sha = git('rev-parse', 'HEAD');
let seq = 0;
async function job(mode: string, reporter: string, options: { files?: string[]; fixed?: string[]; noise?: boolean } = {}) {
  const id = ++seq, project = `busy-${id}`;
  const cfg = loadConfig(JSON.stringify({ slots: 1, log: { host: '127.0.0.1', port: 1, peers: [] }, projects: {
    [project]: { base: join(root, 'slots'), git: origin, lockfile: 'lock.txt', install: ['node', '-e', 'void 0'], installTimeout: 60,
      recipes: { test: { params: { files: { pattern: '^[a-z.]+$', max: 3 } },
        steps: [['node', '--test', '--test-concurrency=1', `--test-reporter=${reporter}`, ...(options.fixed ?? []), '{files}']],
        env: { BUSY_MODE: mode, ...(options.noise ? { BUSY_NOISE: '1' } : {}) }, timeout: 60 } } },
  } }));
  const result = await runJob({ id, project, recipe: 'test', sha, params: { files: options.files ?? ['busy.test.mjs', 'ok.test.mjs'] } },
    { cfg, home, slot: 1, stop: new AbortController().signal });
  const slot = join(root, 'slots', `${project}-1`);
  return { result, log: readFileSync(join(home, 'logs', `${id}.log`), 'utf8'),
    busy: Number(readFileSync(join(slot, 'busy-count.txt'), 'utf8')), ok: Number(readFileSync(join(slot, 'ok-count.txt'), 'utf8')) };
}

for (const reporter of ['spec', 'tap']) {
  test(`runner EBUSY: retries only the load-failed file once (${reporter})`, async () => {
    const r = await job('once', reporter);
    assert.equal(r.result?.state, 'passed', `${r.result?.summary}\n${r.log}`);
    assert.deepEqual([r.busy, r.ok], [2, 1]);
    assert.match(r.log, /runner:.*EBUSY.*busy\.test\.mjs.*once/);
    assert.match(r.result!.summary, /retried.*EBUSY/i);
    assert.match(r.result!.summary, /2 passed, 0 failed, 0 skipped/);
  });

  test(`runner EBUSY: a second load failure is final (${reporter})`, async () => {
    const r = await job('always', reporter);
    assert.equal(r.result?.state, 'failed', r.result?.summary);
    assert.deepEqual([r.busy, r.ok], [2, 1]);
    assert.match(r.result!.summary, /busy\.test\.mjs/);
    assert.match(r.result!.summary, /1 passed, 1 failed, 0 skipped/);
  });

  test(`runner EBUSY: an assertion failure on the retry stays failed (${reporter})`, async () => {
    const r = await job('then-fail', reporter);
    assert.equal(r.result?.state, 'failed', r.result?.summary);
    assert.deepEqual([r.busy, r.ok], [2, 1]);
    assert.match(r.result!.summary, /the file loads|second attempt assertion failed/);
  });

  test(`runner EBUSY: an error thrown inside a test is not a load failure (${reporter})`, async () => {
    const r = await job('runtime', reporter);
    assert.equal(r.result?.state, 'failed', r.result?.summary);
    assert.deepEqual([r.busy, r.ok], [1, 1]);
    assert.doesNotMatch(r.log, /runner:.*EBUSY/);
  });

  test(`runner EBUSY: recovery does not hide an unrelated failure (${reporter})`, async () => {
    const r = await job('once', reporter, { files: ['busy.test.mjs', 'ok.test.mjs', 'bad.test.mjs'] });
    assert.equal(r.result?.state, 'failed', r.result?.summary);
    assert.deepEqual([r.busy, r.ok], [2, 1]);
    assert.match(r.result!.summary, /2 passed, 1 failed, 0 skipped/);
    assert.match(r.result!.summary, /unrelated assertion fails/);
  });

  test(`runner EBUSY: a fixed passing file is not rerun with a parameter file (${reporter})`, async () => {
    const r = await job('once', reporter, { fixed: ['ok.test.mjs'], files: ['busy.test.mjs'] });
    assert.equal(r.result?.state, 'passed', r.result?.summary);
    assert.deepEqual([r.busy, r.ok], [2, 1]);
    assert.match(r.result!.summary, /2 passed, 0 failed, 0 skipped/);
  });

  test(`runner EBUSY: a fixed load-failed file is retried without the passing parameter file (${reporter})`, async () => {
    const r = await job('once', reporter, { fixed: ['busy.test.mjs'], files: ['ok.test.mjs'] });
    assert.equal(r.result?.state, 'passed', r.result?.summary);
    assert.deepEqual([r.busy, r.ok], [2, 1]);
    assert.match(r.result!.summary, /2 passed, 0 failed, 0 skipped/);
  });
}

test('runner EBUSY: a load error before the summary tail is still retried', async () => {
  const r = await job('once', 'spec', { noise: true });
  assert.equal(r.result?.state, 'passed', r.result?.summary);
  assert.deepEqual([r.busy, r.ok], [2, 1]);
  assert.match(r.result!.summary, /2 passed, 0 failed, 0 skipped/);
});

const failed = { code: 1 as number | null, stopped: false, timedOut: false, startFailed: false };
const loadError = (file: string) => `Error: EBUSY: resource busy or locked, open 'C:/runs/demo/node_modules/example.js'
Node.js v24.0.0
✖ ${file} (1ms)
test at ${file}:1:1
✖ ${file} (1ms)
  'test failed'
`;
const totals = (pass: number, fail: number) => `ℹ pass ${pass}\nℹ fail ${fail}\nℹ skipped 0\n`;

test('runner EBUSY: a later retry timeout is propagated even after an earlier assertion failure', async () => {
  const files = ['a.test.mjs', 'b.test.mjs'];
  const output = files.map(loadError).join('\n') + totals(1, 2);
  let calls = 0;
  const r = await retryEbusy({ r: failed, out: output }, ['node', '--test', ...files], files, root, output.split('\n'), async () => {
    calls++;
    return calls === 1 ? { r: failed, out: totals(0, 1) } : { r: { ...failed, code: null, timedOut: true }, out: '' };
  }, () => false);
  assert.equal(calls, 2);
  assert.equal(r.r.timedOut, true);
});

test('runner EBUSY: duplicate file arguments never cause a second retry of that file', async () => {
  const output = loadError('a.test.mjs') + totals(1, 1);
  let calls = 0;
  const files = ['a.test.mjs', 'a.test.mjs'];
  const r = await retryEbusy({ r: failed, out: output }, ['node', '--test', ...files], files, root, output.split('\n'), async () => {
    calls++;
    return { r: { ...failed, code: 0 }, out: totals(1, 0) };
  }, () => false);
  assert.equal(calls, 1);
  assert.equal(r.r.code, 0);
});

test('runner EBUSY: passes, stopped steps, other commands and uncertain output are never retried', async () => {
  const output = loadError('a.test.mjs') + totals(1, 1);
  const args = ['node', '--test', 'a.test.mjs'];
  for (const c of [
    { r: { ...failed, code: 0 }, args, output },
    { r: { ...failed, code: null }, args, output },
    { r: { ...failed, stopped: true }, args, output },
    { r: { ...failed, timedOut: true }, args, output },
    { r: { ...failed, startFailed: true }, args, output },
    { r: failed, args: ['pnpm', 'test', 'a.test.mjs'], output },
    { r: failed, args: ['node', 'a.test.mjs'], output },
    { r: failed, args, output: loadError('a.test.mjs') }, // no counts
    { r: failed, args, output: output.replace('node_modules', 'source') }, // another EBUSY
    { r: failed, args, output: output.replace('test at a.test.mjs:1:1', 'test at a.test.mjs:7:1') },
    { r: failed, args, output: loadError('../outside.test.mjs') + totals(1, 1) },
  ]) {
    const r = await retryEbusy({ r: c.r, out: c.output }, c.args, ['a.test.mjs'], root, c.output.split('\n'),
      async () => { assert.fail('an ineligible command was retried'); }, () => false);
    assert.deepEqual(r.retried, []);
    assert.equal(r.r, c.r);
  }
});

test('runner EBUSY: a retry reporting no tests cannot recover the job', async () => {
  const output = loadError('a.test.mjs') + totals(1, 1);
  const r = await retryEbusy({ r: failed, out: output }, ['node', '--test', 'a.test.mjs'], ['a.test.mjs'], root, output.split('\n'),
    async () => ({ r: { ...failed, code: 0 }, out: totals(0, 0) }), () => false);
  assert.equal(r.r.code, 1);
  assert.match(r.out, /ℹ fail 1/);
});

test('runner EBUSY: a cancellation between files prevents the next retry', async () => {
  const files = ['a.test.mjs', 'b.test.mjs'];
  const output = files.map(loadError).join('\n') + totals(1, 2);
  let calls = 0;
  const r = await retryEbusy({ r: failed, out: output }, ['node', '--test', ...files], files, root, output.split('\n'), async () => {
    calls++;
    return { r: { ...failed, code: 0 }, out: totals(1, 0) };
  }, () => calls > 0);
  assert.equal(calls, 1);
  assert.equal(r.r.stopped, true);
});

test('runner EBUSY: a huge whitespace log line cannot stall count parsing', () => {
  const script = `import { retryEbusy } from ${JSON.stringify(new URL('../cli/test-retry.ts', import.meta.url).href)};
const r = { code: 1, stopped: false, timedOut: false, startFailed: false };
const out = ' '.repeat(500000) + '\\nℹ pass 1\\nℹ fail 1\\nℹ skipped 0';
await retryEbusy({ r, out }, ['node', '--test', 'a.test.mjs'], ['a.test.mjs'], '.', [], async () => { throw new Error('unexpected retry'); }, () => false);
`;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], { stdio: 'pipe', timeout: 5000, windowsHide: true });
});

test('runner EBUSY: case-distinct Windows operands retry the exact failed spelling', async () => {
  // Models a case-sensitive Windows directory through argv/output, without changing the host's filesystem mode.
  const files = ['a.test.mjs', 'A.test.mjs'];
  const output = loadError('A.test.mjs') + totals(1, 1);
  const seen: string[][] = [];
  const r = await retryEbusy({ r: failed, out: output }, ['node', '--test', ...files], files, root, output.split('\n'), async (args) => {
    seen.push(args);
    assert.deepEqual(args, ['node', '--test', 'A.test.mjs'], 'the uppercase load failure, not the passing lowercase file');
    return { r: { ...failed, code: 0 }, out: totals(1, 0) };
  }, () => false);
  assert.deepEqual(seen, [['node', '--test', 'A.test.mjs']]);
  assert.deepEqual(r.retried, ['A.test.mjs']);
  assert.equal(r.r.code, 0);
  assert.match(r.out, /ℹ pass 2\nℹ fail 0/);
});

test('runner EBUSY: an ambiguous folded Windows filename stays failed without a retry', async () => {
  const files = ['a.test.mjs', 'A.test.mjs'];
  const output = loadError('A.TEST.MJS') + totals(1, 1);
  const r = await retryEbusy({ r: failed, out: output }, ['node', '--test', ...files], files, root, output.split('\n'),
    async () => { assert.fail('an ambiguous name selected a file'); }, () => false);
  assert.equal(r.r.code, 1);
  assert.deepEqual(r.retried, []);
  assert.match(r.out, /A\.TEST\.MJS/);
});

test('runner EBUSY: option values remain intact while every test operand is removed', async () => {
  const output = loadError('busy.test.mjs') + totals(1, 1);
  const args = ['node', '--import', 'loader.test.mjs', '--test', '--test-name-pattern', 'pattern.test.mjs', 'fixed.test.mjs', 'busy.test.mjs'];
  const r = await retryEbusy({ r: failed, out: output }, args, ['busy.test.mjs'], root, output.split('\n'), async (retry) => {
    assert.deepEqual(retry, ['node', '--import', 'loader.test.mjs', '--test', '--test-name-pattern', 'pattern.test.mjs', 'busy.test.mjs']);
    return { r: { ...failed, code: 0 }, out: totals(1, 0) };
  }, () => false);
  assert.equal(r.r.code, 0);
});

test('runner EBUSY: uncertain options, directory operands and globs leave the job failed', async () => {
  const output = loadError('busy.test.mjs') + totals(1, 1);
  for (const args of [
    ['node', '--test', '--future-option', 'value.test.mjs', 'busy.test.mjs'],
    ['node', '--test', 'tests', 'busy.test.mjs'],
    ['node', '--test', '*.test.mjs', 'busy.test.mjs'],
    ['node', '--test', 'busy.test.mjs', '--import', 'loader.mjs'],
    ['node', '--test-name-pattern', '--test', 'busy.test.mjs'], // --test is a value, not the test-runner switch
  ]) {
    const r = await retryEbusy({ r: failed, out: output }, args, ['busy.test.mjs'], root, output.split('\n'),
      async () => { assert.fail('an uncertain operand list was retried'); }, () => false);
    assert.equal(r.r.code, 1);
    assert.deepEqual(r.retried, []);
  }
});
