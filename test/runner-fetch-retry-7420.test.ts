// #7420: a short network failure ended jobs as errors at once: one failed git fetch was final ("could not fetch from origin", or
// "PR #N has no head on origin ... check the number" though origin never answered). A fetch from origin is now tried again after a
// wait (5 s, then 20 s; shortened here), a pull request is called missing only when origin answered and names none, and a job whose
// origin never answers is handed back to the queue (job_requeue, capped by the board) for another runner. A stop ends a wait at once.
// A local bare origin: a fetch "fails" by a git wrapper (mergeOnMain, the helper) or by moving the origin folder away (runJob).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { handBack, runJob } from '../cli/runner-job.ts';
import { fetchOrigin, mergeOnMain } from '../cli/runner-merge.ts';
import { loadConfig } from '../cli/recipes.ts';

const root = mkdtempSync(join(tmpdir(), 'cb-7420-'));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const work = join(root, 'work'), origin = join(root, 'origin.git'), home = join(root, 'home'), away = join(root, 'origin.away');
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
git('add', '.'); git('commit', '-qm', 'base'); git('push', '-q', 'origin', 'main');
const SHA = git('rev-parse', 'HEAD');
git('checkout', '-q', '-b', 'pr7'); writeFileSync(join(work, 'a.txt'), 'a'); git('add', '.'); git('commit', '-qm', 'pr 7');
git('push', '-q', 'origin', 'pr7'); git('push', '-q', 'origin', 'HEAD:refs/pull/7/head'); git('checkout', '-q', 'main');

// a clone of origin to run mergeOnMain in, through a git function that fails the first N calls of a kind
const slot = join(root, 'slot');
execFileSync('git', ['clone', '-q', origin, slot], { env });
type Fail = { fetch?: number; lsRemote?: number | 'always' };
function wrapped(fail: Fail) {
  const calls = { fetch: 0, lsRemote: 0 };
  const g = async (args: string[]) => {
    if (args[0] === 'fetch' && ++calls.fetch <= (fail.fetch ?? 0)) return { code: 128, out: 'fatal: unable to access origin' };
    if (args[0] === 'ls-remote' && (++calls.lsRemote, fail.lsRemote === 'always' || calls.lsRemote <= (fail.lsRemote ?? 0))) return { code: 128, out: 'fatal: unable to access origin' };
    const r = spawnSync('git', args, { cwd: slot, env, encoding: 'utf8' });
    return { code: r.status, out: r.stdout };
  };
  return { g, calls };
}
const WAITS = [30, 30];

test('#7420: a fetch that fails once and then works goes on, and says it tried again', async () => {
  const lines: string[] = [];
  const { g, calls } = wrapped({ fetch: 1 });
  const r = await fetchOrigin(g, ['fetch', '--no-tags', 'origin', '+refs/heads/*:refs/remotes/origin/*'], new AbortController().signal, (l) => lines.push(l), WAITS);
  assert.equal(r.code, 0);
  assert.equal(calls.fetch, 2);
  assert.match(lines.join('\n'), /fetch failed, trying again in 30 ms/);
  // the real waits: 5 s, then 20 s, as the log says them
  const said: string[] = [];
  const stop = new AbortController();
  const p = fetchOrigin(wrapped({ fetch: 9 }).g, ['fetch', 'origin'], stop.signal, (l) => { said.push(l); stop.abort(); });
  await p;
  assert.match(said[0] ?? '', /fetch failed, trying again in 5 s/);
});

test('#7420: a PR head fails to fetch once: mergeOnMain tries again and merges', async () => {
  const lines: string[] = [];
  const t = await mergeOnMain(wrapped({ fetch: 1 }).g, [7], new AbortController().signal, { waits: WAITS, log: (l) => lines.push(l) });
  assert.ok(t && !('error' in t), JSON.stringify(t));
  assert.match(lines.join('\n'), /trying again/);
});

test('#7420: a pull request origin answers it does not have is an error after one try, with its own words', async () => {
  const { g, calls } = wrapped({ fetch: 1 });
  const t = await mergeOnMain(g, [99], new AbortController().signal, { waits: WAITS, log: () => {} });
  assert.ok(t && 'error' in t, JSON.stringify(t));
  assert.match(t.error, /no such pull request/);
  assert.ok(!('unreachable' in t));
  assert.equal(calls.fetch, 1, 'no second try for a pull request origin says it does not have');
});

test('#7420: a PR head while origin never answers is no "check the number": it is unreachable, after 3 tries', async () => {
  const { g, calls } = wrapped({ fetch: 9, lsRemote: 'always' });
  const t = await mergeOnMain(g, [7], new AbortController().signal, { waits: WAITS, log: () => {} });
  assert.ok(t && 'error' in t, JSON.stringify(t));
  assert.equal((t as { unreachable?: true }).unreachable, true);
  assert.doesNotMatch(t.error, /check the number/);
  assert.equal(calls.fetch, 3);
});

// runJob: the slot clone is made first (origin there), then origin goes away for the job under test
const cfg = loadConfig(JSON.stringify({ slots: 1, log: { host: '127.0.0.1', port: 1, peers: [] }, projects: {
  demo: { base: join(root, 'slots'), git: origin, lockfile: 'lock.txt', install: ['node', '-e', 'void 0'], installTimeout: 60,
    recipes: { ok: { steps: [['node', 'ok.mjs']], timeout: 60 } } } } }));
