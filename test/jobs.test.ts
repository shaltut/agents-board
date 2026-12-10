import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { postgres } from './helpers.ts';
import { freshDb, TEST_URL } from './helpers.ts';
import { applySchema } from '../db/apply.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));

const RECIPES = [
  { project: 'demo', recipe: 'test', params: { files: { min: 1, max: 20 } }, db: false },
  { project: 'demo', recipe: 'itest', params: { files: { min: 1, max: 20 } }, db: true },
];
const runnerConn = () => { const c = postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: 'cb-runner/test' } }); clients.push(c); return c; };

async function setup() {
  const sql = await freshDb(); clients.push(sql); // cb-web: Ahmed's dashboard
  await sql`select cb.ensure_project('demo')`;
  await sql`update cb.projects set squad = '{"roles": {"builder": {}}}'::jsonb where slug = 'demo'`; // only a squad seat queues jobs (#4943)
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values ('mac','p2','B1@mac','demo','builder'), ('pc','p4','orch@pc','demo','lead')`;
  const runner = runnerConn();
  await runner`select cb.runner_hello('pc', 'http://127.0.0.1:1', ${runner.json(RECIPES as any)})`;
  const session = postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: 'claude-session' } }); clients.push(session);
  // #6802: each call a check of its own (distinct files): the board returns the job already queued for the same check
  let n = 0;
  const add = (actor: string, recipe = 'test', params: any = { files: [`a${++n}.test.ts`] }, sha = 'abcdef1234') =>
    session`select cb.job_add('demo', ${recipe}, ${sha}, ${session.json(params)}, null, ${actor}) as r`.then((r: any) => r[0].r);
  return { sql, runner, session, add };
}

test('queues a job for a bound session and counts the ones ahead', async () => {
  const { sql, add } = await setup();
  const a = await add('B1@mac', 'test', { files: ['a.test.ts'] }, 'ABCDEF1');
  assert.equal(a.ahead, 0);
  assert.equal((await add('B1@mac')).ahead, 1);
  assert.equal((await sql`select sha from cb.jobs where id = ${a.id}`)[0].sha, 'abcdef1');
});

test('refuses unknown recipes, unknown or missing params and bad values, naming the param', async () => {
  const { add } = await setup();
  await assert.rejects(add('B1@mac', 'ghost'), /no recipe ghost/);
  await assert.rejects(add('B1@mac', 'test', { other: ['a'] }), /unknown parameter other/);
  await assert.rejects(add('B1@mac', 'test', {}), /files needs at least 1/);
  for (const bad of ['-r', '../x', 'a/../b', 'C:/x', '/etc', 'a b', 'x\\y']) {
    await assert.rejects(add('B1@mac', 'test', { files: [bad] }), /bad value for files/, bad);
  }
  await assert.rejects(add('B1@mac', 'test', { files: Array.from({ length: 21 }, (_, i) => `f${i}.ts`) }), /at most 20/);
  await assert.rejects(add('B1@mac', 'test', { files: ['a'] }, 'xyz'), /sha/);
});

test('only a bound session of the project, or the dashboard, may queue', async () => {
  const { sql, add } = await setup();
  await assert.rejects(add('stranger@mac'), /bound session/);
  await sql`update cb.sessions set last_seen = now() - interval '2 days' where actor = 'B1@mac'`;
  await assert.rejects(add('B1@mac'), /bound session/);
  await sql`select cb.ensure_project('other')`;
  await sql`update cb.sessions set last_seen = now(), project = 'other' where actor = 'B1@mac'`;
  await assert.rejects(add('B1@mac'), /bound session/);
  const r = (await sql`select cb.job_add('demo', 'test', 'abcdef1', '{"files":["a"]}'::jsonb, null, 'ahmed') as r`)[0].r;
  assert.equal(r.ahead, 0);
});

test('claim is exclusive and skips DB jobs when told to', async () => {
  const { add, runner } = await setup();
  const r2 = runnerConn();
  await add('B1@mac');
  const got = await Promise.all([runner`select cb.job_claim('pc', false) as j`, r2`select cb.job_claim('pc', false) as j`]);
  assert.equal(got.filter((g: any) => g[0].j !== null).length, 1);
  await add('B1@mac', 'itest');
  assert.equal((await runner`select cb.job_claim('pc', false) as j`)[0].j, null);
  const j = (await runner`select cb.job_claim('pc', true) as j`)[0].j;
  assert.equal(j.recipe, 'itest');
  assert.equal(j.state, 'running');
  assert.equal(j.db, true);
});

test('a session connection cannot claim or finish', async () => {
  const { session } = await setup();
  await assert.rejects(session`select cb.job_claim('pc', true)`, /only the runner/);
  await assert.rejects(session`select cb.job_finish(1, 'pc', 'passed', 0, 'ok')`, /only the runner/);
  await assert.rejects(session`select cb.runner_hello('pc', null, '[]'::jsonb)`, /only the runner/);
});

test('finish sends the requester one message and ends the job once', async () => {
  const { sql, add, runner } = await setup();
  const { id } = await add('B1@mac');
  await runner`select cb.job_claim('pc', false)`;
  assert.equal((await runner`select cb.job_finish(${id}, 'pc', 'failed', 1, '1 passed, 1 failed. Failing: breaks') as ok`)[0].ok, true);
  const ev = await sql`select actor, summary, data from cb.events where kind = 'message' and data->>'to' = 'B1@mac'`;
  assert.equal(ev.length, 1);
  assert.equal(ev[0].actor, 'runner');
  // the job's output is marked untrusted; the head the board wrote is not
  assert.equal(ev[0].summary, `job #${id} test at abcdef1: failed (exit 1). [job output · untrusted] 1 passed, 1 failed. Failing: breaks\nLog: cb job log ${id}`);
  assert.equal((await runner`select cb.job_finish(${id}, 'pc', 'passed', 0, 'x') as ok`)[0].ok, false);
});

