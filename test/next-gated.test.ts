// #5235: a card the lead parked (tag gated, or a title starting [GATED]) is never handed out by cb next or cb start;
// cb next says it skipped them; an assignee keeps its own
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, runCb } from './cb-run.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
async function db() {
  const s = await freshDb(); clients.push(s);
  await s`select cb.ensure_project('demo')`;
  await s`insert into cb.sessions (machine, pane, actor, project, agent, role) values ('pc', 'p1', 'B1@pc', 'demo', 'claude', 'builder')`;
  return s;
}
const cb = (args: string[], env: Record<string, string> = {}) => {
  const r = runCb(args, { CB_ACTOR: 'B1@pc', ...env });
  return { status: r.code, stdout: r.out, stderr: r.err };
};
const add = async (sql: any, title: string, labels: string[] = [], assignee: string | null = null) =>
  Number((await sql`select cb.task_add(project => 'demo', title => ${title}, status => 'next', labels => ${sql.json(labels)}, assignee => ${assignee})`)[0].task_add);
const status = async (sql: any, id: number) => (await sql`select status, assignee from cb.tasks where id = ${id}`)[0];

test('cb next skips a [GATED] title and a gated tag, says so, and leaves them in Next', async () => {
  const sql = await db();
  const a = await add(sql, '[GATED] wait for the owner setting');
  const b = await add(sql, 'tagged card', ['gated']);
  const c = await add(sql, '[gated] lower case');
  const r = cb(['next', 'demo']);
  assert.match(r.stdout, /nothing to claim/, r.stderr);
  for (const id of [a, b, c]) assert.match(r.stdout, new RegExp(`#${id}: parked`), r.stdout);
  for (const id of [a, b, c]) assert.deepEqual(Object.values(await status(sql, id)), ['next', null]);
});

test('cb next takes an ordinary card past a gated one, and one that merely mentions GATED', async () => {
  const sql = await db();
  const g = await add(sql, '[GATED] parked');
  const mention = await add(sql, 'document the GATED label');
  assert.match(cb(['next', 'demo']).stdout, new RegExp(`#${mention}(?![0-9])`));
  assert.equal((await status(sql, g)).status, 'next');
});

test('cb next still takes a gated card assigned to the seat', async () => {
  const sql = await db();
  const own = await add(sql, '[GATED] mine', [], 'B1@pc');
  assert.match(cb(['next', 'demo']).stdout, new RegExp(`#${own}(?![0-9])`));
  assert.equal((await status(sql, own)).status, 'in_progress');
});

test('cb start does not claim a gated card either', async () => {
  const sql = await db();
  const g = await add(sql, '[GATED] parked');
  cb(['start'], { HERDR_PANE_ID: 'p1', CB_MACHINE: 'pc' });
  assert.deepEqual(Object.values(await status(sql, g)), ['next', null]);
});

test('cb help next says how to park a card', () => {
  assert.match(cb(['help', 'next']).stdout, /gated/i);
});
