// #6857 slice 5b-1: cb pass follows the project's flow: the next step in flow order, each step's capability and its
// crew rule (not_by), by kind. With the default flow nothing changes (the stage tests pin that); here, saved flows.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './cb-run.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));

const step = (key: string, kind: string, cap: string | null, o: { not_by?: string[]; on_fail?: string | null } = {}) =>
  ({ key, label: key, kind, cap, optional_for: [], not_by: o.not_by ?? [], on_fail: o.on_fail ?? null });
async function setup(steps: unknown[]) {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.project_pipeline('demo', true, 'ahmed')`;
  await sql`insert into cb.flows (project, version, steps, updated_by) values ('demo', 2, ${sql.json(steps as any)}, 'ahmed')`;
  await sql`insert into cb.roles (name, caps, scope, letter) values ('dual', '{build,review,move}', 'repo', 'D')`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values
    ('mac', 'p1', 'B1@mac', 'demo', 'builder'), ('mac', 'p2', 'R1@mac', 'demo', 'reviewer'), ('mac', 'p3', 'D1@mac', 'demo', 'dual'),
    ('pc', 'p4', 'orch@pc', 'demo', null)`;
  return sql;
}
const card = async (sql: any, stage: string, holder: string | null) => {
  const id = Number((await sql`select cb.task_add(project => 'demo', title => 'c', type => 'feature', status => 'next', actor => 'orch@pc') as id`)[0].id);
  await sql`select cb._stage_move(${id}, ${stage}, ${holder}, 'x')`;
  return id;
};
const pass = async (sql: any, id: number, actor: string, links: object = {}) =>
  (await sql`select cb.stage_pass(${String(id)}, 'did it', ${sql.json(links as any)}, ${actor}) as r`)[0].r;
const PR = { pr: 'https://github.com/o/r/pull/1' };

test('5b-1: a flow with no review step: build passes to merge, and merge passes to done', async () => {
  const sql = await setup([step('build', 'change', 'build'), step('merge', 'merge', 'merge')]);
  const id = await card(sql, 'build', 'B1@mac');
  assert.equal(await pass(sql, id, 'B1@mac', PR), 'merge');
  assert.equal(await pass(sql, id, 'orch@pc', { commit: 'abc1234' }), 'done');
});

test('5b-1: a step is passed by its capability and its kind, under its own key; its crew rule is read from the flow', async () => {
  const sql = await setup([step('build', 'change', 'build'), step('check', 'verdict', 'review', { not_by: ['build'], on_fail: 'build' })]);
  const id = await card(sql, 'build', 'D1@mac');
  await assert.rejects(pass(sql, id, 'D1@mac'), /give the pull request: --pr <url>/, 'a change step needs its PR');
  assert.equal(await pass(sql, id, 'D1@mac', PR), 'check');
  assert.equal((await sql`select crew ->> 'build' as b from cb.tasks where id = ${id}`)[0].b, 'D1@mac');
  await sql`update cb.tasks set assignee = 'B1@mac' where id = ${id}`;
  await assert.rejects(pass(sql, id, 'B1@mac'), /check is passed by a reviewer session/, 'the step\'s capability decides, its key names it');
  await sql`update cb.tasks set assignee = 'D1@mac' where id = ${id}`;
  await assert.rejects(pass(sql, id, 'D1@mac'), /you built it: another reviewer passes review/, 'not_by from the flow');
  await sql`update cb.tasks set assignee = 'R1@mac' where id = ${id}`;
  assert.equal(await pass(sql, id, 'R1@mac'), 'done');
  assert.equal((await sql`select crew ->> 'check' as c from cb.tasks where id = ${id}`)[0].c, 'R1@mac', 'crew under the step key');
});

test('a verdict keyed done stays open until its holder passes it', async () => {
  const sql = await setup([step('make', 'change', 'build'), step('done', 'verdict', 'review')]);
  const id = await card(sql, 'make', 'B1@mac');
  await pass(sql, id, 'B1@mac', PR);
  assert.deepEqual({ ...(await sql`select stage, status, assignee from cb.tasks where id = ${id}`)[0] },
    { stage: 'done', status: 'next', assignee: null });
  await sql`update cb.tasks set assignee = 'R1@mac' where id = ${id}`;
  await pass(sql, id, 'R1@mac');
  assert.equal((await sql`select status from cb.tasks where id = ${id}`)[0].status, 'done');
});

test('named approval protects the page and follows both answers', async () => {
  const sql = await setup([step('spec', 'page', 'build'), step('signoff', 'approve', null, { on_fail: 'spec' }), step('make', 'change', 'build')]);
  const id = await card(sql, 'spec', 'B1@mac');
  await sql`select cb.page_set('plan', task => ${String(id)}, actor => 'B1@mac')`;
  for (const [answer, target, holder] of [['Changes needed', 'spec', 'B1@mac'], ['Approve', 'make', null]]) {
    assert.equal(await pass(sql, id, 'B1@mac'), 'signoff');
    assert.equal((await sql`select status from cb.tasks where id = ${id}`)[0].status, 'review');
    const q = (await sql`select id from cb.questions where approval_for = ${id} and status = 'open'`)[0].id;
    await assert.rejects(sql`select cb._approval_guard(${q})`, /is the approval/);
    await assert.rejects(sql`select cb.page_set('changed', task => ${String(id)}, actor => 'B1@mac')`, /waits for Ahmed/);
    await sql`select cb.answer(${String(q)}, ${answer}, 'ahmed')`;
    assert.deepEqual({ ...(await sql`select stage, assignee from cb.tasks where id = ${id}`)[0] }, { stage: target, assignee: holder });
  }
});

test('successive approval steps each require their own owner answer', async () => {
  const sql = await setup([step('spec', 'page', 'build'), step('first', 'approve', null), step('second', 'approve', null), step('make', 'change', 'build')]);
  const id = await card(sql, 'spec', 'B1@mac');
  await sql`select cb.page_set('plan', task => ${String(id)}, actor => 'B1@mac')`;
  assert.equal(await pass(sql, id, 'B1@mac'), 'first');
  for (const next of ['second', 'make']) {
    const open = await sql`select id, page_version from cb.questions where approval_for = ${id} and status = 'open'`;
    assert.equal(open.length, 1);
    assert.equal(open[0].page_version, 1);
    await sql`select cb.answer(${String(open[0].id)}, 'Approve', 'ahmed')`;
    assert.equal((await sql`select stage from cb.tasks where id = ${id}`)[0].stage, next);
  }
  assert.equal((await sql`select id from cb.questions where approval_for = ${id} and status = 'delivered'`).length, 2);
});

test('a card starting at approval gets a question when it enters the queue', async () => {
  const sql = await setup([step('signoff', 'approve', null, { on_fail: 'make' }), step('make', 'change', 'build')]);
  for (const status of ['next', 'backlog']) {
    const id = (await sql`select cb.task_add('demo', 'proposal', status => ${status}, type => 'feature', actor => 'orch@pc') as id`)[0].id;
    if (status === 'backlog') {
      assert.equal((await sql`select id from cb.questions where approval_for = ${id}`).length, 0);
      await sql`select cb.task_move(${String(id)}, 'next', actor => 'orch@pc')`;
    }
    const open = await sql`select id from cb.questions where approval_for = ${id} and status = 'open'`;
    assert.equal(open.length, 1);
    assert.equal((await sql`select status from cb.tasks where id = ${id}`)[0].status, 'review');
    await sql`select cb.answer(${String(open[0].id)}, 'Approve', 'ahmed')`;
    assert.equal((await sql`select stage from cb.tasks where id = ${id}`)[0].stage, 'make');
  }
});
