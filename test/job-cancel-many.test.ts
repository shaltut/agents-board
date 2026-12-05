// #6430: cancel queued jobs in bulk (by sha, by card, or a requester's superseded heads), with the permissions of cb job cancel.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { postgres, freshDb, TEST_URL } from './helpers.ts';
import { runCb } from './cb-run.ts';
import { help } from '../cli/help.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
const conn = (app: string) => { const c = postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: app } }); clients.push(c); return c; };

// demo: lead orch@pc, builders B1@mac and B2@mac; other: lead orch2@pc and builder O1@mac. One runner offers test for both.
async function setup() {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo'), cb.ensure_project('other')`;
  await sql`update cb.projects set squad = '{"roles": {"builder": {}}}'::jsonb`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values
    ('mac','p2','B1@mac','demo','builder'), ('mac','p3','B2@mac','demo','builder'), ('pc','p4','orch@pc','demo','lead'),
    ('mac','p5','O1@mac','other','builder'), ('pc','p6','orch2@pc','other','lead')`;
  const runner = conn('cb-runner/test');
  const recipe = (project: string) => ({ project, recipe: 'test', params: {}, db: false });
  await runner`select cb.runner_hello('pc', 'http://127.0.0.1:1', ${runner.json([recipe('demo'), recipe('other')] as any)})`;
  const session = conn('claude-session');
  const add = (actor: string, sha: string, o: { project?: string; card?: number | null; recipe?: string } = {}) =>
    session`select cb.job_add(${o.project ?? 'demo'}, ${o.recipe ?? 'test'}, ${sha}, '{}'::jsonb, ${o.card ?? null}, ${actor}) as r`.then((r: any) => Number(r[0].r.id));
  const many = (actor: string, a: { sha?: string; card?: number; stale?: boolean } = {}) =>
    (actor === 'ahmed' ? sql : session)`select cb.job_cancel_many(${a.sha ?? null}, ${a.card ?? null}, ${a.stale ?? false}, ${actor}) as r`.then((r: any) => r[0].r);
  const state = async (id: number) => (await sql`select state from cb.jobs where id = ${id}`)[0].state;
  const card = async (title: string) => Number((await sql`select cb.task_add('demo', ${title}, actor => 'orch@pc') as id`)[0].id);
  return { sql, runner, session, add, many, state, card };
}
const ids = (rows: any[]) => rows.map((r) => Number(r.id)).sort((a, b) => a - b);

test('by sha (a prefix): the requester cancels its own queued jobs, and the others are named as left, not refused', async () => {
  const { add, many, state } = await setup();
  const a1 = await add('B1@mac', 'abcdef1111'), a2 = await add('B1@mac', 'abcdef1111'), b = await add('B1@mac', 'fedcba2222'), c = await add('B2@mac', 'abcdef1999');
  const r = await many('B1@mac', { sha: 'abcdef1' });
  assert.deepEqual(ids(r.cancelled), [a1, a2]);
  assert.deepEqual(ids(r.left), [c]);
  assert.deepEqual([await state(a1), await state(a2), await state(b), await state(c)], ['cancelled', 'cancelled', 'queued', 'queued']);
});

test('by sha: the lead of the project cancels every requester\'s, and Ahmed too; a stranger cancels nothing', async () => {
  const { add, many, state } = await setup();
  const j = [await add('B1@mac', 'abcdef1111'), await add('B2@mac', 'abcdef1222')];
  const none = await many('orch2@pc', { sha: 'abcdef1' }); // the lead of another project
  assert.deepEqual(none.cancelled, []);
  assert.deepEqual(ids(none.left), j);
  const r = await many('orch@pc', { sha: 'abcdef1' });
  assert.deepEqual(ids(r.cancelled), j);
  assert.deepEqual(r.left, []);
  const k = await add('B1@mac', 'abcdef1333');
  assert.deepEqual(ids((await many('ahmed', { sha: 'abcdef1' })).cancelled), [k]);
  assert.equal(await state(k), 'cancelled');
});

test('a lead cancels only its own project\'s jobs, even when another project queued the same sha', async () => {
  const { add, many, state } = await setup();
  const mine = await add('B1@mac', 'abcdef1111'), theirs = await add('O1@mac', 'abcdef1111', { project: 'other' });
  const r = await many('orch@pc', { sha: 'abcdef1' });
  assert.deepEqual(ids(r.cancelled), [mine]);
  assert.deepEqual(ids(r.left), [theirs]);
  assert.equal(await state(theirs), 'queued');
});

test('by card: the jobs queued for that card; running and ended jobs are left alone', async () => {
  const { sql, runner, add, many, state, card } = await setup();
  const c1 = await card('one'), c2 = await card('two');
  const q1 = await add('B1@mac', 'aaaaaaa1', { card: c1 }), q2 = await add('B1@mac', 'bbbbbbb2', { card: c1 }), other = await add('B1@mac', 'ccccccc3', { card: c2 });
  const run = (await runner`select cb.job_claim('pc', false) as j`)[0].j; // the oldest: q1 runs
  assert.equal(Number(run.id), q1);
  const r = await many('B1@mac', { card: c1 });
  assert.deepEqual(ids(r.cancelled), [q2]);
  assert.deepEqual([await state(q1), await state(q2), await state(other)], ['running', 'cancelled', 'queued']);
  await sql`update cb.jobs set state = 'passed', finished_at = now() where id = ${q1}`;
  assert.deepEqual((await many('B1@mac', { card: c1 })).cancelled, []);
});

test('--mine-stale: a requester\'s queued job with a newer one of its own at another sha (same recipe and card) goes; the newest and the others stay', async () => {
  const { add, many, state, card } = await setup();
  const c1 = await card('one'), c2 = await card('two');
  const old1 = await add('B1@mac', 'aaaaaaa1', { card: c1 }), old2 = await add('B1@mac', 'bbbbbbb2', { card: c1 }), tip = await add('B1@mac', 'ccccccc3', { card: c1 });
  const sameSha = await add('B1@mac', 'ccccccc3', { card: c1 }); // the same head again is not superseded by itself
  const otherCard = await add('B1@mac', 'ddddddd4'), mate = await add('B2@mac', 'eeeeeee5', { card: c1 });
  const r = await many('B1@mac', { stale: true });
  assert.deepEqual(ids(r.cancelled), [old1, old2]);
  assert.deepEqual([await state(tip), await state(sameSha), await state(otherCard), await state(mate)], ['queued', 'queued', 'queued', 'queued']);
  // a newer job that was itself cancelled supersedes nothing
  const n1 = await add('B1@mac', 'fffffff6', { card: c2 }), n2 = await add('B1@mac', 'aaaaaaa7', { card: c2 });
  await many('B1@mac', { sha: 'aaaaaaa7' });
  assert.deepEqual((await many('B1@mac', { stale: true })).cancelled, []);
  assert.equal(await state(n1), 'queued');
  assert.equal(await state(n2), 'cancelled');
});

test('exactly one selector, and a sha that looks like one', async () => {
  const { many } = await setup();
  await assert.rejects(many('B1@mac'), /one of --sha, --card orusage: cb job cancel <id> | --sha <sha> | --card <id> | --mine-stale/);
  await assert.rejects(many('B1@mac', { sha: 'abcdef1', stale: true }), /one of --sha, --card orusage: cb job cancel <id> | --sha <sha> | --card <id> | --mine-stale/);
  await assert.rejects(many('B1@mac', { sha: 'xyz' }), /sha must be 7 to 40 hex characters/);
  await assert.rejects(many('B1@mac', { sha: 'abc' }), /sha must be 7 to 40 hex characters/);
});

test('cb job cancel --sha / --card / --mine-stale prints what it cancelled and what it left; help names the flags', async () => {
  const { add, state, card } = await setup();
  const c1 = await card('one');
  const a = await add('B1@mac', 'abcdef1111', { card: c1 }), b = await add('B2@mac', 'abcdef1999');
  const env = { HERDR_PANE_ID: 'p2', CB_MACHINE: 'mac', CB_ACTOR: '' };
  const r = runCb(['job', 'cancel', '--sha', 'abcdef1'], env);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, new RegExp(`cancelled #${a} demo test at abcdef1 by B1@mac \\(card #${c1}\\)`));
  assert.match(r.out, new RegExp(`left #${b} demo test at abcdef1 by B2@mac`));
  assert.match(r.out, /1 cancelled, 1 left/);
  assert.equal(await state(b), 'queued');
  assert.match(runCb(['job', 'cancel', '--card', String(c1)], env).out, /no queued job matches/);
  assert.match(runCb(['job', 'cancel', '--mine-stale'], env).out, /no queued job matches/);
  assert.match(runCb(['job', 'cancel'], env).err, /usage: cb job cancel <id> \| --sha <sha> \| --card <id> \| --mine-stale/);
  assert.match(runCb(['job', 'cancel', '12', '--sha', 'abcdef1'], env).err, /usage: cb job cancel/);
  const text = JSON.stringify(help('job'));
  for (const w of ['--sha <sha>', '--card <id>', '--mine-stale']) assert.ok(text.includes(w), w);
});

