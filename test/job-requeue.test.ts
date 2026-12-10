// #6368: a runner hands a claimed job back to the queue (its DB lane's host port is taken), at most 3 times; the 4th stays running
// so the runner ends it as an error.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { postgres, freshDb, TEST_URL } from './helpers.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
const conn = (app: string) => { const c = postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: app } }); clients.push(c); return c; };

async function setup() {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`update cb.projects set squad = '{"roles": {"builder": {}}}'::jsonb where slug = 'demo'`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values ('mac','p2','B1@mac','demo','builder')`;
  const runner = conn('cb-runner/test');
  await runner`select cb.runner_hello('pc', 'http://127.0.0.1:1', ${runner.json([{ project: 'demo', recipe: 'itest', params: {}, db: true }] as any)}, caps => ${runner.json(['claim_no'])})`;
  const session = conn('claude-session');
  let n = 0; // #6802: each a check of its own (its own sha), or the board returns the queued one
  const add = () => session`select cb.job_add('demo', 'itest', ${'abcdef' + (++n).toString(16).padStart(4, '0')}, '{}'::jsonb, null, 'B1@mac') as r`.then((r: any) => Number(r[0].r.id));
  const claim = () => runner`select cb.job_claim('pc', true) as j`.then((r: any) => r[0].j);
  const requeue = (id: number, runnerName = 'pc', why = 'DB lane 2 cannot start its test stack: host port 55442 is already in use') =>
    runner`select cb.job_requeue(${id}, ${runnerName}, ${why}, true, (select claim_no from cb.jobs where id = ${id})) as r`.then((r: any) => r[0].r);
  return { sql, runner, session, add, claim, requeue };
}

test('a running job goes back to queued with no runner and no start, keeps its place, and is claimed again', async () => {
  const { sql, add, claim, requeue } = await setup();
  const first = await add(), second = await add();
  assert.equal(Number((await claim()).id), first);
  assert.equal(await requeue(first), 'queued');
  const [j] = await sql`select state, runner, started_at, requeues from cb.jobs where id = ${first}`;
  assert.deepEqual([j.state, j.runner, j.started_at, j.requeues], ['queued', null, null, 1]);
  assert.equal(Number((await claim()).id), first, 'it is still ahead of the later job');
  assert.equal(Number((await claim()).id), second);
});

test('only the runner that holds a running job hands it back; a queued or ended job answers gone, a stranger cannot call it', async () => {
  const { sql, session, add, claim, requeue } = await setup();
  const id = await add();
  assert.equal(await requeue(id), 'gone', 'queued');
  await claim();
  assert.equal(await requeue(id, 'other-pc'), 'gone', 'another runner\'s');
  await assert.rejects(session`select cb.job_requeue(${id}, 'pc', 'x')`, /only the runner/);
  await sql`update cb.jobs set state = 'cancelled', finished_at = now() where id = ${id}`;
  assert.equal(await requeue(id), 'gone', 'ended');
});

test('the third hand-back queues it, the fourth answers cap and leaves it running for the runner to end', async () => {
  const { sql, add, claim, requeue } = await setup();
  const id = await add();
  for (let n = 1; n <= 3; n++) { await claim(); assert.equal(await requeue(id), 'queued', `hand-back ${n}`); }
  await claim();
  assert.equal(await requeue(id), 'cap');
  const [j] = await sql`select state, runner, requeues from cb.jobs where id = ${id}`;
  assert.deepEqual([j.state, j.runner, j.requeues], ['running', 'pc', 3]);
});

// #6673 review (rv455): a hand-back for too little free memory is the machine's state, not the job's fault: it neither counts toward the
// cap nor answers cap, so a DB job never ends as an error only because memory was low
test('memory hand-backs (counted false) never count: after 4 the job is still queued with no requeues, and a port hand-back still counts', async () => {
  const { sql, runner, add, claim, requeue } = await setup();
  const id = await add();
  const memory = () => runner`select cb.job_requeue(${id}, 'pc', 'DB lane 1 did not start its test stack: free memory 9.6 GB is under the 16 GB this runner keeps free', false, (select claim_no from cb.jobs where id = ${id})) as r`.then((r: any) => r[0].r);
  for (let n = 1; n <= 4; n++) { await claim(); assert.equal(await memory(), 'queued', `memory hand-back ${n}`); }
  let [j] = await sql`select state, runner, requeues from cb.jobs where id = ${id}`;
  assert.deepEqual([j.state, j.runner, j.requeues], ['queued', null, 0]);
  await claim();
  assert.equal(await requeue(id), 'queued');
  [j] = await sql`select requeues from cb.jobs where id = ${id}`;
  assert.equal(j.requeues, 1, 'the 3-argument call (a port hand-back) still counts');
});

test('the reason that looks like private text is refused and leaves the job running; a cancelled queued job is never handed back to life', async () => {
  const { sql, runner, add, claim, requeue } = await setup();
  const id = await add();
  await claim();
  await assert.rejects(requeue(id, 'pc', 'mail user@example.org now'), /looks like/);
  assert.equal((await sql`select state from cb.jobs where id = ${id}`)[0].state, 'running');
  await sql`select cb.job_cancel(${id}, 'ahmed')`;
  assert.equal(await requeue(id), 'gone');
  assert.equal((await sql`select state from cb.jobs where id = ${id}`)[0].state, 'cancelled');
  void runner;
});