test('#6789: immediate problems and one durable total when the requester runs out of jobs', async () => {
  const { sql, session, add, runner } = await setup();
  await sql`select cb.ensure_project('claude-board')`;
  const defaults = await sql`select slug, group_job_finishes from cb.projects where slug in ('demo','claude-board') order by slug`;
  assert.deepEqual(defaults.map(p => p.group_job_finishes), [true, false]);
  await assert.rejects(session`select cb.project_finish_notices('demo', true, 'B1@mac')`, /only Ahmed or the lead/);
  await session`select cb.project_finish_notices('demo', true, 'orch@pc')`;
  const notices = () => sql`select summary, data from cb.events where actor = 'runner' and data->>'to' = 'B1@mac' order by id`;
  for (const last of ['passed', 'failed', 'cancelled']) {
    const before = (await notices()).length;
    const jobs = [];
    for (let i = 0; i < 5; i++) jobs.push(await add('B1@mac'));
    for (const [i, state] of ['passed', 'error', 'cancelled', 'failed', last].entries()) {
      const { id } = jobs[i];
      await runner`select cb.job_claim('pc', false)`;
      if (state === 'cancelled') await session`select cb.job_cancel(${id}, 'B1@mac')`;
      else await runner`select cb.job_finish(${id}, 'pc', ${state}, ${state === 'passed' ? 0 : 1}, 'detail')`;
      const now = (await notices()).slice(before);
      assert.equal(now.length, i);
      if (i > 0) assert.equal(now[i - 1].data.urgent, true);
      if (i === 4) {
        assert.match(now[3].summary, new RegExp(`#${jobs[0].id} to #${id}`));
        assert.match(now[3].summary, new RegExp(`${last === 'passed' ? 2 : 1} passed, ${last === 'failed' ? 2 : 1} failed, 1 error, ${last === 'cancelled' ? 2 : 1} cancelled`));
      }
    }
  }
  const single = await add('B1@mac');
  await add('orch@pc');
  await sql`select cb.ensure_project('other')`;
  await sql`insert into cb.jobs(project, recipe, sha, requester) values ('other','test','abcdef1','B1@mac')`;
  await runner`select cb.job_claim('pc', false)`;
  await runner`select cb.job_finish(${single.id}, 'pc', 'passed', 0, 'ok')`;
  assert.match((await notices()).at(-1).summary, /1 passed, 0 failed/);
});

test('#6789: a hand-back keeps the group open across runner connections', async () => {
  const { sql, runner, add } = await setup();
  await sql`select cb.project_finish_notices('demo', true, 'ahmed')`;
  const first = await add('B1@mac'), second = await add('B1@mac');
  await runner`select cb.job_claim('pc', false)`;
  await runner`select cb.job_claim('pc', false)`;
  await runner`select cb.job_requeue(${second.id}, 'pc', 'retry', false)`;
  await runner`select cb.job_finish(${first.id}, 'pc', 'passed', 0, 'ok')`;
  await sql`select cb.project_finish_notices('demo', false, 'ahmed')`;
  await applySchema(sql, 'db/schema.sql');
  const next = runnerConn();
  assert.equal((await next`select * from cb.job_finish_pending where job_id = ${first.id}`).length, 1);
  assert.equal((await sql`select id from cb.events where actor = 'runner' and kind = 'message'`).length, 0);
  await next`select cb.job_claim('pc', false)`;
  await next`select cb.job_finish(${second.id}, 'pc', 'passed', 0, 'ok')`;
  const messages = await sql`select summary from cb.events where actor = 'runner' and kind = 'message'`;
  assert.deepEqual(messages.map(m => m.summary), [`2 passed, 0 failed, #${first.id} to #${second.id}`]);
});