let seq = 742000;
const job = (stop: AbortSignal, waits: number[]) => runJob({ id: ++seq, project: 'demo', recipe: 'ok', sha: SHA, params: {} },
  { cfg, home, slot: 1, stop, fetchWaitsMs: waits, name: 'r7420' });
const logOf = (id: number) => (existsSync(join(home, 'logs', `${id}.log`)) ? readFileSync(join(home, 'logs', `${id}.log`), 'utf8') : '');
const until = async (ok: () => boolean, ms = 30_000) => { const end = Date.now() + ms; while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 20)); };

test('#7420: runJob: the slot is made while origin answers', { timeout: 120_000 }, async () => {
  const r = await job(new AbortController().signal, WAITS);
  assert.equal(r?.state, 'passed', r?.summary);
});

test('#7420: runJob: origin back after one failed fetch: the job passes', { timeout: 120_000 }, async () => {
  renameSync(origin, away);
  try {
    const p = job(new AbortController().signal, [2_000, 2_000]);
    const id = seq;
    await until(() => /fetch failed, trying again/.test(logOf(id)));
    renameSync(away, origin);
    const r = await p;
    assert.equal(r?.state, 'passed', r?.summary);
  } finally { if (existsSync(away)) renameSync(away, origin); }
});

// R3's NO-GO #1946: origin lists its refs (ls-remote HEAD answers) while a fetch's transfer fails. That answer must not cut the tries
// short: the fetch is tried again in place, and a warm slot keeps its clone and its install
test('#7420: runJob: origin answers but the first fetch fails: tried again in place, the slot and its install kept', { timeout: 120_000 }, async () => {
  const marker = join(root, 'slots', 'demo-1', 'node_modules', 'kept.txt');
  mkdirSync(dirname(marker), { recursive: true });
  writeFileSync(marker, '1');
  // a new commit on origin whose commit object is held back: ls-remote lists the ref, a fetch cannot transfer it
  writeFileSync(join(work, 'b.txt'), 'next');
  git('add', '.'); git('commit', '-qm', 'next'); git('push', '-q', 'origin', 'main');
  const next = git('rev-parse', 'HEAD');
  const obj = join(origin, 'objects', next.slice(0, 2), next.slice(2)), held = `${obj}.held`;
  assert.ok(existsSync(obj), 'the pushed commit is a loose object in origin');
  renameSync(obj, held);
  try {
    const p = runJob({ id: ++seq, project: 'demo', recipe: 'ok', sha: next, params: {} },
      { cfg, home, slot: 1, stop: new AbortController().signal, fetchWaitsMs: [2_000, 2_000], name: 'r7420' });
    const id = seq;
    await until(() => /fetch failed, trying again/.test(logOf(id)), 15_000);
    renameSync(held, obj);
    const r = await p;
    assert.equal(r?.state, 'passed', `${r?.summary}\n${logOf(id)}`);
    // (until() gives up quietly: the retry must really have happened, not the object come back before the first fetch)
    assert.match(logOf(id), /fetch failed, trying again/);
    assert.ok(existsSync(marker), 'the slot and its install were kept');
  } finally { if (existsSync(held)) renameSync(held, obj); }
});

test('#7420: runJob: an origin that never answers hands the job back, naming the runner', { timeout: 120_000 }, async () => {
  renameSync(origin, away);
  try {
    const r = await job(new AbortController().signal, WAITS);
    assert.ok(r, 'a result');
    assert.deepEqual(r.requeue, { origin: true });
    assert.equal(r.state, 'error');
    assert.match(r.summary, /origin could not be reached from r7420/);
    assert.equal(logOf(seq).match(/fetch failed, trying again/g)?.length, 2, logOf(seq));
  } finally { renameSync(away, origin); }
});

test('#7420: runJob: a cancel during the wait ends the job at once', { timeout: 120_000 }, async () => {
  renameSync(origin, away);
  try {
    const stop = new AbortController();
    const p = job(stop.signal, [60_000, 60_000]);
    const id = seq;
    await until(() => /fetch failed, trying again/.test(logOf(id)));
    const at = Date.now();
    stop.abort();
    assert.equal(await p, null);
    assert.ok(Date.now() - at < 10_000, 'the wait ended with the cancel');
  } finally { renameSync(away, origin); }
});

test('#7420: an origin hand-back goes to the board as a counted requeue; the 4th ends the job', async () => {
  const asked: unknown[] = [];
  const said: string[] = [];
  const r = { state: 'error' as const, exit_code: null, summary: 'error: origin could not be reached from r7420', requeue: { origin: true as const } };
  const board = (answer: string) => (async (fn: string, args: unknown) => { asked.push([fn, args]); return answer; }) as never;
  assert.equal(await handBack(board('queued'), 'r7420', 5, 2, r, (m) => said.push(m)), true);
  assert.deepEqual(asked[0], ['job_requeue', { id: 5, runner: 'r7420', claim_no: 2, reason: 'origin could not be reached from r7420: the job waits in the queue for another try' }]);
  assert.match(said[0] ?? '', /back in the queue/);
  assert.equal(await handBack(board('cap'), 'r7420', 5, 2, r, (m) => said.push(m)), false);
});
