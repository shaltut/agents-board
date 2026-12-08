// #7447 (#6857, first slice): cb next follows the project's flow. A card's step is looked up in its project's flow and claimed
// by that step's capability and its crew rule (not_by), under whatever key Ahmed gave it. Before, the claim matched six fixed
// stage names, so a renamed step could be passed but never claimed, and its card stalled. The default flow claims as before
// (the stage tests pin that); here, saved flows.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './cb-run.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));

const step = (key: string, kind: string, cap: string | null, o: { not_by?: string[]; on_fail?: string | null } = {}) =>
  ({ key, label: key, kind, cap, optional_for: [], not_by: o.not_by ?? [], on_fail: o.on_fail ?? null });
// every kind, none under its old stage name
const FLOW = [
  step('spec', 'page', 'design'),
  step('signoff', 'approve', null, { on_fail: 'spec' }),
  step('make', 'change', 'build'),
  step('check', 'verdict', 'review', { not_by: ['make', 'spec'], on_fail: 'make' }),
  step('ship', 'merge', 'merge'),
  step('verify', 'check', 'qa', { not_by: ['make'], on_fail: 'make' }),
];
async function setup() {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.project_pipeline('demo', true, 'ahmed')`;
  await sql`insert into cb.flows (project, version, steps, updated_by) values ('demo', 2, ${sql.json(FLOW as any)}, 'ahmed')`;
  await sql`insert into cb.roles (name, caps, scope, letter) values ('dual', '{build,review}', 'repo', 'D')`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values
    ('mac', 'p1', 'B1@mac', 'demo', 'builder'), ('mac', 'p2', 'R1@mac', 'demo', 'reviewer'), ('mac', 'p3', 'D1@mac', 'demo', 'dual'),
    ('mac', 'p4', 'Q1@mac', 'demo', 'qa'), ('mac', 'p5', 'A1@mac', 'demo', 'architect'), ('pc', 'p6', 'orch@pc', 'demo', null)`;
  return sql;
}
const card = async (sql: any, stage: string, crew: object = {}) => {
  const id = Number((await sql`select cb.task_add(project => 'demo', title => 'c', type => 'feature', status => 'next', actor => 'orch@pc') as id`)[0].id);
  await sql`select cb._stage_move(${id}, ${stage}, ${null}, 'x')`;
  await sql`update cb.tasks set crew = ${sql.json(crew as any)} where id = ${id}`;
  return id;
};
/** Who of the six seats may claim the card, by cb._claimable_role (what cb next, cb start and cb tick ask). */
const takers = async (sql: any, id: number) =>
  (await sql`select s.actor from cb.sessions s, cb.tasks t where t.id = ${id} and cb._claimable_role(t, s.actor) order by s.actor`)
    .map((r: any) => r.actor);
const claim = async (sql: any, actor: string) =>
  (await sql`select id from cb.task_claim('demo', ${actor})`).map((r: any) => Number(r.id));

test('#7447: a change step under its own key is claimed through cb next by a session with its capability', async () => {
  const sql = await setup();
  const id = await card(sql, 'make');
  assert.deepEqual(await takers(sql, id), ['B1@mac', 'D1@mac']);
  assert.deepEqual(await claim(sql, 'R1@mac'), [], 'no build capability: nothing to claim');
  assert.deepEqual(await claim(sql, 'B1@mac'), [id]);
  assert.equal((await sql`select assignee from cb.tasks where id = ${id}`)[0].assignee, 'B1@mac');
});

test('#7447: a verdict step is claimed by its capability, never by whoever did the steps its not_by names', async () => {
  const sql = await setup();
  const id = await card(sql, 'check', { make: 'D1@mac' });
  assert.deepEqual(await takers(sql, id), ['R1@mac'], 'D1 can review but did make');
  await sql`update cb.tasks set crew = ${sql.json({ spec: 'R1@mac' })} where id = ${id}`;
  assert.deepEqual(await takers(sql, id), ['D1@mac'], 'R1 did spec, the other step its not_by names');
  assert.deepEqual(await claim(sql, 'R1@mac'), []);
  assert.deepEqual(await claim(sql, 'D1@mac'), [id]);
});

test('#7447: a merge step goes to the merge capability, a check step to qa but not to whoever did make', async () => {
  const sql = await setup();
  const ship = await card(sql, 'ship');
  assert.deepEqual(await takers(sql, ship), ['orch@pc']);
  const verify = await card(sql, 'verify', { make: 'B1@mac' });
  assert.deepEqual(await takers(sql, verify), ['Q1@mac']);
  await sql`update cb.tasks set crew = ${sql.json({ make: 'Q1@mac' })} where id = ${verify}`;
  assert.deepEqual(await takers(sql, verify), [], 'Q1 did make');
});

