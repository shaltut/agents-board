import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, runCb } from './cb-run.ts';

const clients: Awaited<ReturnType<typeof freshDb>>[] = [];
after(() => Promise.all(clients.map(sql => sql.end())));

async function setup() {
  const sql = await freshDb();
  clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`insert into cb.roles (name) values ('watcher')`;
  await sql`select cb.iam('mac', 'w', 'W@mac', 'demo', 'watcher')`;
  await sql`select cb.iam('pc', 'lead', 'L@pc', 'demo', 'lead')`;
  return sql;
}

test('#6874: move is required at every card transition', async () => {
  const sql = await setup();
  const [{ id }] = await sql`select cb.task_add('demo', 'Watch me', actor => 'L@pc') as id`;
  for (const act of [
    () => sql`select cb.task_move(${String(id)}, 'next', actor => 'W@mac')`,
    () => sql`select cb.task_done(${String(id)}, 'done', actor => 'W@mac')`,
    () => sql`select cb.stage_set(${String(id)}, 'build', 'why', 'W@mac')`,
    () => sql`select cb.stage_pass(${String(id)}, 'pass', actor => 'W@mac')`,
    () => sql`select cb.stage_fail(${String(id)}, 'why', actor => 'W@mac')`,
  ]) await assert.rejects(act, /watcher lacks move.*project lead/i);
  await sql`select cb.log('demo', 'observed', ${String(id)}, actor => 'W@mac')`;
  await sql`select cb.task_move(${String(id)}, 'next', actor => 'L@pc')`;
});

test('#6874: a hand-started session with no role keeps move and ask', async () => {
  const sql = await setup();
  await sql`select cb.iam('pc', 'manual', 'manual@pc', 'demo')`;
  const [{ id }] = await sql`select cb.task_add('demo', 'A card', actor => 'manual@pc') as id`;
  await sql`select cb.task_move(${String(id)}, 'next', actor => 'manual@pc')`;
  const [{ receipt }] = await sql`select cb.ask_post('demo', 'Owner question?', actor => 'manual@pc') as receipt`;
  assert.ok(receipt.id);
  assert.equal((await sql`select asked_by from cb.questions where id = ${receipt.id}`)[0].asked_by, 'manual@pc');
  assert.equal((await sql`select count(*)::int as n from cb.events where kind = 'message'`)[0].n, 0);
});

test('#6874: an unregistered caller can move a card but cannot deliver a question', async () => {
  const sql = await setup();
  const [{ id }] = await sql`select cb.task_add('demo', 'A card', actor => 'L@pc') as id`;
  await sql`select cb.task_move(${String(id)}, 'next', actor => 'unregistered@pc')`;
  await assert.rejects(() => sql`select cb.ask_post('demo', 'Posted?', actor => 'unregistered@pc')`, /cb sessions/i);
  await assert.rejects(() => sql`select cb.ask('demo', 'Direct?', actor => 'unregistered@pc')`, /cb sessions/i);
  assert.equal((await sql`select count(*)::int as n from cb.questions`)[0].n, 0);
  assert.equal((await sql`select count(*)::int as n from cb.events where kind = 'message'`)[0].n, 0);
});

test('#6874: signed-in dashboard members retain writes', async () => {
  const sql = await setup();
  await sql`insert into cb.users(name, display) values ('member', 'Member')`;
  await sql`select cb.iam('pc', 'worker', 'member', 'demo', 'watcher')`;
  const [{ id }] = await sql`select cb.task_add('demo', 'A card', actor => 'member') as id`;
  await sql`select cb.task_move(${String(id)}, 'next', actor => 'member')`;
  await sql`select cb.ask_post('demo', 'Question?', actor => 'member')`;
  await assert.rejects(() => sql`select cb.task_move(${String(id)}, 'done', actor => 'board')`, /own name/);
});

test('#6874: a restricted ask delivers one lead message and no owner question', async () => {
  const sql = await setup();
  const [{ receipt }] = await sql`select cb.ask_post('demo', 'Which one?', '["first","second"]',
    context => 'Details', actor => 'W@mac', to_user => 'ahmed') as receipt`;
  assert.equal(receipt.to, 'L@pc');
  const [event] = await sql`select * from cb.events where id = ${receipt.message_id}`;
  assert.equal(event.data.to, 'L@pc');
  for (const word of ['Which one?', 'Details', 'first', 'second']) assert.ok(event.summary.includes(word));
  await assert.rejects(() => sql`select cb.ask('demo', 'Direct?', actor => 'W@mac')`, /lacks ask/i);
  await sql`select cb.iam('pc', 'unplaced', 'unplaced@pc', role => 'watcher')`;
  await assert.rejects(() => sql`select cb.ask_post('demo', 'Unplaced?', actor => 'unplaced@pc')`, /cb sessions/i);
  await sql`select cb.ensure_project('other')`;
  await assert.rejects(() => sql`select cb.ask_post('other', 'Cross-project?', actor => 'W@mac')`, /cb sessions/i);
  await assert.rejects(() => sql`select cb.ask_post('demo', 'Block?', blocking => true, actor => 'W@mac')`, /lead message/i);
  await sql`select cb.iam('mac', 'otherlead', 'L2@mac', 'demo', 'lead')`;
  await assert.rejects(() => sql`select cb.ask_post('demo', 'Ambiguous?', actor => 'W@mac')`, /cb sessions/i);
  assert.equal((await sql`select count(*)::int as n from cb.questions`)[0].n, 0);
  assert.equal((await sql`select count(*)::int as n from cb.events where kind = 'message'`)[0].n, 1);
});

test('#6874: cb ask shows a message receipt in text and JSON', async () => {
  await setup();
  const ask = (body: string, ...args: string[]) =>
    runCb(['ask', 'demo', body, '--free', '--as', 'W@mac', ...args]);
  const plain = ask('First question?');
  assert.equal(plain.code, 0, plain.err);
  assert.match(plain.out, /Question sent to L@pc\. Expect a reply via cb tell\./);
  const json = ask('Second question?', '--json');
  assert.equal(json.code, 0, json.err);
  const receipt = JSON.parse(json.out);
  assert.equal(receipt.to, 'L@pc');
  assert.ok(receipt.message_id);
  assert.equal(receipt.id, undefined);
});
