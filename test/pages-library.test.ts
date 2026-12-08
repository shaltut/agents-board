// The Pages library (#6858): every card and area page listed with its state, its versions, and Ahmed's direct approval.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, postgres, TEST_URL } from './helpers.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
async function seed() {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo'), cb.ensure_project('other')`;
  await sql`insert into cb.tasks (project, title) values ('demo', 'first card'), ('demo', 'second card'), ('other', 'third card')`;
  return sql;
}
const approve = (sql: any, args: Record<string, unknown>) =>
  sql.unsafe(`select cb.page_approve(${Object.keys(args).map((k, i) => `${k} => $${i + 1}`).join(', ')}) as v`, Object.values(args));
const get = async (sql: any, task: string) => (await sql`select cb.page_get(task => ${task}) as g`)[0].g;
const list = async (sql: any, a: { project?: string; q?: string; state?: string } = {}) =>
  (await sql`select cb.page_list(project => ${a.project ?? null}, q => ${a.q ?? null}, state => ${a.state ?? null}) as l`)[0].l;

test('page_approve: only Ahmed on the dashboard', async () => {
  const sql = await seed();
  await sql`select cb.page_set('v1', task => '1', actor => 'W1@mac')`;
  const session = postgres(TEST_URL, { onnotice: () => {} }); clients.push(session);
  await assert.rejects(() => session`select cb.page_approve(task => '1', actor => 'W1@mac')`, /only Ahmed/);
  await assert.rejects(() => approve(sql, { task: '1', actor: 'sam' }), /only Ahmed/);
  assert.equal((await get(sql, '1')).approved_version, null);
});

test('page_approve: a card page is approved, the card carries the version, the approval names who and the Q', async () => {
  const sql = await seed();
  await sql`select cb.page_set('v1', task => '1', actor => 'W1@mac')`;
  await sql`select cb.page_set('v2', task => '1', actor => 'W1@mac')`;
  await sql`select cb.iam('mac', 'test', 'W1@mac', 'demo')`;
  const [{ q }] = await sql`select cb.ask('demo', 'is v2 right?', '["Yes","No"]'::jsonb, actor => 'W1@mac') as q`;
  await assert.rejects(() => approve(sql, { task: '1', question: q }), /not answered/);
  await assert.rejects(() => approve(sql, { task: '1', question: 999999 }), /no question/);
  await assert.rejects(() => approve(sql, { task: '1', version: 7 }), /no v7/);
  await sql`select cb.answer(${q}::text, 'Yes', 'ahmed')`;
  assert.equal((await approve(sql, { task: '1', question: q }))[0].v, 2); // no version: the current one
  assert.equal((await sql`select approved_version from cb.tasks where id = 1`)[0].approved_version, 2);
  const g = await get(sql, '1');
  assert.equal(g.approved_version, 2);
  assert.equal(g.approval.by, 'ahmed'); assert.equal(Number(g.approval.q), Number(q)); assert.ok(g.approval.at);
  assert.equal(g.approved_by, 'W1@mac', 'approved_by stays the author of the approved version');
  // an older version can be approved again, without a Q
  await approve(sql, { task: '1', version: 1 });
  const g1 = await get(sql, '1');
  assert.equal(g1.approved_version, 1); assert.equal(g1.approval.q, null);
  assert.equal((await sql`select count(*)::int as n from cb.events where task_id = 1 and summary like 'page v% approved%'`)[0].n, 2);
});

test('page_approve: a card waiting at the approval stage is approved by answering its question, never here', async () => {
  const sql = await seed();
  await sql`select cb.page_set('v1', task => '1', actor => 'W1@mac')`;
  await sql`update cb.projects set pipeline = true where slug = 'demo'`;
  await sql`update cb.tasks set stage = 'approval', status = 'review' where id = 1`;
  await assert.rejects(() => approve(sql, { task: '1' }), /waits for your approval/);
  assert.equal((await sql`select stage from cb.tasks where id = 1`)[0].stage, 'approval');
});