test('job_supersede: the runner holding a running job ends it cancelled with the reason, and tells the requester; no one else can', async () => {
  const { sql, runner, session, add, state } = await setup();
  const id = await add('B1@mac', 'abcdef1111');
  assert.equal((await runner`select cb.job_supersede(${id}, 'pc', 'superseded: branch feat is now at abc1234') as ok`)[0].ok, false, 'queued, not running');
  await runner`select cb.job_claim('pc', false)`;
  await assert.rejects(session`select cb.job_supersede(${id}, 'pc', 'x')`, /only the runner/);
  assert.equal((await runner`select cb.job_supersede(${id}, 'other-pc', 'x') as ok`)[0].ok, false, 'not this runner\'s job');
  await assert.rejects(runner`select cb.job_supersede(${id}, 'pc', 'mail user@example.org now')`, /looks like/);
  assert.equal(await state(id), 'running');
  assert.equal((await runner`select cb.job_supersede(${id}, 'pc', 'superseded: branch feat is now at abc1234') as ok`)[0].ok, true);
  const [j] = await sql`select state, summary, finished_at from cb.jobs where id = ${id}`;
  assert.equal(j.state, 'cancelled');
  assert.equal(j.summary, 'superseded: branch feat is now at abc1234');
  assert.ok(j.finished_at);
  const told = await sql`select summary from cb.events where summary like ${`%job #${id}%`} order by id desc limit 3`;
  assert.ok(told.some((e: any) => /cancelled/.test(e.summary) && /superseded: branch feat/.test(e.summary)), JSON.stringify(told));
  assert.equal((await runner`select cb.job_supersede(${id}, 'pc', 'again') as ok`)[0].ok, false, 'already ended');
});