test('#6789: switching off restores individual notices while earlier jobs drain', async () => {
  const { sql, runner, add } = await setup();
  const who = 'B1@mac';
  const messages = () => sql`select summary from cb.events where actor = 'runner' and data->>'to' = ${who} order by id`;
  const finish = (id: number) => runner`select cb.job_finish(${id}, 'pc', 'passed', 0, 'ok')`;
  await sql`select cb.project_finish_notices('demo', true, 'ahmed')`;
  const a = await add(who), b = await add(who);
  await runner`select cb.job_claim('pc', false)`;
  await runner`select cb.job_claim('pc', false)`;
  await finish(a.id);
  assert.equal((await messages()).length, 0);

  await sql`select cb.project_finish_notices('demo', false, 'ahmed')`;
  const c = await add(who), d = await add(who);
  await runner`select cb.job_claim('pc', false)`;
  await finish(c.id);
  const individual = (id: number) => `job #${id} test at abcdef1: passed (exit 0). [job output · untrusted] ok\nLog: cb job log ${id}`;
  assert.deepEqual((await messages()).map(m => m.summary), [individual(c.id)]);
  await finish(b.id); // D is still queued and belongs to the individual policy.
  const total = `2 passed, 0 failed, #${a.id} to #${b.id}`;
  assert.deepEqual((await messages()).map(m => m.summary), [individual(c.id), total]);
  await runner`select cb.job_claim('pc', false)`;
  await finish(d.id);
  assert.deepEqual((await messages()).map(m => m.summary), [individual(c.id), total, individual(d.id)]);
});

test('#6789: concurrent finishes drain once, and bulk cancellation reports the final total', async () => {
  const { sql, session, add, runner } = await setup();
  await sql`select cb.project_finish_notices('demo', true, 'ahmed')`;
  const first = await add('B1@mac'), second = await add('B1@mac');
  await runner`select cb.job_claim('pc', false)`;
  await runner`select cb.job_claim('pc', false)`;
  await Promise.all([runner`select cb.job_finish(${first.id}, 'pc','passed',0,'ok')`,
    runnerConn()`select cb.job_finish(${second.id}, 'pc','passed',0,'ok')`]);
  await add('B1@mac');
  await add('B1@mac');
  await session`select cb.job_cancel_many('abcdef1', null, false, 'orch@pc')`;
  const messages = await sql`select summary from cb.events where actor = 'runner' and data->>'to' = 'B1@mac' order by id`;
  assert.equal(messages.length, 3);
  assert.match(messages[0].summary, /2 passed, 0 failed/);
  assert.match(messages[1].summary, /cancelled/);
  assert.match(messages[2].summary, /0 passed, 0 failed, 2 cancelled/);
});

test('a summary at the 1000-char cap still reaches the requester with its marker', async () => {
  const { sql, add, runner } = await setup();
  const { id } = await add('B1@mac');
  await runner`select cb.job_claim('pc', false)`;
  assert.equal((await runner`select cb.job_finish(${id}, 'pc', 'failed', 1, ${'x'.repeat(1000)}) as ok`)[0].ok, true);
  const ev = await sql`select summary from cb.events where kind = 'message' and data->>'to' = 'B1@mac'`;
  assert.equal(ev.length, 1);
  assert.ok(ev[0].summary.includes(`[job output · untrusted] ${'x'.repeat(1000)}`));
});

test('finish refuses a summary the board would flag or one over 1000 chars', async () => {
  const { sql, add, runner } = await setup();
  const { id } = await add('B1@mac');
  await runner`select cb.job_claim('pc', false)`;
  await assert.rejects(runner`select cb.job_finish(${id}, 'pc', 'failed', 1, 'mail user@example.org now')`, /looks like/);
  await assert.rejects(runner`select cb.job_finish(${id}, 'pc', 'failed', 1, ${'x'.repeat(1001)})`, /1000/);
  assert.equal((await sql`select state from cb.jobs where id = ${id}`)[0].state, 'running');
});

