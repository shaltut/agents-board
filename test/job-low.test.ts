// #6841: cb run --low. A low job is claimed only when no normal job of the same project is queued.
// Jobs with the same runner eligibility keep their queue order within each priority. Another project's
// normal job does not hold this project's low one. cb jobs marks it, a retry keeps it, and the 3 h
// same-check reuse does not grow a second job because of the flag.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { postgres, freshDb, TEST_URL } from './helpers.ts';
import { runCb } from './cb-run.ts';
import { help } from '../cli/help.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
const conn = (app: string) => { const c = postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: app } }); clients.push(c); return c; };

async function setup() {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.ensure_project('other')`;
  await sql`update cb.projects set squad = '{"roles": {"builder": {}}}'::jsonb`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values
    ('mac','p2','B1@mac','demo','builder'), ('mac','p6','B2@mac','other','builder')`;
  const recipes = [
    { project: 'demo', recipe: 'test', params: {}, db: false },
    { project: 'other', recipe: 'test', params: {}, db: false },
  ];
  const runner = conn('cb-runner/pc');
  const mac = conn('cb-runner/mac');
  await runner`select cb.runner_hello('pc', 'http://127.0.0.1:1', ${runner.json(recipes as any)})`;
  await mac`select cb.runner_hello('mac', 'http://127.0.0.1:1', ${mac.json(recipes as any)})`;
  return { sql, runner, mac };
}
const demo = { HERDR_PANE_ID: 'p2', CB_MACHINE: 'mac', CB_ACTOR: '' };
const other = { HERDR_PANE_ID: 'p6', CB_MACHINE: 'mac', CB_ACTOR: '' };
const idOf = (r: { code: number; out: string; err: string }) => { assert.equal(r.code, 0, r.err || r.out); return JSON.parse(r.out); };

test('#6841: a low job waits only for normal jobs of its own project', async () => {
  const { sql, runner, mac } = await setup();

  // the same check is still one job: --low does not split it from a plain run
  const followed = idOf(runCb(['run', 'test', '--sha', '1111111', '--low', '--json'], demo));
  const again = idOf(runCb(['run', 'test', '--sha', '1111111', '--json'], demo));
  assert.equal(again.id, followed.id);
  assert.equal(again.same, true);
  await sql`select cb.job_cancel(${followed.id}, 'ahmed')`;

  const a = idOf(runCb(['run', 'test', '--sha', 'aaaaaaa', '--low', '--json'], demo));
  const b = idOf(runCb(['run', 'test', '--sha', 'bbbbbbb', '--low', '--json'], other));
  const c = idOf(runCb(['run', 'test', '--sha', 'ccccccc', '--json'], demo));
  const d = idOf(runCb(['run', 'test', '--sha', 'ddddddd', '--json'], demo));
  const e = idOf(runCb(['run', 'test', '--sha', 'eeeeeee', '--low', '--json'], demo));
  assert.equal((await sql`select low from cb.jobs where id = ${a.id}`)[0].low, true);
  assert.equal((await sql`select low from cb.jobs where id = ${c.id}`)[0].low, false);
  // c is a normal job queued after a low one of the same project: that low one is not ahead of it
  assert.equal(c.ahead, 1);
  assert.equal(d.ahead, 2);
  // e waits behind both normals and the earlier low one, and behind the other project's low one
  assert.equal(e.ahead, 4);

  const listed = runCb(['jobs'], demo);
  assert.match(listed.out, new RegExp(`#${a.id} queued demo test at aaaaaaa by B1@mac, low`));
  assert.doesNotMatch(listed.out, new RegExp(`#${c.id} queued demo test at ccccccc by B1@mac, low`));

  // moving the low job to the front does not let it pass a normal job of its project
  await sql`select cb.job_move(${a.id}, 'next', 'ahmed')`;
  const waiting = (await sql`select cb.runner_queue() as q`)[0].q.waiting.map((w: any) => Number(w.id));
  assert.deepEqual(waiting, [b.id, c.id, d.id, a.id, e.id]);

  const got = [];
  for (let j; (j = (await runner`select cb.job_claim('pc', true) as j`)[0].j);) got.push(Number(j.id));
  assert.deepEqual(got, [b.id, c.id, d.id, a.id, e.id]);

  await runner`select cb.job_finish(${a.id}, 'pc', 'failed', 1, 'no')`;
  const retried = idOf(runCb(['job', 'retry', String(a.id), '--json'], demo));
  assert.equal((await sql`select low from cb.jobs where id = ${retried.id}`)[0].low, true);
  const f = idOf(runCb(['run', 'test', '--sha', 'fffffff', '--json'], demo));
  assert.equal(Number((await runner`select cb.job_claim('pc', true) as j`)[0].j.id), f.id);
  assert.equal(Number((await runner`select cb.job_claim('pc', true) as j`)[0].j.id), retried.id);

  const pinned = idOf(runCb(['run', 'test', '--sha', '2222222', '--low', '--runner', 'mac', '--json'], demo));
  assert.equal((await runner`select cb.job_claim('pc', true) as j`)[0].j, null);
  assert.equal(Number((await mac`select cb.job_claim('mac', true) as j`)[0].j.id), pinned.id);
  assert.ok(JSON.stringify(help('run')).includes('--low'));
});

