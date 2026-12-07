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

test('cb next never newly claims a gated card, its own assigned one included; it stays in Next with its assignee', async () => {
  const sql = await db();
  const own = await add(sql, '[GATED] mine', [], 'B1@pc');
  const tagged = await add(sql, 'tagged mine', ['gated'], 'B1@pc');
  assert.match(cb(['next', 'demo']).stdout, /nothing to claim/);
  for (const id of [own, tagged]) assert.deepEqual(Object.values(await status(sql, id)), ['next', 'B1@pc']);
  assert.equal(JSON.parse(cb(['next', 'demo', '--json']).stdout).claimed, null);
});

test('a gated card already in progress stays with its holder', async () => {
  const sql = await db();
  const id = await add(sql, '[GATED] held', [], 'B1@pc');
  await sql`update cb.tasks set status = 'in_progress' where id = ${id}`;
  assert.match(cb(['mine']).stdout, new RegExp(`#${id}`));
  assert.deepEqual(Object.values(await status(sql, id)), ['in_progress', 'B1@pc']);
});

test('cb start offers no claim of a gated card, lists it as skipped, and says the same in --json', async () => {
  const sql = await db();
  const g = await add(sql, '[GATED] parked');
  const env = { HERDR_PANE_ID: 'p1', CB_MACHINE: 'pc' };
  const r = cb(['start'], env);
  assert.doesNotMatch(r.stdout, /cb next\s+claim/, r.stdout);
  assert.match(r.stdout, new RegExp(`skipped, not for you to take: #${g}: parked [(]gated[)]`), r.stdout);
  assert.match(JSON.parse(cb(['start', '--json'], env).stdout).text, new RegExp(`#${g}: parked`));
  assert.deepEqual(Object.values(await status(sql, g)), ['next', null]);
  await add(sql, 'plain work');
  assert.match(cb(['start'], env).stdout, /cb next\s+claim #\d+/);
});

test('the skipped line keeps role eligibility: a reviewer in a staged project is not told about a build card', async () => {
  const sql = await db();
  await sql`insert into cb.sessions (machine, pane, actor, project, agent, role) values ('pc', 'p3', 'R1@pc', 'demo', 'claude', 'reviewer')`;
  await sql`select cb.project_pipeline('demo', true, 'ahmed')`;
  const g = await add(sql, '[GATED] build it');
  await sql`update cb.tasks set stage = 'build' where id = ${g}`;
  const asReviewer = runCb(['next', 'demo'], { CB_ACTOR: 'R1@pc' }).out;
  assert.doesNotMatch(asReviewer, new RegExp(`#${g}`), asReviewer);
  const asBuilder = cb(['next', 'demo']).stdout;
  assert.match(asBuilder, new RegExp(`#${g}: parked`), asBuilder);
});

test('cb help next says how to park a card', () => {
  assert.match(cb(['help', 'next']).stdout, /gated/i);
});

test('#6888: cb next skips cards tagged parked, umbrella or plan, and a card with open subtasks; it names why', async () => {
  const sql = await db();
  const ids: Record<string, number> = {};
  for (const tag of ['parked', 'umbrella', 'plan']) ids[tag] = await add(sql, `${tag} card`, [tag]);
  const parent = await add(sql, 'parent card');
  const child = Number((await sql`select cb.task_add(project => 'demo', title => 'child', status => 'backlog', parent => ${String(parent)}) as id`)[0].id);
  const r = cb(['next', 'demo']);
  assert.match(r.stdout, /nothing to claim/, r.stdout + r.stderr);
  for (const tag of ['parked', 'umbrella', 'plan']) assert.match(r.stdout, new RegExp(`#${ids[tag]}: parked [(]${tag}[)]`), r.stdout);
  assert.match(r.stdout, new RegExp(`#${parent}: parked [(]open subtasks[)]`), r.stdout);
  for (const id of [...Object.values(ids), parent]) assert.deepEqual(Object.values(await status(sql, id)), ['next', null]);
  // once its subtasks are closed the parent is ordinary work again
  await sql`update cb.tasks set status = 'done' where id = ${child}`;
  assert.match(cb(['next', 'demo']).stdout, new RegExp(`^#${parent}(?![0-9])`));
});

test('#6888: cb start offers none of them either', async () => {
  const sql = await db();
  const u = await add(sql, 'umbrella card', ['umbrella']);
  const r = cb(['start'], { HERDR_PANE_ID: 'p1', CB_MACHINE: 'pc' });
  assert.doesNotMatch(r.stdout, /cb next\s+claim/, r.stdout);
  assert.match(r.stdout, new RegExp(`#${u}: parked [(]umbrella[)]`), r.stdout);
});
