// #6977: a Next card the lead assigned to a seat is that seat's next card: cb next (cb.task_claim) and the queue preview (cb.task_queue)
// put it before every unassigned card, whatever the priority or rank; another seat still never gets it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './cb-run.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
async function db() {
  const s = await freshDb(); clients.push(s);
  await s`select cb.ensure_project('demo')`;
  await s`insert into cb.sessions (machine, pane, actor, project) values ('pc', 'p1', 'B1@pc', 'demo'), ('pc', 'p2', 'B2@pc', 'demo')`;
  return s;
}
const add = async (sql: any, title: string, priority: string, assignee: string | null = null) =>
  Number((await sql`select cb.task_add(project => 'demo', title => ${title}, status => 'next', priority => ${priority}, assignee => ${assignee})`)[0].task_add);
const claim = async (sql: any, a: string) => (await sql`select * from cb.task_claim('demo', ${a})`)[0]?.title ?? null;
const queue = async (sql: any, a: string) => (await sql`select title from cb.task_queue('demo', ${a}, 10)`).map((r: any) => r.title);

test('#6977: a Next card assigned to me is claimed before an unassigned P0 and P1, and the preview lists it first', async () => {
  const sql = await db();
  await add(sql, 'unassigned P0', 'P0');
  await add(sql, 'unassigned P1', 'P1');
  await add(sql, 'mine P3', 'P3', 'B1@pc');
  assert.deepEqual(await queue(sql, 'B1@pc'), ['mine P3', 'unassigned P0', 'unassigned P1']);
  assert.equal(await claim(sql, 'B1@pc'), 'mine P3');
  assert.equal(await claim(sql, 'B1@pc'), 'unassigned P0', 'with nothing of mine left, the usual order');
});

test('#6977: another seat never gets a card assigned to me, and its own order is as before', async () => {
  const sql = await db();
  await add(sql, 'mine P0', 'P0', 'B1@pc');
  await add(sql, 'free P2', 'P2');
  await add(sql, 'B2 P3', 'P3', 'B2@pc');
  assert.deepEqual(await queue(sql, 'B2@pc'), ['B2 P3', 'free P2']);
  assert.equal(await claim(sql, 'B2@pc'), 'B2 P3');
  assert.equal(await claim(sql, 'B2@pc'), 'free P2');
  assert.equal(await claim(sql, 'B2@pc'), null, 'B1\'s card stays B1\'s');
  assert.equal(await claim(sql, 'B1@pc'), 'mine P0');
});

test('#6977: among my own assigned cards the usual order holds (priority, then rank)', async () => {
  const sql = await db();
  await add(sql, 'mine P2', 'P2', 'B1@pc');
  await add(sql, 'mine P1', 'P1', 'B1@pc');
  assert.equal(await claim(sql, 'B1@pc'), 'mine P1');
  assert.equal(await claim(sql, 'B1@pc'), 'mine P2');
});