test('cancel: requester, lead or dashboard; queued or running only', async () => {
  const { sql, session, add, runner } = await setup();
  const { id } = await add('B1@mac');
  await assert.rejects(session`select cb.job_cancel(${id}, 'stranger@mac')`, /only the requester/);
  await session`select cb.job_cancel(${id}, 'orch@pc')`;
  const [j] = await sql`select state, finished_at from cb.jobs where id = ${id}`;
  assert.equal(j.state, 'cancelled');
  assert.ok(j.finished_at);
  await assert.rejects(session`select cb.job_cancel(${id}, 'orch@pc')`, /already ended/);
  assert.equal((await runner`select cb.job_finish(${id}, 'pc', 'passed', 0, 'x') as ok`)[0].ok, false);
  const b = await add('B1@mac');
  await sql`select cb.job_cancel(${b.id}, 'ahmed')`; // dashboard
  assert.equal((await sql`select state from cb.jobs where id = ${b.id}`)[0].state, 'cancelled');
});

test('cancel: the lead of another project cannot', async () => {
  const { sql, session, add } = await setup();
  await sql`select cb.ensure_project('other')`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values ('pc','p5','orch2@pc','other','lead')`;
  const { id } = await add('B1@mac');
  await assert.rejects(session`select cb.job_cancel(${id}, 'orch2@pc')`, /only the requester/);
  assert.equal((await sql`select state from cb.jobs where id = ${id}`)[0].state, 'queued');
  // an orch session bound to the job's project with no role set is its lead, as cb._role has it
  await sql`insert into cb.sessions (machine, pane, actor, project) values ('pc','p6','orch@pc6','demo')`;
  await session`select cb.job_cancel(${id}, 'orch@pc6')`;
  assert.equal((await sql`select state from cb.jobs where id = ${id}`)[0].state, 'cancelled');
});

test('cancel: only the lead\'s latest session counts, not an older one on the project', async () => {
  const { sql, session, add } = await setup();
  await sql`select cb.ensure_project('other')`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role, last_seen) values
    ('pc','p7','L1@pc','demo','lead', now() - interval '1 hour'), ('pc','p8','L1@pc','other','builder', now())`;
  const { id } = await add('B1@mac');
  await assert.rejects(session`select cb.job_cancel(${id}, 'L1@pc')`, /only the requester/);
  await sql`update cb.sessions set last_seen = now() + interval '1 minute' where pane = 'p7'`;
  await session`select cb.job_cancel(${id}, 'L1@pc')`;
  assert.equal((await sql`select state from cb.jobs where id = ${id}`)[0].state, 'cancelled');
});

test('a cancel by someone else tells the requester; their own cancel does not', async () => {
  const { sql, session, add } = await setup();
  const told = async () => (await sql`select summary from cb.events where kind = 'message' and data->>'to' = 'B1@mac'`).map((e: any) => e.summary);
  const a = await add('B1@mac');
  await session`select cb.job_cancel(${a.id}, 'orch@pc')`;
  const msgs = await told();
  assert.equal(msgs.length, 1);
  assert.match(msgs[0], new RegExp(`^job #${a.id} test at abcdef1: cancelled\\. cancelled by orch@pc$`)); // never started: no log to point at
  const b = await add('B1@mac');
  await session`select cb.job_cancel(${b.id}, 'B1@mac')`;
  assert.equal((await told()).length, 1);
  const c = await add('B1@mac');
  await sql`select cb.job_cancel(${c.id}, 'ahmed')`; // the dashboard
  const after = await told();
  assert.equal(after.length, 2);
  assert.ok(after.some((m: string) => m.startsWith(`job #${c.id} test at abcdef1: cancelled. cancelled by ahmed`)), after.join(' | '));
});

test('merging a project that ran a job moves the job', async () => {
  const { sql, add } = await setup();
  const { id } = await add('B1@mac');
  await sql`select cb.project_alias('demo', 'demo2')`;
  assert.equal((await sql`select project from cb.jobs where id = ${id}`)[0].project, 'demo2');
});

test('merging a project moves the runner recipes, so a moved queued job is claimed', async () => {
  const { sql, add, runner } = await setup();
  const { id } = await add('B1@mac');
  await sql`select cb.project_alias('demo', 'demo2')`;
  const j = (await runner`select cb.job_claim('pc', false) as j`)[0].j;
  assert.equal(j?.id, id);
  assert.equal(j.project, 'demo2');
});

test('merging into a project whose runner already offers the recipe keeps the target row', async () => {
  const { sql, runner } = await setup();
  await runner`select cb.runner_hello('pc', 'http://127.0.0.1:1', ${runner.json([...RECIPES, { project: 'demo2', recipe: 'test', params: {}, db: false }] as any)})`;
  await sql`select cb.project_alias('demo', 'demo2')`;
  const rows = await sql`select project, recipe, params from cb.runner_recipes order by project, recipe`;
  assert.deepEqual(rows.map((r: any) => [r.project, r.recipe, r.params]), [['demo2', 'itest', { files: { min: 1, max: 20 } }], ['demo2', 'test', {}]]);
});

