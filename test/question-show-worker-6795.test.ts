// #6795 (R3's NO-GO #1153): cb mem show Q<n> over the worker API. The read authorizes by the actor it is given, so the worker
// route must hold that actor to the key's own machine, as it does for a write: the claimed seat is what the key may be.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { postgres } from './helpers.ts';
import { freshDb, TEST_URL } from './helpers.ts'; // sets CB_DATABASE_URL before the server's db client loads

const { app } = await import('../server/main.ts');
const { sql: serverSql } = await import('../server/db.ts');
const { closeWorker } = await import('../server/worker.ts');
const { OPS } = await import('../server/ops.ts');

const clients: any[] = [];
after(() => Promise.all([...clients.map((c) => c.end()), closeWorker(), serverSql.end()]));

const call = (key: string, fn: string, args: object = {}) => app.request(`/w/v1/call/${fn}`, {
  method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify({ args }),
});

async function board() {
  await closeWorker();
  const sql = await freshDb();
  const session = postgres(TEST_URL, { onnotice: () => {}, max: 1, connection: { application_name: 'cb' } });
  clients.push(sql, session);
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.ensure_project('other')`;
  // two seats of demo (one on each machine) and one of the other project on the key's machine
  await session`select cb.iam('boxa', 'p1', 'B1@boxa', 'demo', 'builder')`;
  await session`select cb.iam('boxb', 'p1', 'B9@boxb', 'demo', 'builder')`;
  await session`select cb.iam('boxa', 'p2', 'C1@boxa', 'other', 'builder')`;
  const q = (await session`select cb.ask('demo', 'Merge now?', ${session.json([{ label: 'Yes' }, { label: 'No' }])}, false, null, null, null, false, 'B1@boxa') as q`)[0].q;
  await sql`select cb.answer(${String(q)}, 'Yes', 'ahmed')`;
  const key = (await sql`select cb.key_issue('boxa', 'machine', null) as key`)[0].key;
  return { sql, key, q };
}

test('#6795: the question read is bound to the key: a seat of its machine reads its own project; no other claimed seat does', async () => {
  const { key, q } = await board();
  assert.equal(OPS.question_show?.kinds.includes('machine'), true, 'listed for a machine key');

  // authorized: a seat of the key's machine, bound to the question's project
  const ok = await call(key, 'question_show', { id: `Q${q}`, actor: 'B1@boxa' });
  assert.equal(ok.status, 200, await ok.clone().text());
  const body = (await ok.json() as any).result;
  assert.equal(body.body, 'Merge now?');
  assert.equal(body.answer, 'Yes');
  assert.deepEqual(body.picked, ['Yes']);

  // a seat of another machine (bound to the same project), the owner, no actor, a list, an odd name: the key may not be them
  for (const actor of ['B9@boxb', 'ahmed', 'ahmed@boxa', 'supervisor', 'B1', '', null, undefined, ['B1@boxa']]) {
    const res = await call(key, 'question_show', { id: `Q${q}`, ...(actor === undefined ? {} : { actor }) });
    assert.equal(res.status, 403, `actor ${JSON.stringify(actor)}: ${await res.text()}`);
  }
  // the key's own machine, but a seat of another project, or a name that never bound: the SQL refuses
  for (const actor of ['C1@boxa', 'nobody@boxa']) {
    const res = await call(key, 'question_show', { id: `Q${q}`, actor });
    assert.notEqual(res.status, 200, `actor ${actor}`);
    assert.match(await res.text(), /not in your project/);
  }
});

test('#6795: the memory read takes no question, and the question read is volatile (its actor is held to the key)', async () => {
  const { key, q, sql } = await board();
  const res = await call(key, 'mem_show', { id: `Q${q}` });
  assert.notEqual(res.status, 200);
  assert.match(await res.text(), /bad memory id/);
  // the reason the route binds it: a volatile function, which is what worker.ts bind runs for
  assert.equal((await sql`select provolatile from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'cb' and p.proname = 'question_show'`)[0].provolatile, 'v');
});
