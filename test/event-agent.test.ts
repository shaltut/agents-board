// #4962: a card event keeps which agent and model wrote it. A session row only says what its pane runs now, so without
// this nothing can later compare results, time or cost by agent
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));

const PR = { pr: 'https://github.com/acme/demo/pull/1' };
const ran = (e: any) => [e.actor, e.agent, e.model, e.running_model];

async function board() {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.project_pipeline('demo', true, 'ahmed')`;
  await sql`select cb.iam('mac', 'p1', 'B1@mac', 'demo', 'builder', null, 'gpt-6', null, 'codex')`;
  await sql`select cb.iam('mac', 'p2', 'R1@mac', 'demo', 'reviewer', null, 'opus')`;
  await sql`select cb.iam('pc', 'p3', 'orch@pc', 'demo', 'lead', null, 'fable')`;
  const card = async (title: string, stage: string | null) =>
    Number((await sql`select cb.task_add('demo', ${title}, 'b', 'next', actor => 'orch@pc', type => 'bug', stage => ${stage}, why => ${stage && 'small'}) as id`)[0].id);
  const last = async (id: number) => (await sql`select * from cb.events where task_id = ${id} order by id desc limit 1`)[0];
  return { sql, card, last };
}

test('claim, pass, review and done events keep the agent and model of the seat that wrote them', async () => {
  const { sql, card, last } = await board();
  const id = await card('staged', 'build');
  assert.deepEqual(ran(await last(id)), ['orch@pc', 'claude', 'fable', null], 'added');

  await sql`select * from cb.task_claim('demo', 'B1@mac')`;
  assert.deepEqual(ran(await last(id)), ['B1@mac', 'codex', 'gpt-6', null], 'claimed');

  // the model the relay read off the screen is kept beside the one the seat was bound with
  await sql`select cb.seat_model('mac', 'p1', 'gpt-6-sol')`;
  await sql`select cb.stage_pass(${String(id)}, 'built', ${sql.json(PR)}, 'B1@mac')`;
  assert.deepEqual(ran(await last(id)), ['B1@mac', 'codex', 'gpt-6', 'gpt-6-sol'], 'passed');

  await sql`select * from cb.task_claim('demo', 'R1@mac')`;
  assert.deepEqual(ran(await last(id)), ['R1@mac', 'claude', 'opus', null], 'claimed for review');
  await sql`select cb.stage_fail(${String(id)}, 'no test', null, 'R1@mac')`;
  assert.deepEqual(ran(await last(id)), ['R1@mac', 'claude', 'opus', null], 'sent back');

  // what the seat runs later changes nothing already written
  await sql`select cb.iam('mac', 'p1', 'B1@mac', 'demo', 'builder', null, 'haiku', null, 'claude')`;
  const first = (await sql`select * from cb.events where task_id = ${id} and actor = 'B1@mac' order by id limit 1`)[0];
  assert.deepEqual(ran(first), ['B1@mac', 'codex', 'gpt-6', null], 'the old claim');

  const small = await card('unstaged', null);
  await sql`select * from cb.task_claim('demo', 'orch@pc')`;
  await sql`select cb.task_done(${String(small)}, 'fixed', '{}', 'orch@pc')`;
  const done = await last(small);
  assert.equal(done.kind, 'done');
  assert.deepEqual(ran(done), ['orch@pc', 'claude', 'fable', null], 'done');
});

test('no seat, no agent: the owner, the board, an unbound name and an event with no card; a name on two panes reads its latest', async () => {
  const { sql, card, last } = await board();
  const id = await card('x', null);
  await sql`select cb.task_move(${String(id)}, 'backlog', 'later', 'ahmed')`;
  assert.deepEqual(ran(await last(id)), ['ahmed', null, null, null]);
  await sql`select cb.log('demo', 'seen', ${String(id)}, '{}', 'nobody@mac')`;
  assert.deepEqual(ran(await last(id)), ['nobody@mac', null, null, null]);
  // a writer cannot name its own: the board reads the seat's
  await sql`insert into cb.events (actor, project, task_id, kind, summary, agent, model) values ('nobody@mac', 'demo', ${id}, 'note', 'forged', 'codex', 'x')`;
  assert.deepEqual(ran(await last(id)), ['nobody@mac', null, null, null]);

  await sql`select cb.log('demo', 'a project note', null, '{}', 'B1@mac')`;
  assert.deepEqual(ran((await sql`select * from cb.events where summary = 'a project note'`)[0]), ['B1@mac', null, null, null]);

  // as cb._role does: the pane seen last
  await sql`insert into cb.sessions (machine, pane, actor, project, agent, model, last_seen) values
    ('pc', 'old', 'W@pc', 'demo', 'codex', 'old-model', now() - interval '1 hour'), ('pc', 'new', 'W@pc', 'demo', 'agy', 'new-model', now())`;
  await sql`select cb.log('demo', 'two panes', ${String(id)}, '{}', 'W@pc')`;
  assert.deepEqual(ran(await last(id)), ['W@pc', 'agy', 'new-model', null]);
});