test('runner restart ends its running jobs and tells the requesters; queued jobs stay', async () => {
  const { sql, add, runner } = await setup();
  const a = await add('B1@mac'); const b = await add('B1@mac');
  await runner`select cb.job_claim('pc', false)`;
  assert.equal((await runner`select cb.runner_hello('pc', 'http://127.0.0.1:1', ${runner.json(RECIPES as any)}) as n`)[0].n, 1);
  const [ra] = await sql`select state, summary from cb.jobs where id = ${a.id}`;
  assert.deepEqual({ ...ra }, { state: 'error', summary: 'error: runner restarted' });
  assert.equal((await sql`select count(*)::int n from cb.events where kind = 'message' and data->>'to' = 'B1@mac'`)[0].n, 1);
  assert.equal((await sql`select state from cb.jobs where id = ${b.id}`)[0].state, 'queued');
});

// #3902 review I1: a claim whose reply is lost (the connection died after the commit) leaves a job running that no slot
// holds. A restart (runner_hello) used to end it; a runner that survives the drop reconciles instead: its running jobs
// that are not in its slots end, the requester is told, the ones it does run are untouched.
test('runner_reconcile ends this runner\'s running jobs that no slot holds, and only those', async () => {
  const { sql, add, runner, session } = await setup();
  const a = await add('B1@mac'); const b = await add('B1@mac'); const c = await add('B1@mac');
  await runner`select cb.job_claim('pc', false)`; await runner`select cb.job_claim('pc', false)`;
  assert.equal((await runner`select cb.runner_reconcile('pc', ${[Number(a.id)]}::bigint[]) as n`)[0].n, 1);
  const st = async (id: any) => (await sql`select state, summary from cb.jobs where id = ${id}`)[0];
  assert.equal((await st(a.id)).state, 'running');
  assert.deepEqual({ ...(await st(b.id)) }, { state: 'error', summary: 'error: the runner lost the board connection while claiming it' });
  assert.equal((await st(c.id)).state, 'queued');
  assert.equal((await sql`select count(*)::int n from cb.events where kind = 'message' and data->>'to' = 'B1@mac'`)[0].n, 1);
  assert.equal((await runner`select cb.runner_reconcile('pc', ${[Number(a.id)]}::bigint[]) as n`)[0].n, 0, 'nothing left to end');
  await assert.rejects(session`select cb.runner_reconcile('pc', '{}'::bigint[])`, /only the runner/);
});

test('the end survives a requester the board no longer knows', async () => {
  const { sql, add, runner } = await setup();
  const a = await add('B1@mac'); const b = await add('B1@mac');
  await runner`select cb.job_claim('pc', false)`;
  await runner`select cb.job_claim('pc', false)`;
  const forget = async () => {
    await sql`delete from cb.sessions where actor = 'B1@mac'`;
    await sql`delete from cb.events where actor = 'B1@mac' or data->>'to' = 'B1@mac'`;
  };
  await forget();
  assert.equal((await runner`select cb.job_finish(${a.id}, 'pc', 'passed', 0, 'ok') as ok`)[0].ok, true);
  assert.equal((await sql`select state from cb.jobs where id = ${a.id}`)[0].state, 'passed');
  assert.equal((await runner`select cb.runner_hello('pc', null, ${runner.json(RECIPES as any)}) as n`)[0].n, 1);
  assert.equal((await sql`select state from cb.jobs where id = ${b.id}`)[0].state, 'error');
});

test('jobs_list shows queued and running jobs and the runner\'s last beat', async () => {
  const { sql, add, runner } = await setup();
  const a = await add('B1@mac'); const b = await add('B1@mac');
  await runner`select cb.job_claim('pc', false)`;
  const c = await add('B1@mac');
  await runner`select cb.job_finish(${c.id}, 'pc', 'passed', 0, 'x')`; // not running: stays queued, false
  await sql`update cb.runners set last_seen = now() - interval '1 hour'`;
  await runner`select cb.runner_beat('pc')`;
  const l = (await sql`select cb.jobs_list('demo') as l`)[0].l;
  assert.deepEqual(l.jobs.map((j: any) => [j.id, j.state]), [[a.id, 'running'], [b.id, 'queued'], [c.id, 'queued']]);
  assert.equal(l.runners.length, 1);
  assert.equal(l.runners[0].name, 'pc');
  assert.equal(l.runners[0].recipes.length, 2);
  assert.ok(Date.now() - new Date(l.runners[0].last_seen).getTime() < 60_000);
});