// R4 NO-GO #996: once its project's last normal job is claimed, an older low job is next: the queue and "ahead" say so
test('#6841: the queue, ahead and job_move agree with the order one runner claims in', async () => {
  const { sql, runner } = await setup();
  const order = async () => (await sql`select cb.runner_queue() as q`)[0].q.waiting.map((w: any) => Number(w.id));
  const claimAll = async () => { const got = []; for (let j; (j = (await runner`select cb.job_claim('pc', true) as j`)[0].j);) got.push(Number(j.id)); return got; };
  const aLow = idOf(runCb(['run', 'test', '--sha', 'aaaaaaa', '--low', '--json'], demo));
  const aNormal = idOf(runCb(['run', 'test', '--sha', 'bbbbbbb', '--json'], demo));
  const bNormal = idOf(runCb(['run', 'test', '--sha', 'ccccccc', '--json'], other));
  assert.deepEqual(await order(), [aNormal.id, aLow.id, bNormal.id]);
  assert.equal(bNormal.ahead, 2);
  assert.deepEqual(await claimAll(), [aNormal.id, aLow.id, bNormal.id]);

  // an up among normal jobs moves it past the normal job before it, not past a low one it already goes before
  const n1 = idOf(runCb(['run', 'test', '--sha', '1111111', '--json'], demo));
  const low = idOf(runCb(['run', 'test', '--sha', '2222222', '--low', '--json'], demo));
  const n2 = idOf(runCb(['run', 'test', '--sha', '3333333', '--json'], demo));
  assert.equal((await sql`select cb.job_move(${n2.id}, 'up', 'ahmed') as r`)[0].r.moved, true);
  assert.deepEqual(await order(), [n2.id, n1.id, low.id]);
  assert.deepEqual(await claimAll(), [n2.id, n1.id, low.id]);
});

// R4 NO-GO #989: a normal job this runner cannot take (pinned to another) still holds the project's low job back
test('#6841: a normal job pinned to another runner keeps a low job of its project waiting on every runner', async () => {
  const { runner, mac } = await setup();
  const claimPc = async () => (await runner`select cb.job_claim('pc', true) as j`)[0].j;
  const normal = idOf(runCb(['run', 'test', '--sha', 'aaaaaaa', '--runner', 'mac', '--json'], demo));
  const low = idOf(runCb(['run', 'test', '--sha', 'bbbbbbb', '--low', '--json'], demo));
  const lowPc = idOf(runCb(['run', 'test', '--sha', 'ccccccc', '--low', '--runner', 'pc', '--json'], demo));
  const unrelated = idOf(runCb(['run', 'test', '--sha', 'ddddddd', '--json'], other));
  // the normal pinned to mac is why each low job waits: it counts ahead of them
  assert.equal(low.ahead, 1);
  assert.equal(lowPc.ahead, 1, 'only the blocking normal job is ahead of the pin');
  assert.equal(Number((await claimPc()).id), unrelated.id, 'another project\'s work still runs');
  assert.equal(await claimPc(), null, 'pc leaves the low jobs while demo\'s normal job waits for mac');
  assert.equal(Number((await mac`select cb.job_claim('mac', true) as j`)[0].j.id), normal.id);
  assert.equal(Number((await claimPc()).id), lowPc.id, 'once mac takes the normal, pc prefers its pinned low job');
  assert.equal(Number((await claimPc()).id), low.id);
});

test('#7147: a pinned low job waits through the claim position of its last normal blocker', async () => {
  const { runner } = await setup();
  const earlier = idOf(runCb(['run', 'test', '--sha', 'ccccccc', '--json'], other));
  const normal = idOf(runCb(['run', 'test', '--sha', 'aaaaaaa', '--json'], demo));
  const low = idOf(runCb(['run', 'test', '--sha', 'bbbbbbb', '--low', '--runner', 'pc', '--json'], demo));
  assert.equal(low.ahead, 2);
  assert.equal(Number((await runner`select cb.job_claim('pc', true) as j`)[0].j.id), earlier.id);
  assert.equal(Number((await runner`select cb.job_claim('pc', true) as j`)[0].j.id), normal.id);
  assert.equal(Number((await runner`select cb.job_claim('pc', true) as j`)[0].j.id), low.id);
});
