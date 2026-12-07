// #6857 slice 5a: a project's pipeline is a flow of steps (cb.flows). Every project has the default flow, today's six
// stages with today's caps, crew rules and returns, until Ahmed saves another (slice 6). A card's stage must be a step
// key of its project's flow (the trigger that replaced tasks_stage_check). No behaviour change with the default flow.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));

const DEFAULT = [
  { key: 'design', label: 'Design', kind: 'page', cap: 'design', optional_for: ['bug', 'chore'], not_by: [], on_fail: null },
  { key: 'approval', label: 'Approval', kind: 'approve', cap: null, optional_for: ['bug', 'chore'], not_by: [], on_fail: 'design' },
  { key: 'build', label: 'Build', kind: 'change', cap: 'build', optional_for: [], not_by: [], on_fail: null },
  { key: 'review', label: 'Review', kind: 'verdict', cap: 'review', optional_for: [], not_by: ['build', 'design'], on_fail: 'build' },
  { key: 'merge', label: 'Merge', kind: 'merge', cap: 'merge', optional_for: [], not_by: [], on_fail: null },
  { key: 'qa', label: 'QA', kind: 'check', cap: 'qa', optional_for: [], not_by: ['build'], on_fail: 'build' },
];

async function setup() {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('fl')`;
  await sql`select cb.ensure_project('other')`;
  return sql;
}
const flowOf = async (sql: any, p = 'fl') => (await sql`select cb.flow_of(${p}) as r`)[0].r;

test('#6857 5a: a project with no saved flow has the default flow, version 1: today\'s six stages', async () => {
  const sql = await setup();
  const f = await flowOf(sql);
  assert.equal(f.version, 1);
  assert.deepEqual(f.steps, DEFAULT);
  assert.equal(f.saved, false, 'the default, not a saved row');
  await assert.rejects(sql`select cb.flow_of('nosuch')`, /nosuch/);
});

test('#6857 5a: a card\'s stage must be a step of its project\'s flow; every default step and no stage pass', async () => {
  const sql = await setup();
  const [{ id }] = await sql`insert into cb.tasks (project, title) values ('fl', 'x') returning id`;
  for (const s of ['design', 'approval', 'build', 'review', 'merge', 'qa', null]) await sql`update cb.tasks set stage = ${s} where id = ${id}`;
  await assert.rejects(sql`update cb.tasks set stage = 'coding' where id = ${id}`, /stage coding is not a step of fl's flow \(design, approval, build, review, merge, qa\)/);
  await assert.rejects(sql`insert into cb.tasks (project, title, stage) values ('fl', 'y', 'nope')`, /not a step of fl's flow/);
});

test('#6857 5a: the newest saved version is the flow; a card moved to a project whose flow lacks its stage is refused', async () => {
  const sql = await setup();
  const steps = DEFAULT.filter((s) => s.key !== 'qa');
  await sql`insert into cb.flows (project, version, steps, updated_by) values ('other', 2, ${sql.json(DEFAULT)}, 'ahmed'), ('other', 3, ${sql.json(steps)}, 'ahmed')`;
  const f = await flowOf(sql, 'other');
  assert.equal(f.version, 3);
  assert.equal(f.saved, true);
  assert.deepEqual(f.steps.map((s: any) => s.key), ['design', 'approval', 'build', 'review', 'merge']);
  const [{ id }] = await sql`insert into cb.tasks (project, title, stage) values ('fl', 'x', 'qa') returning id`;
  await assert.rejects(sql`update cb.tasks set project = 'other' where id = ${id}`, /stage qa is not a step of other's flow/);
  await sql`update cb.tasks set stage = 'build' where id = ${id}`;
  await sql`update cb.tasks set project = 'other' where id = ${id}`;
});

test('#6857 5a: a saved flow is a list of steps with unique keys of the six kinds', async () => {
  const sql = await setup();
  const bad = async (steps: unknown, why: RegExp) =>
    assert.rejects(sql`insert into cb.flows (project, version, steps, updated_by) values ('fl', 2, ${sql.json(steps as any)}, 'ahmed')`, why);
  await bad({}, /flow_steps/);
  await bad([], /flow_steps/);
  await bad([{ key: 'a', kind: 'page' }, { key: 'a', kind: 'change' }], /flow_steps/);
  await bad([{ key: 'a', kind: 'dance' }], /flow_steps/);
  await bad([{ key: '', kind: 'page' }], /flow_steps/);
  // R4: a key is a string; ->> would read [] or 5 as text, so flow_of and the stage trigger would disagree on its type
  for (const key of [[], {}, 5, true, null]) await bad([{ key, kind: 'page' }], /flow_steps/);
  await bad([{ key: 'a', kind: ['page'] }], /flow_steps/);
  const approval = { key: 'gate', kind: 'approve' };
  await bad([approval, { key: 'later', kind: 'page' }], /gate.*on_fail/);
  await bad([{ ...approval, on_fail: 'missing' }], /gate.*on_fail/);
  await bad([{ key: 'work', kind: 'change' }, approval], /gate.*on_fail/);
});