test('a runner with no beat for three minutes hands its jobs back to the queue', async () => {
  const { sql, add, runner } = await setup();
  const other = runnerConn();
  await other`select cb.runner_hello('pc2', 'http://127.0.0.1:2', ${other.json(RECIPES as any)}, caps => ${other.json(['claim_no'])})`;
  const a = await add('B1@mac'), b = await add('B1@mac'), c = await add('B1@mac');
  assert.equal((await runner`select cb.job_claim('pc', false) as j`)[0].j.id, a.id);
  assert.equal((await runner`select cb.job_claim('pc', false) as j`)[0].j.id, b.id);
  assert.equal((await other`select cb.job_claim('pc2', false) as j`)[0].j.id, c.id);
  assert.equal((await sql`select cb.jobs_requeue_stale() as n`)[0].n, 0, 'a beating runner keeps its jobs');
  await sql`update cb.runners set last_seen = now() - interval '4 minutes' where name = 'pc'`;
  assert.equal((await sql`select cb.jobs_requeue_stale() as n`)[0].n, 2);
  const jobs = await sql`select id, state, runner, started_at from cb.jobs where id in (${a.id}, ${b.id}, ${c.id}) order by id`;
  assert.deepEqual(jobs.slice(0, 2).map((j: any) => [j.state, j.runner, j.started_at]), [['queued', null, null], ['queued', null, null]]);
  assert.equal(jobs[2]!.state, 'running');
  assert.equal(jobs[2]!.runner, 'pc2');
  assert.ok(jobs[2]!.started_at);
  assert.equal((await other`select cb.job_claim('pc2', false) as j`)[0].j.id, a.id, 'another live runner can claim a handed-back job');
});

test('a stale ref job resets its resolved sha before it is resolved again', async () => {
  const { sql, runner, add } = await setup();
  const { id } = await add('B1@mac');
  await sql`update cb.jobs set ref = 'main', sha = ${'0'.repeat(40)} where id = ${id}`;
  await sql`update cb.runners set caps = array['ref', 'claim_no'] where name = 'pc'`;
  const first = (await runner`select cb.job_claim('pc', false) as j`)[0].j;
  assert.equal((await runner`select cb.job_resolved(${id}, 'pc', ${'1'.repeat(40)}, ${first.claim_no}) as ok`)[0].ok, true);
  await sql`update cb.runners set last_seen = now() - interval '4 minutes' where name = 'pc'`;
  assert.equal((await sql`select cb.jobs_requeue_stale() as n`)[0].n, 1);
  assert.equal((await sql`select sha from cb.jobs where id = ${id}`)[0].sha, '0'.repeat(40));
  const second = (await runner`select cb.job_claim('pc', false) as j`)[0].j;
  assert.notEqual(second.started_at, first.started_at);
  assert.equal((await runner`select cb.job_resolved(${id}, 'pc', ${'3'.repeat(40)}, ${first.claim_no}) as ok`)[0].ok, false);
  assert.equal((await runner`select cb.job_resolved(${id}, 'pc', ${'2'.repeat(40)}, ${second.claim_no}) as ok`)[0].ok, true);
});

test('a delayed finish from before a same-name stale reclaim cannot end the new claim', async () => {
  const { sql, runner, add } = await setup();
  const { id } = await add('B1@mac');
  await sql`update cb.runners set caps = array['claim_no'] where name = 'pc'`;
  const old = (await runner`select cb.job_claim('pc', false) as j`)[0].j;
  await sql`update cb.runners set last_seen = now() - interval '4 minutes' where name = 'pc'`;
  assert.equal((await sql`select cb.jobs_requeue_stale() as n`)[0].n, 1);
  const current = (await runner`select cb.job_claim('pc', false) as j`)[0].j;
  assert.notEqual(current.claim_no, old.claim_no);
  assert.equal((await runner`select cb.job_requeue(${id}, 'pc', 'late handback', true, ${old.claim_no}) as result`)[0].result, 'gone');
  assert.equal((await sql`select state from cb.jobs where id = ${id}`)[0].state, 'running');
  assert.equal((await runner`select cb.job_finish(${id}, 'pc', 'passed', 0, 'late', false, ${old.claim_no}) as ok`)[0].ok, false);
  assert.equal((await sql`select state from cb.jobs where id = ${id}`)[0].state, 'running');
  assert.equal((await runner`select cb.job_finish(${id}, 'pc', 'passed', 0, 'current', false, ${current.claim_no}) as ok`)[0].ok, true);
});

