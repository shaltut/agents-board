// #6186: a project's first clone is made once. Slots that start together on a runner with no clone of a big repo each
// full-cloned it from origin at the same moment; the clones starved one another and every job ended "could not fetch from
// origin". Now the runner keeps one cache clone of the repo (made once, under a lock per project and repo) and each new
// slot clones from that, locally. runJob in this process: slots are its callers, so they share the lock as a runner's do.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runJob } from '../cli/runner-job.ts';
import { loadConfig } from '../cli/recipes.ts';

const TMP = mkdtempSync(join(tmpdir(), 'cbfc-'));
after(() => rmSync(TMP, { recursive: true, force: true, maxRetries: 5 }));
const ORIGIN = join(TMP, 'origin.git'), WORK = join(TMP, 'work'), HOME = join(TMP, 'home'), TRACE = join(TMP, 'trace.txt');
writeFileSync(join(TMP, 'gitconfig'), '');
const env = { ...process.env, GIT_CONFIG_GLOBAL: join(TMP, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (...args: string[]) => execFileSync('git', args, { cwd: WORK, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
execFileSync('git', ['init', '-q', '--bare', ORIGIN], { env });
mkdirSync(WORK); git('init', '-q', '-b', 'main'); git('remote', 'add', 'origin', ORIGIN);
writeFileSync(join(WORK, 'ok.mjs'), "console.log('ok');\n"); writeFileSync(join(WORK, 'lock.txt'), 'v1\n');
git('add', '-A'); git('commit', '-q', '-m', 'main'); git('push', '-q', 'origin', 'main');
const SHA = git('rev-parse', 'HEAD');

const node = (...a: string[]) => ['node', ...a];
const cfg = (base: string) => loadConfig(JSON.stringify({ slots: 4, log: { host: '127.0.0.1', port: 1, peers: [] }, passEnv: ['GIT_TRACE'],
  projects: { demo: { git: ORIGIN, base, lockfile: 'lock.txt', install: node('-e', "console.log('installed')"), installTimeout: 60,
    recipes: { ok: { steps: [node('ok.mjs')], timeout: 60 } } } } }));
const one = (c: ReturnType<typeof cfg>, id: number, slot: number) =>
  runJob({ id, project: 'demo', recipe: 'ok', sha: SHA, params: {} }, { cfg: c, home: HOME, slot, stop: new AbortController().signal });
/** The clones git was asked for in the trace, as lines of "git clone ...". */
const clones = () => (existsSync(TRACE) ? readFileSync(TRACE, 'utf8') : '').split('\n').filter((l) => /\bgit\b.*\bclone\b/.test(l) && /built-in|run_command|exec/.test(l));
const fromOrigin = () => clones().filter((l) => l.includes('origin.git')).length;

test('four slots starting together on a fresh runner clone origin once and each end passed', { timeout: 180_000 }, async () => {
  process.env.GIT_TRACE = TRACE;
  try {
    const base = join(TMP, 'r1');
    const c = cfg(base);
    const done = await Promise.all([1, 2, 3, 4].map((slot) => one(c, 910000 + slot, slot)));
    assert.deepEqual(done.map((d) => d?.state), ['passed', 'passed', 'passed', 'passed'], done.map((d) => d?.summary).join(' | '));
    for (const slot of [1, 2, 3, 4]) assert.ok(existsSync(join(base, `demo-${slot}`, '.git')), `slot ${slot} has its clone`);
    assert.equal(fromOrigin(), 1, `one network clone, not one per slot:\n${clones().join('\n')}`);
    // each slot still reads runner.json's URL, not the cache's
    for (const slot of [1, 2, 3, 4])
      assert.equal(execFileSync('git', ['config', 'remote.origin.url'], { cwd: join(base, `demo-${slot}`), env, encoding: 'utf8' }).trim(), c.projects.demo!.repos.main!.git);
  } finally { delete process.env.GIT_TRACE; }
});

test('a slot that comes later reuses the cache: no second clone from origin', { timeout: 120_000 }, async () => {
  process.env.GIT_TRACE = TRACE;
  try {
    const before = fromOrigin();
    const base = join(TMP, 'r1'); // the cache of the first test is still there
    rmSync(join(base, 'demo-4'), { recursive: true, force: true });
    rmSync(join(HOME, 'state', 'demo-4.gitconfig'), { force: true });
    const r = await one(cfg(base), 910010, 4);
    assert.equal(r?.state, 'passed', r?.summary);
    assert.equal(fromOrigin(), before, 'cloned from the cache, not from origin');
  } finally { delete process.env.GIT_TRACE; }
});

test('a cache a dead clone left half-made (no note of its origin) is removed and made again, never cloned from', { timeout: 120_000 }, async () => {
  const cache = join(HOME, 'state', 'demo.cache');
  rmSync(cache, { recursive: true, force: true });
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, 'HEAD'), 'ref: refs/heads/main\n'); // what git writes first; no objects, no cb-origin
  writeFileSync(join(cache, 'junk'), 'half');
  const base = join(TMP, 'r3');
  const r = await one(cfg(base), 910020, 1);
  assert.equal(r?.state, 'passed', r?.summary);
  assert.ok(existsSync(join(cache, 'cb-origin')), 'made again, and noted');
  assert.ok(!existsSync(join(cache, 'junk')), 'the half-made one is gone');
});

// #6210 (the #6186 follow-up) and the PR 409 review: the cache clone's own limit, no retry of a failed one for a while, and the
// removals and fallbacks pinned.
const cacheOf = () => join(HOME, 'state', 'demo.cache');
const jobLog = (id: number) => readFileSync(join(HOME, 'logs', id + '.log'), 'utf8');
const withOpts = (c: ReturnType<typeof cfg>, id: number, slot: number, opts: object, stop = new AbortController().signal) =>
  runJob({ id, project: 'demo', recipe: 'ok', sha: SHA, params: {} }, { cfg: c, home: HOME, slot, stop, ...opts } as any);

test('a cache clone that runs past its limit is killed and removed, and a slot that comes next is told so at once, not after a clone of its own', { timeout: 180_000 }, async () => {
  process.env.GIT_TRACE = TRACE;
  try {
    rmSync(cacheOf(), { recursive: true, force: true });
    const base = join(TMP, 'r4');
    const c = cfg(base);
    const first = await withOpts(c, 910030, 1, { cacheCloneMs: 1 }); // git cannot finish in a millisecond
    assert.equal(first?.state, 'error');
    assert.match(first!.summary, /could not fetch from origin/, jobLog(910030));
    assert.ok(!existsSync(cacheOf()), 'the timed-out cache is removed');
    // #6312: the log says the limit stopped it (the job's own words stay "could not fetch from origin")
    assert.match(jobLog(910030), /cache clone was stopped at its limit of 1 ms \(CACHE_CLONE_MS\).*not tried again for/, 'the log names the limit');
    const tried = fromOrigin();
    const t = Date.now();
    const second = await withOpts(c, 910031, 2, {}); // default limit, but the failure is minutes old at most
    assert.equal(second?.state, 'error');
    assert.match(second!.summary, /could not fetch from origin/);
    assert.equal(fromOrigin(), tried, 'no second clone of origin:\n' + clones().join('\n'));
    assert.match(jobLog(910031), /cache clone failed .* not tried again for/, 'the log says why');
    assert.match(jobLog(910031), /cache clone failed [^\n]*\(stopped at its limit of 1 ms\)/, 'and that it was the limit that stopped it');
    assert.ok(Date.now() - t < 20_000, 'and it did not wait for a clone');
    // once the wait is over the next slot tries again, and a good clone clears the failure
    const third = await withOpts(c, 910032, 3, { cacheRetryMs: 0 });
    assert.equal(third?.state, 'passed', third?.summary);
    assert.ok(existsSync(join(cacheOf(), 'cb-origin')));
    const fourth = await withOpts(c, 910033, 4, {});
    assert.equal(fourth?.state, 'passed', fourth?.summary);
  } finally { delete process.env.GIT_TRACE; }
});

test('a cache clone cut short by a stop is removed and is not held against the next slot', { timeout: 120_000 }, async () => {
  rmSync(cacheOf(), { recursive: true, force: true });
  const base = join(TMP, 'r5');
  const c = cfg(base);
  const ac = new AbortController();
  const running = withOpts(c, 910040, 1, {}, ac.signal);
  for (let i = 0; i < 400 && !existsSync(cacheOf()); i++) await new Promise((ok) => setTimeout(ok, 5)); // git has made the folder: the clone is running
  ac.abort();
  assert.equal(await running, null, 'a stopped job reports nothing');
  assert.ok(!existsSync(join(cacheOf(), 'cb-origin')), 'no cache is kept from it');
  const next = await withOpts(c, 910041, 2, {});
  assert.equal(next?.state, 'passed', next?.summary); // no wait: a stop is not a failure of origin
});

test('a cache noted with another origin (runner.json moved it) is rebuilt from the new one', { timeout: 120_000 }, async () => {
  const moved = join(TMP, 'moved.git');
  execFileSync('git', ['clone', '-q', '--bare', ORIGIN, moved], { env });
  rmSync(cacheOf(), { recursive: true, force: true });
  const mk = (git: string) => loadConfig(JSON.stringify({ slots: 4, log: { host: '127.0.0.1', port: 1, peers: [] },
    projects: { demo: { git, base: join(TMP, 'r6'), lockfile: 'lock.txt', install: node('-e', "console.log('installed')"), installTimeout: 60, recipes: { ok: { steps: [node('ok.mjs')], timeout: 60 } } } } }));
  const a = await one(mk(ORIGIN), 910050, 1);
  assert.equal(a?.state, 'passed', a?.summary);
  assert.equal(readFileSync(join(cacheOf(), 'cb-origin'), 'utf8').trim(), ORIGIN);
  const b = await one(mk(moved), 910051, 2); // a new slot, runner.json now names the moved origin
  assert.equal(b?.state, 'passed', b?.summary);
  assert.equal(readFileSync(join(cacheOf(), 'cb-origin'), 'utf8').trim(), moved, 'the cache was made again from the new origin');
});

test('a cache that cannot be cloned from is dropped and the slot clones from origin, as before the cache', { timeout: 120_000 }, async () => {
  process.env.GIT_TRACE = TRACE;
  try {
    const base = join(TMP, 'r7');
    const c = cfg(base);
    const a = await one(c, 910060, 1);
    assert.equal(a?.state, 'passed', a?.summary);
    rmSync(join(cacheOf(), 'objects'), { recursive: true, force: true }); // HEAD and the note stay: it looks whole, and is not
    const before = fromOrigin();
    const b = await one(c, 910061, 2);
    assert.equal(b?.state, 'passed', b?.summary);
    assert.ok(fromOrigin() > before, 'the slot cloned from origin:\n' + clones().join('\n'));
    assert.ok(!existsSync(cacheOf()), 'and the broken cache is gone');
    assert.ok(existsSync(join(base, 'demo-2', '.git')));
  } finally { delete process.env.GIT_TRACE; }
});

test('a fresh slot indexes branch history and extends the commit graph after a fetch', async () => {
  const base = join(TMP, 'graph');
  const c = cfg(base);
  const slot = join(base, 'demo-1');
  const chain = join(slot, '.git', 'objects', 'info', 'commit-graphs', 'commit-graph-chain');
  const tips = [];
  for (let i = 0; i < 16; i++) {
    git('commit', '--allow-empty', '-qm', `tip ${i}`);
    tips.push(`${git('rev-parse', 'HEAD')}:refs/heads/topic-${i}`);
  }
  git('push', '-q', 'origin', ...tips);
  const first = await one(c, 910090, 1);
  assert.equal(first?.state, 'passed', first?.summary);
  const initial = readFileSync(chain, 'utf8');
  git('commit', '--allow-empty', '-qm', 'next');
  git('push', '-q', 'origin', 'HEAD:refs/heads/graph-update');
  const next = await one(c, 910091, 1);
  assert.equal(next?.state, 'passed', next?.summary);
  assert.notEqual(readFileSync(chain, 'utf8'), initial);
  const refs = git('-C', slot, 'for-each-ref', '--contains', SHA, '--format=%(refname)', 'refs/remotes/origin/topic-*');
  assert.equal(refs.split('\n').length, tips.length);
});