test('#7447: a page step with the design capability goes to the architect; an approval step to no session', async () => {
  const sql = await setup();
  const spec = await card(sql, 'spec');
  assert.deepEqual(await takers(sql, spec), ['A1@mac'], 'no area owner on this project: the architect takes it');
  const signoff = await card(sql, 'signoff');
  assert.deepEqual(await takers(sql, signoff), [], 'only Ahmed answers an approval');
});

test('#7447: cb next tells the holder of a step under its own key how to finish it, by the step\'s kind', async () => {
  const sql = await setup();
  const finish = async (stage: string) => {
    const id = await card(sql, stage);
    return (await sql`select cb._finish_line(t, 'B1@mac') as f from cb.tasks t where t.id = ${id}`)[0].f;
  };
  assert.match(await finish('spec'), /cb page set \d+ -f page\.md, then cb pass \d+ "<summary>"/);
  assert.match(await finish('signoff'), /waiting for Ahmed \(Q\d+\)/);
  assert.match(await finish('make'), /cb pass \d+ "<summary>" --pr <url>/);
  assert.match(await finish('check'), /cb pass \d+ "<verdict>" or cb fail \d+ "<what is wrong>"/);
  assert.match(await finish('ship'), /merge it, then cb pass \d+ "<what merged>" --commit <sha>/);
  assert.match(await finish('verify'), /cb pass \d+ "<checked on dev>" or cb fail \d+ "<what fails>"/);
});

test('#7447: the default flow: review is never claimed by whoever designed or built the card', async () => {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.project_pipeline('demo', true, 'ahmed')`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values
    ('mac', 'p1', 'R1@mac', 'demo', 'reviewer'), ('mac', 'p2', 'R2@mac', 'demo', 'reviewer'), ('mac', 'p3', 'R3@mac', 'demo', 'reviewer')`;
  const id = await card(sql, 'review', { design: 'R1@mac', build: 'R2@mac' });
  assert.deepEqual(await takers(sql, id), ['R3@mac']);
});

// R3 #2044: cb.flows_before does not check not_by, so a saved step may hold JSON null, a string or an object there. Such a step
// is claimed by nobody, and every other card stays claimable: the claim never raises for the whole queue
test('#7447: a step whose not_by is not a list is claimed by nobody, and the valid card behind it is still handed out', async () => {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.project_pipeline('demo', true, 'ahmed')`;
  const absent: Record<string, unknown> = step('bare', 'change', 'build');
  delete absent.not_by;
  const odd = (key: string, not_by: unknown) => ({ ...step(key, 'change', 'build'), not_by });
  const steps = [odd('nul', null), odd('str', 'make'), odd('obj', { make: true }), absent, step('empty', 'change', 'build'),
    step('make', 'change', 'build'), step('check', 'verdict', 'review', { not_by: ['make'] })];
  await sql`insert into cb.flows (project, version, steps, updated_by) values ('demo', 2, ${sql.json(steps as any)}, 'ahmed')`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values
    ('mac', 'p1', 'B1@mac', 'demo', 'builder'), ('mac', 'p2', 'R1@mac', 'demo', 'reviewer'), ('pc', 'p3', 'orch@pc', 'demo', null)`;
  const bad = [];
  for (const k of ['nul', 'str', 'obj']) {
    const id = await card(sql, k);
    await sql`update cb.tasks set priority = 'P0' where id = ${id}`; // ahead of every other card in the queue
    assert.deepEqual(await takers(sql, id), [], `${k}: an unreadable crew rule keeps the card unclaimed`);
    bad.push(id);
  }
  assert.deepEqual(await takers(sql, await card(sql, 'bare')), ['B1@mac'], 'no not_by: no crew rule');
  assert.deepEqual(await takers(sql, await card(sql, 'empty')), ['B1@mac'], 'an empty list: no crew rule');
  const check = await card(sql, 'check', { make: 'R1@mac' });
  assert.deepEqual(await takers(sql, check), [], 'a list: R1 did make');
  const make = await card(sql, 'make');
  const got = await claim(sql, 'B1@mac');
  assert.equal(got.length, 1);
  assert.ok(!bad.includes(got[0]!), 'a valid card, not one of the unreadable ones');
  assert.ok(got[0]! <= make, 'claimed in queue order among the valid cards');
});
