// #6881: Ahmed's setting for the seconds between two of a runner's DB test stack starts (cb.runners.stack_gap_set, #4710):
// cb.runner_limits_set takes it with the slots and the lanes. Real database, in the style of test/runner-queue.test.ts.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { postgres, freshDb, TEST_URL } from './helpers.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));

async function setup() {
  const sql = await freshDb(); clients.push(sql); // cb-web: the dashboard
  const runner = postgres(TEST_URL, { onnotice: () => {}, max: 1, connection: { application_name: 'cb-runner/test' } }); clients.push(runner);
  await runner`select cb.runner_hello('pc', 'http://127.0.0.1:1', ${runner.json([])}, 4, 2)`;
  const row = async () => ({ ...(await sql`select slots_set, lanes_set, stack_gap_set, set_by from cb.runners where name = 'pc'`)[0] });
  return { sql, runner, row };
}

test('stack gap: Ahmed sets it, the runner reads it, the other settings are left alone', async () => {
  const { sql, runner, row } = await setup();
  const [{ s }] = await sql`select cb.runner_limits_set('pc', null, null, 'ahmed', stack_gap => 10) as s`;
  assert.deepEqual(s, { name: 'pc', slots_set: null, lanes_set: null, stack_gap_set: 10 });
  assert.deepEqual(await row(), { slots_set: null, lanes_set: null, stack_gap_set: 10, set_by: 'ahmed' });
  assert.equal((await runner`select cb.runner_settings('pc') as s`)[0].s.stack_gap_set, 10);
  // slots and lanes set or cleared keep the gap; the gap set keeps them
  await sql`select cb.runner_limits_set('pc', 6, 2, 'ahmed')`;
  await sql`select cb.runner_limits_set('pc', null, null, 'ahmed', clear_lanes => true)`;
  assert.deepEqual(await row(), { slots_set: 6, lanes_set: null, stack_gap_set: 10, set_by: 'ahmed' });
  await sql`select cb.runner_limits_set('pc', null, null, 'ahmed', stack_gap => 0)`; // 0: no wait at all
  assert.deepEqual(await row(), { slots_set: 6, lanes_set: null, stack_gap_set: 0, set_by: 'ahmed' });
  // null keeps it; clear goes back to the runner's 30 s
  await sql`select cb.runner_limits_set('pc', 8, null, 'ahmed')`;
  assert.equal((await row()).stack_gap_set, 0);
  await sql`select cb.runner_limits_set('pc', null, null, 'ahmed', clear_stack_gap => true)`;
  assert.deepEqual(await row(), { slots_set: 8, lanes_set: null, stack_gap_set: null, set_by: 'ahmed' });
});

test('stack gap: 0 to 300 seconds, Ahmed only, on a runner that exists', async () => {
  const { sql, row } = await setup();
  await sql`select cb.runner_limits_set('pc', null, null, 'ahmed', stack_gap => 300)`;
  for (const bad of [-1, 301]) await assert.rejects(sql`select cb.runner_limits_set('pc', null, null, 'ahmed', stack_gap => ${bad})`, /stack gap must be 0 to 300/);
  assert.equal((await row()).stack_gap_set, 300, 'a refused value changes nothing');
  await assert.rejects(sql`select cb.runner_limits_set('pc', null, null, 'cai', stack_gap => 10)`, /only Ahmed/);
  await assert.rejects(sql`select cb.runner_limits_set('ghost', null, null, 'ahmed', stack_gap => 10)`, /no runner ghost/);
  // the range holds on the row itself, whatever writes it (as the slots' does)
  await assert.rejects(sql`update cb.runners set stack_gap_set = 301`, /runners_stack_gap_set_check/);
});

test('stack gap: a change wakes the Runners page (cb_queue), like the slots', async () => {
  const { sql } = await setup();
  const listener = postgres(TEST_URL, { onnotice: () => {}, max: 1 }); clients.push(listener);
  let woke = 0;
  await listener.listen('cb_queue', () => { woke++; });
  const before = woke;
  await sql`select cb.runner_limits_set('pc', null, null, 'ahmed', stack_gap => 10)`;
  for (let i = 0; i < 50 && woke === before; i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(woke > before, 'no cb_queue notice after the change');
});

// the Runners page shows the number it sets
test('stack gap: cb.runner_queue lists it with the runner', async () => {
  const { sql } = await setup();
  const gap = async () => (await sql`select cb.runner_queue(null, 1) as q`)[0].q.runners[0].stack_gap_set;
  assert.equal(await gap(), null);
  await sql`select cb.runner_limits_set('pc', null, null, 'ahmed', stack_gap => 10)`;
  assert.equal(await gap(), 10);
});