test('page_approve and page_get: an area page has an approved version too', async () => {
  const sql = await seed();
  await sql`select cb.page_set('a1', area => 'ui', project => 'demo', actor => 'W1@mac')`;
  await sql`select cb.page_set('a2', area => 'ui', project => 'demo', actor => 'W1@mac')`;
  await assert.rejects(() => approve(sql, { area: 'ui' }), /project/);
  assert.equal((await approve(sql, { area: 'ui', project: 'demo', version: 1 }))[0].v, 1);
  const g = (await sql`select cb.page_get(area => 'ui', project => 'demo') as g`)[0].g;
  assert.equal(g.version, 2); assert.equal(g.approved_version, 1); assert.equal(g.approved_body, 'a1');
  assert.equal(g.approval.by, 'ahmed');
});

test('page_get: the versions, newest first, without bodies, each with its approval', async () => {
  const sql = await seed();
  for (const b of ['v1', 'v2', 'v3']) await sql`select cb.page_set(${b}, task => '1', actor => 'W1@mac')`;
  await approve(sql, { task: '1', version: 2 });
  const vs = (await get(sql, '1')).versions;
  assert.deepEqual(vs.map((v: any) => v.version), [3, 2, 1]);
  assert.equal(vs[0].body, undefined);
  assert.deepEqual(vs.map((v: any) => v.approved_by), [null, 'ahmed', null]);
  assert.equal(vs[2].updated_by, 'W1@mac');
});

test('page_list: every page with its state, filtered by project, state and words', async () => {
  const sql = await seed();
  await sql`select cb.page_set('draft words', task => '1', actor => 'W1@mac')`;           // draft
  await sql`select cb.page_set('kept', task => '2', actor => 'W1@mac')`;                  // approved
  await approve(sql, { task: '2' });
  await sql`select cb.page_set('area one', area => 'ui', project => 'demo', actor => 'W1@mac')`; // changed
  await approve(sql, { area: 'ui', project: 'demo' });
  await sql`select cb.page_set('area two', area => 'ui', project => 'demo', actor => 'W1@mac')`;
  await sql`select cb.page_set('waiting', task => '3', actor => 'W1@mac')`;               // waiting
  await sql`update cb.projects set pipeline = true where slug = 'other'`;
  await sql`update cb.tasks set stage = 'approval', status = 'review' where id = 3`;
  const all = await list(sql);
  const state = Object.fromEntries(all.map((r: any) => [r.task_id ?? r.area, r.state]));
  assert.deepEqual(state, { 1: 'draft', 2: 'approved', ui: 'changed', 3: 'waiting' });
  const one = all.find((r: any) => r.task_id === 2);
  assert.equal(one.title, 'second card'); assert.equal(one.project, 'demo'); assert.equal(one.version, 1);
  assert.equal(one.approved_version, 1); assert.equal(one.updated_by, 'W1@mac'); assert.equal(one.body, undefined);
  assert.deepEqual((await list(sql, { project: 'other' })).map((r: any) => r.task_id), [3]);
  assert.deepEqual((await list(sql, { state: 'changed' })).map((r: any) => r.area), ['ui']);
  assert.deepEqual((await list(sql, { q: 'DRAFT' })).map((r: any) => r.task_id), [1]);        // body words
  assert.deepEqual((await list(sql, { q: 'second' })).map((r: any) => r.task_id), [2]);       // title words
  assert.deepEqual((await list(sql, { q: '#3' })).map((r: any) => r.task_id), [3]);          // card id
  assert.deepEqual((await list(sql, { q: 'ui' })).map((r: any) => r.area), ['ui']);         // area name
  await assert.rejects(() => list(sql, { state: 'nope' }), /state is draft, waiting, approved or changed/);
});

test('page_list: a card number too big for an id finds nothing instead of failing (#6898)', async () => {
  const sql = await seed();
  await sql`select cb.page_set('words', task => '1', actor => 'W1@mac')`;
  assert.deepEqual(await list(sql, { q: '#99999999999999999999' }), []);
  assert.deepEqual(await list(sql, { q: '99999999999999999999' }), []);
});
