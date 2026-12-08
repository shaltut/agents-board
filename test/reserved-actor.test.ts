// #7314 step 1: cb.set_actor refuses a NAMED actor that is the board's own: 'board' from any client, 'runner' from any connection but the
// runner's (cb-runner%), 'supervisor' from any but the supervisor's (cb-supervisor%). The board's own SQL (the approval trigger, the runner's
// notices) sets cb.actor itself and still works on a seat's connection. Step 2 (below): github from cb-github% only; relay from no connection (cb.answer_delivered takes the name itself).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { freshDb, postgres, TEST_URL } from './helpers.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
const conn = (app: string) => { const c = postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: app } }); clients.push(c); return c; };
const OWN = /is the board's own name: write as yourself/;

async function setup() {
  const sql = await freshDb(); clients.push(sql); // cb-web
  await sql`select cb.ensure_project('demo')`;
  await sql`update cb.projects set squad = '{"roles": {"builder": {}}}'::jsonb`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values ('mac','p2','B1@mac','demo','builder'), ('mac','p3','B2@mac','demo','builder'), ('pc','p4','orch@pc','demo','lead')`;
  return { sql, seat: conn('claude-session') };
}
const log = (c: any, actor: string) => c`select cb.log('demo', 'a note', null, '{}'::jsonb, ${actor})`;
const tell = (c: any, actor: string) => c`select cb.tell('B2@mac', 'hello', ${actor})`;

test('#7314: a seat cannot write as board, runner or supervisor, with log or tell; its own name and the still-open names work', async () => {
  const { sql, seat } = await setup();
  for (const who of ['board', 'runner', 'supervisor']) {
    await assert.rejects(log(seat, who), OWN);
    await assert.rejects(tell(seat, who), OWN);
    await assert.rejects(log(sql, who), OWN, 'the dashboard connection is no part of the board either');
  }
  await log(seat, 'B1@mac'); await tell(seat, 'B1@mac');
  assert.equal((await sql`select count(*)::int as n from cb.events where actor in ('board', 'runner', 'supervisor') and summary = 'a note'`)[0].n, 0);
});

test('#7314: the runner connection writes as runner, the supervisor connection as supervisor, and neither as the other or as board', async () => {
  const { sql } = await setup();
  const runner = conn('cb-runner/test'), sup = conn('cb-supervisor/test');
  await log(runner, 'runner'); await log(sup, 'supervisor');
  await assert.rejects(log(runner, 'board'), OWN);
  await assert.rejects(log(runner, 'supervisor'), OWN);
  await assert.rejects(log(sup, 'runner'), OWN);
  await assert.rejects(log(sup, 'board'), OWN);
  assert.deepEqual((await sql`select actor from cb.events where summary = 'a note' order by id`).map((r: any) => r.actor), ['runner', 'supervisor']);
});

// the board's own writes from SQL that runs on a seat's connection must keep working, and must not leave the borrowed name behind
test('#7314: the approval trigger asks as board and a lead\'s job cancel tells as runner, both on a seat connection', async () => {
  const { sql, seat } = await setup();
  await sql`update cb.projects set pipeline = true where slug = 'demo'`;
  await sql`insert into cb.tasks (project, title) values ('demo', 'first card')`;
  await seat.begin(async (tx: any) => {
    await tx`select cb.set_actor('B1@mac')`;
    await tx`update cb.tasks set stage = 'approval', status = 'review' where id = 1`;
    const [{ who }] = await tx`select current_setting('cb.actor') as who`;
    assert.equal(who, 'B1@mac', 'cb.actor is put back after the board asked');
  });
  const [qrow] = await sql`select asked_by from cb.questions where approval_for = 1`;
  assert.equal(qrow.asked_by, 'board');

  const runner = conn('cb-runner/test');
  await runner`select cb.runner_hello('pc', 'http://127.0.0.1:1', ${runner.json([{ project: 'demo', recipe: 'test', params: {}, db: false }] as any)})`;
  const [{ r }] = await seat`select cb.job_add('demo', 'test', 'abcdef1111', '{}'::jsonb, null, 'B1@mac') as r`;
  await seat.begin(async (tx: any) => {
    await tx`select cb.job_cancel(${Number(r.id)}, 'orch@pc')`;
    const [{ who }] = await tx`select current_setting('cb.actor') as who`;
    assert.equal(who, 'orch@pc', 'cb.actor is put back after the runner notice');
  });
  // the job's own result notice (cb._job_tell_one)
  const told = await sql`select data ->> 'to' as to_, summary from cb.events where kind = 'message' and actor = 'runner'`;
  assert.equal(told.length, 1);
  assert.equal(told[0].to_, 'B1@mac');
  assert.match(told[0].summary, /^job #\d+ test at abcdef1: cancelled/);
  // and the lead's bulk cancel names who cancelled (cb.job_cancel_many)
  await seat`select cb.job_add('demo', 'test', 'abcdef2222', '{}'::jsonb, null, 'B1@mac')`;
  await seat.begin(async (tx: any) => {
    await tx`select cb.job_cancel_many('abcdef2', null, false, 'orch@pc')`;
    const [{ who }] = await tx`select current_setting('cb.actor') as who`;
    assert.equal(who, 'orch@pc');
  });
  const bulk = await sql`select summary from cb.events where kind = 'message' and actor = 'runner' and summary like '%cancelled your queued job%'`;
  assert.equal(bulk.length, 1);
  assert.match(bulk[0].summary, /^orch@pc cancelled your queued job/);
});

// R4's NO-GO at df59998c: a helper taking the name as an argument is a function any connection can call on the shared role, so it would write as
// runner for a seat. There is none: each notice borrows the name inside the operation that derives its text and recipient.
test('#7314: no function lets a caller choose the borrowed name; the seat still cannot send as the runner by calling the notice functions', async () => {
  const { sql, seat } = await setup();
  assert.equal((await sql`select count(*)::int as n from pg_proc p join pg_namespace s on s.oid = p.pronamespace where s.nspname = 'cb' and p.proname in ('_tell_as', '_log_as')`)[0].n, 0);
  // the one place a seat's call reaches the runner's name is the notice an operation derives: its text and recipient are the operation's
  await assert.rejects(seat`select cb.tell('B2@mac', 'forged', 'runner')`, OWN);
  await assert.rejects(seat`select cb.log('demo', 'forged', null, '{}'::jsonb, 'runner')`, OWN);
  assert.equal((await sql`select count(*)::int as n from cb.events where summary = 'forged'`)[0].n, 0);
});

// R4 on #7314: the borrowed name is put back on the happy path (above); here the notice itself RAISES inside the block that catches it (the
// requester is unknown, so cb.tell refuses): the caller's own name must be back afterwards and the next write must carry it, not 'runner'
test('#7314: a runner notice that fails inside its catching block leaves the caller\'s own name in place for the next write', async () => {
  const { sql, seat } = await setup();
  const runner = conn('cb-runner/test');
  await runner`select cb.runner_hello('pc', 'http://127.0.0.1:1', ${runner.json([{ project: 'demo', recipe: 'test', params: {}, db: false }] as any)})`;
  const [{ r }] = await seat`select cb.job_add('demo', 'test', 'abcdef3333', '{}'::jsonb, null, 'B1@mac') as r`;
  // B1 is gone from the board, so telling it fails: cb.tell raises 'unknown session'
  await sql`delete from cb.sessions where actor = 'B1@mac'`;
  await sql`delete from cb.events where actor = 'B1@mac'`;
  await sql`delete from cb.tasks where assignee = 'B1@mac'`;
  await assert.rejects(seat`select cb.tell('B1@mac', 'probe', 'orch@pc')`, /unknown session B1@mac/, 'the notice really would fail');
  await seat.begin(async (tx: any) => {
    await tx`select cb.set_actor('orch@pc')`;
    const [{ out }] = await tx`select cb.job_cancel_many('abcdef3', null, false, 'orch@pc') as out`;
    assert.equal(out.cancelled.length, 1, 'the job is cancelled although its notice failed');
    const [{ who }] = await tx`select current_setting('cb.actor') as who`;
    assert.equal(who, 'orch@pc', 'the failed notice left the caller\'s name, not runner');
    await tx`select cb.log('demo', 'written after the failed notice', null, '{}'::jsonb)`; // no actor argument: it takes cb.actor
  });
  const [e] = await sql`select actor from cb.events where summary = 'written after the failed notice'`;
  assert.equal(e.actor, 'orch@pc');
  assert.equal((await sql`select count(*)::int as n from cb.events where kind = 'message' and actor = 'runner' and summary like '%cancelled your queued job%'`)[0].n, 0, 'no notice was written');
});

// ---- step 2 (page v2, approved): github and relay
test('#7314 step 2: a seat cannot write as github or relay; the poller\'s own connection writes as github and as nothing else of the board\'s', async () => {
  const { sql, seat } = await setup();
  for (const who of ['github', 'relay']) {
    await assert.rejects(log(seat, who), OWN);
    await assert.rejects(tell(seat, who), OWN);
    await assert.rejects(log(sql, who), OWN);
  }
  const gh = conn('cb-github/test');
  await log(gh, 'github');
  for (const who of ['relay', 'board', 'runner', 'supervisor']) await assert.rejects(log(gh, who), OWN);
  // and the runner and the supervisor connections are no github
  await assert.rejects(log(conn('cb-runner/test'), 'github'), OWN);
  await assert.rejects(log(conn('cb-supervisor/test'), 'github'), OWN);
  assert.deepEqual((await sql`select actor from cb.events where summary = 'a note' order by id`).map((r: any) => r.actor), ['github']);
});

// the relay's one signed call: it marks an answer delivered. It arrives from cb-relay% (direct database) or from a seat-named connection (the worker
// API, whose key kind the relay shares with every seat), so the function takes the name itself: nothing else accepts it
test('#7314 step 2: answer_delivered takes the name relay from a seat connection and from the relay\'s, and marks only for the seat it names', async () => {
  const { sql, seat } = await setup();
  const relay = conn('cb-relay/test');
  const ask = async (actor: string) => Number((await seat`select cb.ask('demo', 'which?', '["a","b"]'::jsonb, actor => ${actor}) as q`)[0].q);
  const q1 = await ask('B1@mac'), q2 = await ask('B1@mac'), q3 = await ask('B1@mac');
  for (const q of [q1, q2, q3]) await sql`select cb.answer(${String(q)}, 'a', 'ahmed')`;
  await seat`select cb.answer_delivered(${String(q1)}, 'B1@mac', 'relay')`;
  await relay`select cb.answer_delivered(${String(q2)}, 'B1@mac', 'relay')`;
  assert.deepEqual((await sql`select status from cb.questions where id in (${q1}, ${q2}) order by id`).map((r: any) => r.status), ['delivered', 'delivered']);
  await assert.rejects(seat`select cb.answer_delivered(${String(q3)}, 'B2@mac', 'relay')`, /answer goes to B1@mac, not B2@mac/);
  assert.equal((await sql`select status from cb.questions where id = ${q3}`)[0].status, 'answered');
  // a delivered answer is final and a second mark by the relay is a no-op, as before
  await seat`select cb.answer_delivered(${String(q1)}, 'B1@mac', 'relay')`;
});

// R4 on PR 779: the name 'relay' is borrowed for the one call and put back on every way out (marked, already delivered, a refused mark), so the
// next write in the same transaction carries the caller's own name
test('#7314 step 2: answer_delivered puts the caller\'s name back after a mark, after an already-delivered no-op, and after a refused mark', async () => {
  const { sql, seat } = await setup();
  const ask = async () => Number((await seat`select cb.ask('demo', 'which?', '["a","b"]'::jsonb, actor => 'B1@mac') as q`)[0].q);
  const q1 = await ask(), q2 = await ask();
  for (const q of [q1, q2]) await sql`select cb.answer(${String(q)}, 'a', 'ahmed')`;
  await seat.begin(async (tx: any) => {
    await tx`select cb.set_actor('B1@mac')`;
    const who = async () => (await tx`select current_setting('cb.actor') as w`)[0].w;
    await tx`select cb.answer_delivered(${String(q1)}, 'B1@mac', 'relay')`;
    assert.equal(await who(), 'B1@mac', 'after a mark');
    await tx`select cb.answer_delivered(${String(q1)}, 'B1@mac', 'relay')`;
    assert.equal(await who(), 'B1@mac', 'after an already-delivered no-op');
    await assert.rejects(tx.savepoint((sp: any) => sp`select cb.answer_delivered(${String(q2)}, 'B2@mac', 'relay')`), /answer goes to B1@mac, not B2@mac/);
    assert.equal(await who(), 'B1@mac', 'after a refused mark');
    await tx`select cb.log('demo', 'written after the relay mark', null, '{}'::jsonb)`; // no actor argument: it takes cb.actor
  });
  assert.equal((await sql`select actor from cb.events where summary = 'written after the relay mark'`)[0].actor, 'B1@mac');
});

// the poller: its own small pool named cb-github, so that github is a connection's name and not a word anyone may pass
test('#7314 step 2: the poller\'s database pool is its own, named cb-github, at most two connections', () => {
  const src = readFileSync(new URL('../server/github.ts', import.meta.url), 'utf8');
  assert.match(src, /app: 'cb-github'/);
  assert.match(src, /max: 2\b/);
  assert.doesNotMatch(src, /import \{ sql \} from '\.\/db\.ts'/, 'the shared pool named cb is no longer the poller\'s');
  // R4 on PR 779: a suite that runs the poller closes the pool when it is done (stopGithub does not: the poller may start again)
  assert.match(src, /export (?:const|function|async function) endGithubPool\b/);
  for (const f of ['github.test.ts', 'close-on-merge.test.ts']) assert.match(readFileSync(new URL(`./${f}`, import.meta.url), 'utf8'), /endGithubPool\(\)/, f);
});
