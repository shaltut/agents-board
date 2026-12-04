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