test('a legacy runner may finish its first claim but cannot claim its requeued attempt', async () => {
  const { runner, add } = await setup();
  const capable = runnerConn();
  await capable`select cb.runner_hello('pc-new', 'http://127.0.0.1:3', ${capable.json(RECIPES as any)}, caps => ${capable.json(['claim_no'])})`;
  const first = await add('B1@mac'), retried = await add('B1@mac');
  const a = (await runner`select cb.job_claim('pc', false) as j`)[0].j;
  assert.equal((await runner`select cb.job_finish(${first.id}, 'pc', 'passed', 0, 'legacy first finish') as ok`)[0].ok, true);
  const b = (await runner`select cb.job_claim('pc', false) as j`)[0].j;
  assert.equal(b.id, retried.id);
  assert.equal((await runner`select cb.job_requeue(${retried.id}, 'pc', 'legacy handback') as r`)[0].r, 'queued');
  assert.equal((await runner`select cb.job_claim('pc', false) as j`)[0].j, null);
  const next = (await capable`select cb.job_claim('pc-new', false) as j`)[0].j;
  assert.equal(next.id, retried.id);
  assert.equal((await capable`select cb.job_finish(${retried.id}, 'pc-new', 'passed', 0, 'new finish', false, ${next.claim_no}) as ok`)[0].ok, true);
  assert.equal(a.claim_no, 1);
});

test('schema reapply marks legacy running claims, then a reclaim fences their delayed completion', { timeout: 120_000 }, async () => {
  const { sql, runner, add } = await setup();
  const a = await add('B1@mac'), b = await add('B1@mac'), queued = await add('B1@mac');
  const capable = runnerConn();
  await capable`select cb.runner_hello('pc-new', 'http://127.0.0.1:3', ${capable.json(RECIPES as any)}, caps => ${capable.json(['claim_no'])})`;
  await runner`select cb.job_claim('pc', false)`;
  await runner`select cb.job_claim('pc', false)`;
  await sql`update cb.jobs set claim_no = 0 where id in (${a.id}, ${b.id})`;
  await sql`update cb.jobs set summary = 'legacy counted-false memory handback' where id = ${queued.id}`;
  execFileSync('node', ['db/setup.ts', '--test'], { encoding: 'utf8', env: { ...process.env, CB_TEST_DB: new URL(TEST_URL).pathname.slice(1) } });
  assert.deepEqual((await sql`select claim_no from cb.jobs where id in (${a.id}, ${b.id}) order by id`).map((j: any) => j.claim_no), [1, 1]);
  assert.equal((await sql`select claim_no from cb.jobs where id = ${queued.id}`)[0].claim_no, 1, 'a pre-upgrade requeued job also needs a capable runner');
  assert.equal((await runner`select cb.job_finish(${a.id}, 'pc', 'passed', 0, 'legacy completion') as ok`)[0].ok, true);
  await sql`update cb.runners set last_seen = now() - interval '4 minutes' where name = 'pc'`;
  assert.equal((await sql`select cb.jobs_requeue_stale() as n`)[0].n, 1);
  assert.equal((await runner`select cb.job_claim('pc', false) as j`)[0].j, null, 'the legacy runner cannot take a reclaimed attempt');
  const current = (await capable`select cb.job_claim('pc-new', false) as j`)[0].j;
  assert.equal(current.claim_no, 2);
  assert.equal((await runner`select cb.job_finish(${b.id}, 'pc', 'passed', 0, 'late legacy completion') as ok`)[0].ok, false);
  assert.equal((await sql`select state from cb.jobs where id = ${b.id}`)[0].state, 'running');
  assert.equal((await capable`select cb.job_finish(${b.id}, 'pc-new', 'passed', 0, 'new completion', false, ${current.claim_no}) as ok`)[0].ok, true);
});

test('a runner restart after a missed beat requeues its old jobs instead of ending them', async () => {
  const { sql, add, runner } = await setup();
  const { id } = await add('B1@mac');
  await runner`select cb.job_claim('pc', false)`;
  await sql`update cb.runners set last_seen = now() - interval '4 minutes' where name = 'pc'`;
  assert.equal((await runner`select cb.runner_hello('pc', 'http://127.0.0.1:1', ${runner.json(RECIPES as any)}) as n`)[0].n, 0);
  const [job] = await sql`select state, runner, started_at from cb.jobs where id = ${id}`;
  assert.deepEqual({ ...job }, { state: 'queued', runner: null, started_at: null });
});

