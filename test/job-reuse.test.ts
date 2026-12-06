// #6802: cb.job_add returns the job already queued or running for the same check (project, repo, recipe, sha, parameters, train),
// whoever asked, and one that passed at the same sha within 3 hours, instead of queueing a duplicate. A PR or train job is reused
// only while queued (its heads are read when it starts). Never a failed or cancelled one; --fresh always queues a new run. Whoever
// followed a job is told its end, as its requester is.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { postgres, freshDb, TEST_URL } from './helpers.ts';
import { runCb } from './cb-run.ts';
import { COMMANDS } from '../cli/help.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
const conn = (app: string) => { const c = postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: app } }); clients.push(c); return c; };
const RECIPES = [{ project: 'demo', recipe: 'test', params: { files: { min: 0, max: 20 } }, db: false }];

async function setup() {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`update cb.projects set squad = '{"roles": {"builder": {}, "reviewer": {}, "qa": {}}}'::jsonb where slug = 'demo'`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values
    ('mac','p2','B1@mac','demo','builder'), ('mac','p3','R1@mac','demo','reviewer'), ('mac','p4','Q1@mac','demo','qa')`;
  const runner = conn('cb-runner/pc');
  const hello = (name: string) => runner`select cb.runner_hello(${name}, 'http://127.0.0.1:1', ${runner.json(RECIPES as any)}, caps => ${runner.json(['pr', 'localmerge', 'fresh', 'train'])})`;
  await hello('pc'); await hello('pc2');
  const session = conn('claude-session');
  type Add = { sha?: string | null; files?: string[]; pr?: number | null; pin?: string | null; fresh?: boolean; train?: number[] | null; recipe?: string; repo?: string | null };
  const add = (actor: string, o: Add = {}) => {
    const train = o.train ? session.json(o.train) : null;
    const files = o.train ? session.json(Object.fromEntries(o.train.map((n) => [String(n), [`f${n}.ts`]]))) : null;
    return session`select cb.job_add('demo', ${o.recipe ?? 'test'}, ${o.sha === undefined ? 'abcdef1234' : o.sha}, ${session.json({ files: o.files ?? ['a.test.ts'] })}, null, ${actor},
      ${o.repo ?? null}, ${o.pin ?? null}, ${o.pr ?? null}::int, ${o.fresh ?? false}, ${train}, ${files}) as r`.then((r: any) => r[0].r);
  };
  const claim = (name = 'pc') => runner`select cb.job_claim(${name}, true) as j`.then((r: any) => r[0].j);
  const finish = (id: number, state: string, name = 'pc') => runner`select cb.job_finish(${id}, ${name}, ${state}, ${state === 'passed' ? 0 : 1}, 'x')`;
  const count = async () => Number((await sql`select count(*) from cb.jobs`)[0].count);
  return { sql, session, runner, add, claim, finish, count };
}

test('the same check queued by another seat is that job: no second row, the reply says so', async () => {
  const { add, count } = await setup();
  const a = await add('B1@mac');
  assert.equal(a.same, undefined, 'a new job is no reuse');
  const b = await add('R1@mac');
  assert.equal(b.id, a.id);
  assert.equal(b.same, true);
  assert.equal(b.state, 'queued');
  assert.equal((await add('B1@mac')).id, a.id, 'the requester again too');
  assert.equal(await count(), 1);
});

test('a running job is reused; another file list (or the same files in another order) or another sha is not', async () => {
  const { add, claim, count } = await setup();
  const a = await add('B1@mac', { files: ['a.test.ts', 'b.test.ts'] });
  await claim();
  const b = await add('Q1@mac', { files: ['a.test.ts', 'b.test.ts'] });
  assert.deepEqual([b.id, b.same, b.state], [a.id, true, 'running']);
  assert.notEqual((await add('Q1@mac', { files: ['b.test.ts', 'a.test.ts'] })).id, a.id, 'a list in another order is another run of the tool');
  assert.notEqual((await add('Q1@mac', { files: ['c.test.ts'] })).id, a.id);
  assert.notEqual((await add('Q1@mac', { files: ['a.test.ts', 'b.test.ts'], sha: 'abcdef9999' })).id, a.id);
  assert.equal(await count(), 4);
});

// #6802 review: each runner has its own runner.json and OS, and --runner asks for that machine: a pinned caller is served only
// by a job queued with the same pin, or one running on or passed by that runner. An unpinned caller takes any of them
test('a pin to another runner is not the same check: a pass on pc does not serve a pin to pc2', async () => {
  const { add, claim, finish } = await setup();
  const a = await add('B1@mac');
  await claim('pc'); await finish(a.id, 'passed', 'pc');
  const b = await add('R1@mac', { pin: 'pc2' });
  assert.notEqual(b.id, a.id, 'nothing ran on pc2');
  assert.equal(b.same, undefined);
  const c = await add('Q1@mac', { pin: 'pc' });
  assert.deepEqual([c.id, c.same, c.state], [a.id, true, 'passed'], 'it passed on pc');
});

test('a pinned caller follows a queued job with the same pin, or one running on that runner; an unpinned caller follows any', async () => {
  const { add, claim, count } = await setup();
  const a = await add('B1@mac', { pin: 'pc' });
  assert.notEqual((await add('R1@mac', { pin: 'pc2' })).id, a.id, 'queued for another runner');
  assert.equal((await add('Q1@mac', { pin: 'pc' })).id, a.id, 'queued for the same runner');
  assert.equal((await add('Q1@mac')).same, true, 'unpinned: any queued one');
  const z = await add('B1@mac', { files: ['z.test.ts'] });
  assert.notEqual((await add('R1@mac', { files: ['z.test.ts'], pin: 'pc' })).id, z.id, 'an unpinned queued job may go to any runner');
  const n = await count();
  const u = await add('B1@mac', { files: ['u.test.ts'], pin: 'pc' }); // a running one: by the runner that took it
  await (async () => { for (let i = 0; i < 6; i++) { const j = await claim('pc'); if (!j || j.id === u.id) return; } })();
  assert.equal((await add('R1@mac', { files: ['u.test.ts'], pin: 'pc' })).id, u.id, 'running on pc');
  const v = await add('R1@mac', { files: ['u.test.ts'], pin: 'pc2' });
  assert.notEqual(v.id, u.id, 'running on pc, not pc2');
  const w = await add('Q1@mac', { files: ['u.test.ts'] });
  assert.deepEqual([w.same, w.id], [true, u.id], 'unpinned: the running one first');
  assert.ok(await count() > n);
});

// #6802 review (should-fix): an unpinned caller followed the newest match, so a job queued pinned to pc2 (a runner that may be
// paused for hours) won over the same check already running on pc. It now follows a running job first, then an unpinned
// queued one, then the newest pinned one; a pinned caller's rule is unchanged
test('an unpinned caller follows the running job, then an unpinned queued one, before a newer job pinned to another runner', async () => {
  const { add, claim } = await setup();
  const u = await add('B1@mac', { files: ['u.test.ts'] });
  assert.equal((await claim('pc')).id, u.id);
  const v = await add('R1@mac', { files: ['u.test.ts'], pin: 'pc2' });
  assert.notEqual(v.id, u.id, 'a pin to pc2 is not served by pc');
  const w = await add('Q1@mac', { files: ['u.test.ts'] });
  assert.deepEqual([w.id, w.same, w.state], [u.id, true, 'running'], 'the run already under way, not the job waiting for pc2');
  // nothing running: an unpinned queued job before a newer pinned one; only pinned ones: the newest
  const q = await add('B1@mac', { files: ['q.test.ts'] });
  const q2 = await add('R1@mac', { files: ['q.test.ts'], pin: 'pc2' });
  assert.equal((await add('Q1@mac', { files: ['q.test.ts'] })).id, q.id);
  const p1 = await add('B1@mac', { files: ['p.test.ts'], pin: 'pc' });
  const p2 = await add('R1@mac', { files: ['p.test.ts'], pin: 'pc2' });
  assert.equal((await add('Q1@mac', { files: ['p.test.ts'] })).id, p2.id, 'the newest pinned one');
  assert.equal((await add('Q1@mac', { files: ['p.test.ts'], pin: 'pc' })).id, p1.id, 'a pinned caller: its own pin, as before');
  void q2;
});
test('a PR caller without --fresh never follows a --fresh PR job', async () => {
  const { add } = await setup();
  const a = await add('B1@mac', { sha: null, pr: 21, fresh: true });
  const b = await add('R1@mac', { sha: null, pr: 21 });
  assert.notEqual(b.id, a.id);
  assert.equal(b.same, undefined);
  assert.equal((await add('Q1@mac', { sha: null, pr: 21 })).id, b.id, 'the plain one is reused');
});

// job_finish takes no queue lock: a job can end between job_add's read and its follower write. Here the end is held open in a
// transaction that locks the row, so the follower write waits on it and sees it ended
async function endWhileAdding(state: 'passed' | 'failed') {
  const { sql, add, claim } = await setup();
  const a = await add('B1@mac', { files: [`end-${state}.test.ts`] });
  await claim('pc');
  let adding: Promise<any> | undefined;
  await sql.begin(async (tx: any) => {
    await tx`update cb.jobs set state = ${state}, finished_at = now(), exit_code = ${state === 'passed' ? 0 : 1} where id = ${a.id}`;
    adding = add('R1@mac', { files: [`end-${state}.test.ts`] });
    for (let i = 0; i < 100; i++) {
      const [w] = await sql`select count(*)::int as n from pg_stat_activity where application_name = 'claude-session' and wait_event_type = 'Lock'`;
      if (w.n > 0) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('job_add never waited on the ending job');
  });
  const r = await adding!;
  const [row] = await sql`select followers from cb.jobs where id = ${a.id}`;
  return { a, r, followers: row.followers };
}

test('a job that passes while it is being followed: the pass is reused, nobody is left following an ended job', async () => {
  const { a, r, followers } = await endWhileAdding('passed');
  assert.deepEqual([r.id, r.same, r.state], [a.id, true, 'passed']);
  assert.deepEqual(followers, []);
});

test('a job that fails while it is being followed: a new job is queued, nobody is left following the failed one', async () => {
  const { a, r, followers } = await endWhileAdding('failed');
  assert.notEqual(r.id, a.id);
  assert.equal(r.same, undefined);
  assert.deepEqual(followers, []);
});

test('a pass at the same sha within 3 hours is reused; an older one, a failed or a cancelled one is not', async () => {
  const { sql, add, claim, finish } = await setup();
  const a = await add('B1@mac');
  await claim(); await finish(a.id, 'passed');
  const b = await add('R1@mac');
  assert.deepEqual([b.id, b.same, b.state], [a.id, true, 'passed']);
  await sql`update cb.jobs set finished_at = now() - interval '3 hours 1 minute' where id = ${a.id}`;
  const c = await add('R1@mac');
  assert.notEqual(c.id, a.id, 'over 3 hours old');
  await claim(); await finish(c.id, 'failed');
  const d = await add('Q1@mac');
  assert.notEqual(d.id, c.id, 'never a failed one');
  await sql`select cb.job_cancel(${d.id}, 'Q1@mac')`;
  const e = await add('Q1@mac');
  assert.notEqual(e.id, d.id, 'never a cancelled one');
  assert.equal(e.same, undefined);
});

test('--fresh always queues a new run, on a commit too', async () => {
  const { add, claim, finish, count } = await setup();
  const a = await add('B1@mac');
  assert.notEqual((await add('R1@mac', { fresh: true })).id, a.id, 'not even the queued one');
  await claim(); await finish(a.id, 'passed');
  const b = await add('R1@mac', { fresh: true, files: ['q.test.ts'] });
  assert.equal(b.same, undefined);
  assert.equal(await count(), 3);
});

test('a PR job is reused only while queued: once it runs, or after it passed, the head may have moved', async () => {
  const { add, claim, finish } = await setup();
  const a = await add('B1@mac', { sha: null, pr: 12 });
  const b = await add('R1@mac', { sha: null, pr: 12 });
  assert.deepEqual([b.id, b.same], [a.id, true]);
  assert.notEqual((await add('R1@mac', { sha: null, pr: 13 })).id, a.id, 'another PR');
  await claim(); // takes PR 12 (the lowest)
  const c = await add('Q1@mac', { sha: null, pr: 12 });
  assert.notEqual(c.id, a.id, 'running: it may be testing an older head');
  await finish(a.id, 'passed');
  const d = await add('Q1@mac', { sha: null, pr: 12 });
  assert.equal(d.id, c.id, 'the queued one queued just now is reused');
});

test('a train is reused only while queued, and only the same PRs in the same order', async () => {
  const { add, claim } = await setup();
  const a = await add('B1@mac', { sha: null, train: [12, 13] });
  assert.equal((await add('R1@mac', { sha: null, train: [12, 13] })).id, a.id);
  assert.notEqual((await add('R1@mac', { sha: null, train: [13, 12] })).id, a.id, 'another merge order');
  await claim();
  assert.notEqual((await add('Q1@mac', { sha: null, train: [12, 13] })).id, a.id);
});

test('whoever followed a job is told its end, once, as the requester is', async () => {
  const { sql, add, claim, finish } = await setup();
  const a = await add('B1@mac');
  await add('R1@mac'); await add('R1@mac'); await add('Q1@mac'); await add('B1@mac');
  await claim(); await finish(a.id, 'passed');
  const told = await sql`select data->>'to' as who from cb.events where kind = 'message' and summary like ${`job #${a.id} %`} order by 1`;
  assert.deepEqual(told.map((t: any) => t.who), ['B1@mac', 'Q1@mac', 'R1@mac']);
});

test('a cancel by the requester still tells those who followed it', async () => {
  const { sql, add } = await setup();
  const a = await add('B1@mac');
  await add('R1@mac');
  await sql`select cb.job_cancel(${a.id}, 'B1@mac')`;
  const told = await sql`select data->>'to' as who from cb.events where kind = 'message' and summary like ${`job #${a.id} %`} order by 1`;
  assert.deepEqual(told.map((t: any) => t.who), ['R1@mac'], 'not the one who cancelled it');
});

test('a bulk cancel tells those who followed a cancelled job too', async () => {
  const { sql, add } = await setup();
  const a = await add('B1@mac', { files: ['bulk.test.ts'] });
  await add('R1@mac', { files: ['bulk.test.ts'] });
  await sql`select cb.job_cancel_many(${'abcdef1234'}, null, false, 'B1@mac')`;
  const told = await sql`select data->>'to' as who, summary from cb.events where kind = 'message' and summary like ${`%#${a.id}%`}`;
  assert.deepEqual(told.map((t: any) => t.who), ['R1@mac']);
  assert.match(told[0].summary, /that you followed/);
});

test('two adds at once make one job (the queue lock)', async () => {
  const { add, count } = await setup();
  const [a, b] = await Promise.all([add('B1@mac', { files: ['race.test.ts'] }), add('R1@mac', { files: ['race.test.ts'] })]);
  assert.equal(a.id, b.id);
  assert.equal(await count(), 1);
});

// the CLI: "same check as job #N (<state>): following it"; --wait follows that job; a reused pass prints its result
const env = (pane: string) => ({ HERDR_PANE_ID: pane, CB_MACHINE: 'mac', CB_ACTOR: '' });
test('cb run says it follows the same check, and --wait follows it to its end', async () => {
  const { add, claim, finish } = await setup();
  const a = await add('B1@mac', { files: ['cli.test.ts'] });
  const r = runCb(['run', 'test', '--sha', 'abcdef1234', '--files', 'cli.test.ts'], env('p3'));
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim(), `same check as job #${a.id} (queued): following it`);
  await claim(); await finish(a.id, 'passed');
  const w = runCb(['run', 'test', '--sha', 'abcdef1234', '--files', 'cli.test.ts', '--wait'], env('p4'));
  assert.equal(w.code, 0, w.err);
  assert.match(w.out, new RegExp(`^same check as job #${a.id} \\(passed\\): following it\\n`));
  assert.match(w.out, new RegExp(`job #${a.id} test at abcdef1: passed`));
  const plain = runCb(['run', 'test', '--sha', 'abcdef1234', '--files', 'cli.test.ts'], env('p4'));
  assert.match(plain.out, new RegExp(`job #${a.id} test at abcdef1: passed`), 'a reused pass prints its result: no message will come');
  const fresh = runCb(['run', 'test', '--sha', 'abcdef1234', '--files', 'cli.test.ts', '--fresh'], env('p4'));
  assert.match(fresh.out, /^job #\d+ queued/, '--fresh on a commit is taken now and queues a new run');
});

test('help: every cb run usage line takes --fresh, the train one too (it forces a new run there as well)', () => {
  const lines = COMMANDS.run!.use.split('\n');
  assert.ok(lines.some((l) => l.includes('--train')), 'a train line');
  for (const l of lines) assert.match(l, /\[--fresh\]/, l);
});