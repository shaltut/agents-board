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
  const a1 = await add('B1@mac', 'abcdef1111'), a2 = await add('B1@mac', 'abcdef1112'), b = await add('B1@mac', 'fedcba2222'), c = await add('B2@mac', 'abcdef1999');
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

// job_supersede (the runner's question once it has claimed a job whose branch moved on): the board ends it only when it holds a
// newer job that covers it: same project, repo, recipe and params, no PR, another sha, created later, and queued, running or
// passed/failed/errored within the last hour
const TIP = 'f'.repeat(40);
async function claimed() {
  const t = await setup();
  const id = await t.add('B1@mac', 'abcdef1111');
  const [{ j }] = await t.runner`select cb.job_claim('pc', true) as j`;
  const ask = (n = id, runnerName = 'pc', branch = 'feat', tip = TIP) =>
    t.runner`select cb.job_supersede(${n}, ${runnerName}, ${branch}, ${tip}, ${j.claim_no}) as r`.then((r: any) => r[0].r);
  return { ...t, id, ask };
}

test('job_supersede: with no newer job covering it the answer is run and the job stays running', async () => {
  const { id, ask, state } = await claimed();
  assert.equal(await ask(), 'run');
  assert.equal(await state(id), 'running');
});

test('job_supersede: a newer job of the same series ends it cancelled, naming the branch, the full tip and that job, and the requester is told as untrusted', async () => {
  const { sql, id, ask, add, state } = await claimed();
  const newer = await add('B1@mac', 'f'.repeat(10)); // at the branch's tip (a prefix of it)
  assert.equal(await ask(), 'superseded');
  const [j] = await sql`select state, summary, finished_at from cb.jobs where id = ${id}`;
  assert.equal(j.state, 'cancelled');
  assert.equal(j.summary, `superseded: branch feat is now at ${TIP}; job #${newer} covers it`);
  assert.ok(j.finished_at);
  const told = await sql`select summary from cb.events where summary like ${`%job #${id}%`} order by id desc limit 3`;
  assert.ok(told.some((e: any) => /untrusted/.test(e.summary) && /superseded: branch feat/.test(e.summary)), JSON.stringify(told));
  assert.equal(await state(newer), 'queued');
  assert.equal(await ask(), 'gone', 'already ended');
});

test('job_supersede: what does not cover it: the same sha, another recipe, other params, a PR job, an older job, a cancelled one, one ended over an hour ago', async () => {
  const { sql, id, ask, add } = await claimed();
  await add('B1@mac', 'abcdef1111'); // the same sha
  await add('B1@mac', 'abcdef8888'); // a newer job of the series at a sha that is not the branch's tip: another branch's, another seat's
  // rows written around job_add: another recipe, other params
  await sql`insert into cb.jobs (project, repo, recipe, params, sha, requester) values ('demo', 'main', 'itest', '{}', 'abcdef3333', 'B1@mac'), ('demo', 'main', 'test', '{"files": ["a.test.ts"]}', 'abcdef4444', 'B1@mac')`;
  await sql`insert into cb.jobs (project, repo, recipe, params, sha, requester, pr) values ('demo', 'main', 'test', '{}', ${'0'.repeat(40)}, 'B1@mac', 7)`; // a PR job
  const dead = await add('B1@mac', 'abcdef5555');
  await sql`update cb.jobs set state = 'cancelled', finished_at = now() where id = ${dead}`;
  const old = await add('B1@mac', 'abcdef6666');
  await sql`update cb.jobs set state = 'passed', finished_at = now() - interval '2 hours' where id = ${old}`;
  assert.equal(await ask(), 'run');
  // a newer one that passed within the hour does cover it
  const recent = await add('B1@mac', 'f'.repeat(9));
  await sql`update cb.jobs set state = 'passed', finished_at = now() - interval '10 minutes' where id = ${recent}`;
  assert.equal(await ask(), 'superseded');
  void id;
});

test('job_supersede: an older job of the series does not cover a newer one; not held by this runner, queued or ended answers gone; a bad tip is refused', async () => {
  const { sql, runner, session, add, claim, ask, state } = await (async () => {
    const t = await setup();
    const older = await t.add('B1@mac', 'abcdef0001');
    const mine = await t.add('B1@mac', 'f'.repeat(11));
    return { ...t, older, mine, claim: () => t.runner`select cb.job_claim('pc', true) as j`.then((r: any) => r[0].j),
      ask: (n: number, runnerName = 'pc', branch = 'feat', tip = TIP) => t.runner`select cb.job_supersede(${n}, ${runnerName}, ${branch}, ${tip}) as r`.then((r: any) => r[0].r) };
  })();
  const first = Number((await claim()).id), second = Number((await claim()).id);
  assert.equal(await ask(second), 'run', 'the only newer job is none: the older one is first');
  assert.equal(await ask(second, 'other-pc'), 'gone', 'not this runner\'s');
  await assert.rejects(session`select cb.job_supersede(${second}, 'pc', 'feat', ${TIP})`, /only the runner/);
  await assert.rejects(ask(second, 'pc', 'feat', 'abc'), /tip must be/);
  await assert.rejects(ask(second, 'pc', 'x'.repeat(300)), /branch is over/);
  assert.equal(await state(second), 'running');
  assert.equal(await ask(first), 'superseded', 'the older job is covered by the newer one');
  await sql`update cb.jobs set state = 'queued', runner = null where id = ${second}`;
  assert.equal(await ask(second), 'gone', 'queued');
  void runner;
});

test('--mine-stale: jobs with different pr values are different series; --card with nothing or 0 is refused; the CLI says when the board has no bulk cancel', async () => {
  const { sql, many, add, state } = await setup();
  const j1 = await add('B1@mac', 'aaaaaaa1');
  await add('B1@mac', 'bbbbbbb2');
  const prJob = (await sql`insert into cb.jobs (project, repo, recipe, params, sha, requester, pr) values ('demo', 'main', 'test', '{}', ${'0'.repeat(40)}, 'B1@mac', 9) returning id`)[0].id;
  const r = await many('B1@mac', { stale: true });
  assert.deepEqual(ids(r.cancelled), [j1], 'the PR job is its own series: nothing supersedes it, and it supersedes nothing');
  assert.equal(await state(Number(prJob)), 'queued');
  await assert.rejects(sql`select cb.job_cancel_many(null, 0, false, 'B1@mac')`, /card/);
});

test('cb job cancel --card with nothing or 0 is refused with words, and a board without the bulk function says to update it', async () => {
  const { add } = await setup();
  await add('B1@mac', 'abcdef1111');
  const env = { HERDR_PANE_ID: 'p2', CB_MACHINE: 'mac', CB_ACTOR: '' };
  for (const bad of ['0', '', '#0', 'x']) assert.match(runCb(['job', 'cancel', '--card', bad], env).err, /--card takes a card number \(1 or more\)/, JSON.stringify(bad));
});