// #3703: a project of several repos; the runner publishes its recipes per repo
const ZED = [
  { project: 'zed', repo: 'api', recipe: 'test', params: {}, db: false },
  { project: 'zed', repo: 'dashboard', recipe: 'test', params: {}, db: false },
];
async function setupRepos() {
  const s = await setup();
  await s.sql`select cb.ensure_project('zed')`;
  await s.sql`update cb.projects set squad = '{"roles": {"builder": {}}}'::jsonb where slug = 'zed'`;
  await s.sql`insert into cb.sessions (machine, pane, actor, project, role, repo) values ('mac','p9','zed-dashboard-B1@mac','zed','builder','dashboard')`;
  await s.runner`select cb.runner_hello('pc', 'http://127.0.0.1:1', ${s.runner.json([...RECIPES, ...ZED] as any)})`;
  const addRepo = (repo: string | null, actor = 'zed-dashboard-B1@mac') =>
    s.session`select cb.job_add('zed', 'test', 'abcdef1234', '{}'::jsonb, null, ${actor}, ${repo}) as r`.then((r: any) => r[0].r);
  return { ...s, addRepo };
}

test('jobs per repo', async () => {
  const { sql, runner, addRepo } = await setupRepos();
  const d = await addRepo(null); // the session's repo
  assert.equal((await sql`select repo from cb.jobs where id = ${d.id}`)[0].repo, 'dashboard');
  const a = await addRepo('api');
  assert.equal((await sql`select repo from cb.jobs where id = ${a.id}`)[0].repo, 'api');
  await assert.rejects(addRepo('bot'), /the runner has no repo bot for zed: it has api, dashboard/);
  // Ahmed has no session there: the project's home repo (main, no squad repos), which this runner does not have
  await assert.rejects(sql`select cb.job_add('zed', 'test', 'abcdef1', '{}'::jsonb, null, 'ahmed')`, /the runner has no repo main for zed: it has api, dashboard/);
  // a runner that published only api's test never gets the dashboard job
  const r2 = runnerConn();
  await r2`select cb.runner_hello('pc2', 'http://127.0.0.1:2', ${r2.json([ZED[0]] as any)})`;
  const j2 = (await r2`select cb.job_claim('pc2', false) as j`)[0].j;
  assert.equal(j2.id, a.id);
  assert.equal(j2.repo, 'api');
  assert.equal((await r2`select cb.job_claim('pc2', false) as j`)[0].j, null);
  const j = (await runner`select cb.job_claim('pc', false) as j`)[0].j;
  assert.equal(j.id, d.id);
  await runner`select cb.job_finish(${d.id}, 'pc', 'passed', 0, '3 passed')`;
  const ev = await sql`select summary from cb.events where kind = 'message' and data->>'to' = 'zed-dashboard-B1@mac'`;
  assert.equal(ev.length, 1);
  assert.ok(ev[0].summary.startsWith(`job #${d.id} test (dashboard) at abcdef1: passed (exit 0).`), ev[0].summary);
  const l = (await sql`select cb.jobs_list('zed') as l`)[0].l;
  assert.deepEqual(l.runners.find((r: any) => r.name === 'pc').recipes.filter((x: any) => x.project === 'zed').map((x: any) => x.repo), ['api', 'dashboard']);
});

test('a job with no repo goes to the session\'s repo by cb._repo\'s rule: a stale main is the home repo', async () => {
  const { sql, addRepo } = await setupRepos();
  // zed gained repos after this builder bound with --repo main
  await sql`update cb.projects set squad = '{"roles": {"builder": {}}, "repos": {"api": {"home": true, "paths": {}}, "dashboard": {"home": false, "paths": {}}}}' where slug = 'zed'`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role, repo) values ('mac','p10','zed-B1@mac','zed','builder','main')`;
  const j = await addRepo(null, 'zed-B1@mac');
  assert.equal((await sql`select repo from cb.jobs where id = ${j.id}`)[0].repo, 'api');
});

test('merging a project moves its recipes per repo, so a moved queued repo job is claimed', async () => {
  const { sql, runner, addRepo } = await setupRepos();
  // the target already offers test, for another repo: the moved dashboard row must stay
  await runner`select cb.runner_hello('pc', 'http://127.0.0.1:1', ${runner.json([...ZED, { project: 'zed2', repo: 'api', recipe: 'test', params: {}, db: false }] as any)})`;
  const { id } = await addRepo(null);
  await sql`select cb.project_alias('zed', 'zed2')`;
  const rows = await sql`select project, repo, recipe from cb.runner_recipes order by project, repo, recipe`;
  assert.deepEqual(rows.map((r: any) => `${r.project}/${r.repo}/${r.recipe}`), ['zed2/api/test', 'zed2/dashboard/test']);
  const j = (await runner`select cb.job_claim('pc', false) as j`)[0].j;
  assert.equal(j?.id, id);
  assert.equal(j.project, 'zed2');
  assert.equal(j.repo, 'dashboard');
});
