// #6857 slice 5b-2: cb fail follows the project's flow: a verdict or check step sends the card to its on_fail step, back to
// whoever did that step; the lead's send back goes to the flow's page step; the words name the flow's keys. With the
// default flow nothing changes (the stage tests pin that); here, a flow whose keys are not today's stage names.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './cb-run.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));

const step = (key: string, kind: string, cap: string | null, o: { not_by?: string[]; on_fail?: string | null } = {}) =>
  ({ key, label: key, kind, cap, optional_for: [], not_by: o.not_by ?? [], on_fail: o.on_fail ?? null });
const FLOW = [step('spec', 'page', 'design'), step('ok', 'approve', null, { on_fail: 'spec' }), step('make', 'change', 'build'),
  step('look', 'verdict', 'review', { not_by: ['make', 'spec'], on_fail: 'make' }), step('ship', 'merge', 'merge'),
  step('try', 'check', 'qa', { not_by: ['make'], on_fail: 'make' })];
async function setup(steps = FLOW) {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.project_pipeline('demo', true, 'ahmed')`;
  await sql`insert into cb.flows (project, version, steps, updated_by) values ('demo', 2, ${sql.json(steps as any)}, 'ahmed')`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values
    ('mac', 'p1', 'B1@mac', 'demo', 'builder'), ('mac', 'p2', 'R1@mac', 'demo', 'reviewer'), ('mac', 'p3', 'Q1@mac', 'demo', 'qa'),
    ('pc', 'p4', 'orch@pc', 'demo', null)`;
  return sql;
}
const card = async (sql: any, stage: string, holder: string | null) => {
  const id = Number((await sql`select cb.task_add(project => 'demo', title => 'c', type => 'feature', status => 'next', actor => 'orch@pc') as id`)[0].id);
  await sql`update cb.tasks set crew = '{"make": "B1@mac", "spec": "O1@mac"}' where id = ${id}`;
  await sql`select cb._stage_move(${id}, ${stage}, ${holder}, 'x')`;
  return id;
};
const fail = async (sql: any, id: number, actor: string, to: string | null = null) =>
  (await sql`select cb.stage_fail(${String(id)}, 'wrong', ${to}, ${actor}) as r`)[0].r;
const row = async (sql: any, id: number) => (await sql`select stage, assignee from cb.tasks where id = ${id}`)[0];

test('a failed verdict can return an open card to a change step keyed done', async () => {
  const sql = await setup([step('done', 'change', 'build'), step('look', 'verdict', 'review', { on_fail: 'done' })]);
  const id = await card(sql, 'look', 'R1@mac');
  await sql`update cb.tasks set crew = '{"done": "B1@mac"}' where id = ${id}`;
  await fail(sql, id, 'R1@mac');
  assert.deepEqual({ ...(await sql`select stage, status, assignee from cb.tasks where id = ${id}`)[0] },
    { stage: 'done', status: 'next', assignee: 'B1@mac' });
});

test('failing back to approval opens a fresh question that advances the card', async () => {
  const sql = await setup([step('spec', 'page', 'build'), step('ok', 'approve', null, { on_fail: 'spec' }),
    step('make', 'change', 'build'), step('look', 'verdict', 'review', { on_fail: 'ok' })]);
  const id = await card(sql, 'spec', 'B1@mac');
  await sql`select cb.page_set('plan', task => ${String(id)}, actor => 'B1@mac')`;
  await sql`select cb.stage_pass(${String(id)}, 'ready', '{}', 'B1@mac')`;
  const approve = async () => {
    const open = await sql`select id from cb.questions where approval_for = ${id} and status = 'open'`;
    assert.equal(open.length, 1);
    await sql`select cb.answer(${String(open[0].id)}, 'Approve', 'ahmed')`;
    assert.equal((await row(sql, id)).stage, 'make');
    return open[0].id;
  };
  const first = await approve();
  await sql`select cb.stage_pass(${String(id)}, 'ready', '{"pr":"https://github.com/o/r/pull/1"}', 'B1@mac')`;
  await sql`update cb.tasks set assignee = 'R1@mac' where id = ${id}`;
  assert.equal(await fail(sql, id, 'R1@mac'), 'ok');
  assert.notEqual(await approve(), first);
});

test('5b-2: a verdict or check step sends the card to its on_fail step, back to whoever did that step', async () => {
  const sql = await setup();
  const a = await card(sql, 'look', 'R1@mac');
  assert.equal(await fail(sql, a, 'R1@mac'), 'make');
  assert.deepEqual({ ...(await row(sql, a)) }, { stage: 'make', assignee: 'B1@mac' });
  const b = await card(sql, 'try', 'Q1@mac');
  assert.equal(await fail(sql, b, 'Q1@mac'), 'make');
});

test('5b-2 (R4): --to takes a mixed-case key as the flow spells it; the default stages keep any case', async () => {
  const sql = await setup();
  const steps = FLOW.map((s) => (s.key === 'spec' ? { ...s, key: 'Spec' } : s.on_fail === 'spec' ? { ...s, on_fail: 'Spec' } : s));
  await sql`insert into cb.flows (project, version, steps, updated_by) values ('demo', 3, ${sql.json(steps as any)}, 'ahmed')`;
  const id = await card(sql, 'make', 'B1@mac');
  await sql`update cb.tasks set crew = '{"make": "B1@mac", "Spec": "O1@mac"}' where id = ${id}`;
  await assert.rejects(fail(sql, id, 'R1@mac', 'nope'), /to is Spec \(default: make\)/);
  assert.equal(await fail(sql, id, 'orch@pc', 'Spec'), 'Spec');
  assert.deepEqual({ ...(await row(sql, id)) }, { stage: 'Spec', assignee: 'O1@mac' });
  await sql`delete from cb.flows where project = 'demo'`;
  const d = await card(sql, 'build', 'B1@mac');
  assert.equal(await fail(sql, d, 'orch@pc', 'DESIGN'), 'design', 'the default flow: any case, as before');
});

test('5b-2: the lead sends a card back to the flow\'s page step; --to names the flow\'s keys', async () => {
  const sql = await setup();
  const a = await card(sql, 'look', 'R1@mac');
  await assert.rejects(fail(sql, a, 'R1@mac', 'nope'), /to is spec \(default: make\)/);
  const b = await card(sql, 'make', 'B1@mac');
  assert.equal(await fail(sql, b, 'orch@pc', 'spec'), 'spec');
  assert.deepEqual({ ...(await row(sql, b)) }, { stage: 'spec', assignee: 'O1@mac' });
});
