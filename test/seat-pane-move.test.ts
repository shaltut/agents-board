// #6777: a seat whose Claude held a stale HERDR_PANE_ID (a pane herdr no longer lists) was bound there; binding its real
// pane gave the name a second row with no role, and cb run (cb._need_seat: the name's latest row in the project) refused
// it as no squad seat while its old row still said builder. A known name binding a pane now keeps the role and area of its
// own latest other row in the same project (seen in the last 6 hours); never another name's, nor another project's. The
// refusal says how a seat binds again.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { postgres, freshDb, TEST_URL } from './helpers.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
const conn = (app: string) => { const c = postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: app } }); clients.push(c); return c; };
// per-pid pane names: the stale pane the env held, and the pane the agent really runs in
const OLD = `w5:s${process.pid}`, NEW = `w7:r${process.pid}`;

async function setup() {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.ensure_project('other')`;
  await sql`update cb.projects set squad = '{"roles": {"builder": {}}}'::jsonb where slug in ('demo', 'other')`;
  const pc = conn('cb-runner/pc');
  await pc`select cb.runner_hello('pc', 'http://127.0.0.1:1', ${pc.json([{ project: 'demo', recipe: 'test', params: {}, db: false }] as any)}, caps => ${pc.json(['pr'] as any)})`;
  const row = (pane: string) => sql`select actor, project, role, area from cb.sessions where machine = 'pc' and pane = ${pane}`.then((r: any) => r[0]);
  const run = (who: string) => conn('claude-session')`select cb.job_add('demo', 'test', 'abcdef1', '{}'::jsonb, null, ${who}) as r`.then((r: any) => r[0].r);
  return { sql, row, run };
}

test('the stale pane, then the real one: the name binding its real pane without --role keeps its role and area; cb run takes it', async () => {
  const { sql, row, run } = await setup();
  await sql`select cb.iam('pc', ${OLD}, 'B3@pc', 'demo', 'builder', 'claims')`;  // cb iam under the stale HERDR_PANE_ID
  await sql`select cb.inbox('pc', ${OLD}, 0, 'S1')`;
  await sql`select cb.inbox('pc', ${NEW}, 0, 'S1')`;                               // its relay restarted on the real pane
  await sql`select cb.iam('pc', ${NEW}, 'B3@pc', 'demo')`;                          // the words cb start gives: no --role
  assert.deepEqual(await row(NEW), { actor: 'B3@pc', project: 'demo', role: 'builder', area: 'claims' });
  await sql`select cb.inbox('pc', ${NEW}, 0, 'S1')`;  // the real pane's relay keeps that row the latest
  assert.ok((await run('B3@pc')).id, 'cb run accepts the seat');
});

test('a name whose latest row lost its role gets it back by binding that pane again (the plain cb iam <name> <project> that fixed B3)', async () => {
  const { sql, row, run } = await setup();
  await sql`select cb.iam('pc', ${OLD}, 'B3@pc', 'demo', 'builder')`;
  await sql`select cb.iam('pc', ${NEW}, 'B3@pc', 'demo')`;
  await sql`update cb.sessions set role = null where machine = 'pc' and pane = ${NEW}`;  // the row as it was on 5 Dec
  await sql`select cb.iam('pc', ${NEW}, 'B3@pc', 'demo')`;
  assert.equal((await row(NEW)).role, 'builder');
  assert.ok((await run('B3@pc')).id);
});

test('never widened: another name, another project, a row unseen for 6 hours, or a role given keep what they had', async () => {
  const { sql, row } = await setup();
  await sql`select cb.iam('pc', ${OLD}, 'B3@pc', 'demo', 'builder', 'claims')`;
  await sql`select cb.iam('pc', ${NEW}, 'W9@pc', 'demo')`;
  assert.deepEqual(await row(NEW), { actor: 'W9@pc', project: 'demo', role: null, area: null }, 'another name gets nothing of B3\'s');
  await sql`select cb.iam('pc', ${NEW}, 'B3@pc', 'other', null, null, null, null, null)`;
  assert.deepEqual(await row(NEW), { actor: 'B3@pc', project: 'other', role: null, area: null }, 'its row in another project gives nothing');
  await sql`select cb.iam('pc', ${NEW}, 'B3@pc', 'demo', 'reviewer')`;
  assert.equal((await row(NEW)).role, 'reviewer', 'a role given wins');
  await sql`delete from cb.sessions where machine = 'pc' and pane = ${NEW}`;
  await sql`update cb.sessions set last_seen = now() - interval '6 hours 1 minute' where machine = 'pc' and pane = ${OLD}`;
  await sql`select cb.iam('pc', ${NEW}, 'B3@pc', 'demo')`;
  assert.deepEqual(await row(NEW), { actor: 'B3@pc', project: 'demo', role: null, area: null }, 'a row unseen for 6 hours gives nothing');
});

test('the refusal says how a seat binds again: cb iam <name> <project>, and what its latest row holds', async () => {
  const { sql, run } = await setup();
  await sql`select cb.iam('pc', ${NEW}, 'B3@pc', 'demo')`;
  await assert.rejects(run('B3@pc'), (e: any) => {
    assert.match(e.message, /B3@pc is not a squad seat of demo/);
    assert.match(e.message, new RegExp(`pane ${NEW}@pc, has no role`));
    assert.match(e.message, /bind again from your own pane: cb iam B3@pc demo \(with --role <role> if it then shows none\)/);
    assert.match(e.message, /run the check yourself in your own worktree \(own CB_TEST_DB, --test-concurrency=1\)/);
    return true;
  });
});
