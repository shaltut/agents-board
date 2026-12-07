// #5612: a seat whose herdr pane moved keeps its row: cb.seat_move puts the row on the new pane id, with everything the
// seat said and read (actor, project, role, broadcast mark, folder), so its relay can follow it without a fresh cb iam.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers.ts';

let sql: Awaited<ReturnType<typeof freshDb>>;
after(async () => { await sql?.end(); });
const row = async (pane: string) => (await sql`select actor, project, role, agent, broadcast_seen, cwd from cb.sessions where machine = 'testbox' and pane = ${pane}`)[0];

test('seat_move: the row goes to the new pane with what it held; the old pane has no row', async () => {
  sql = await freshDb();
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.iam('testbox', 'wM:p5', 'W1@testbox', 'demo', 'builder', null, null, null, 'codex')`;
  await sql`select cb.seat_cwd('testbox', 'wM:p5', 'E:/w/pc1', 'W1@testbox')`;
  await sql`update cb.sessions set broadcast_seen = 42 where pane = 'wM:p5'`;
  const [{ moved }] = await sql`select cb.seat_move('testbox', 'wM:p5', 'wT:p3', 'W1@testbox') as moved`;
  assert.equal(moved, true);
  assert.equal(await row('wM:p5'), undefined);
  assert.deepEqual({ ...(await row('wT:p3')) }, { actor: 'W1@testbox', project: 'demo', role: 'builder', agent: 'codex', broadcast_seen: '42', cwd: 'E:/w/pc1' });
});

test('seat_move: a question asked before the move is answered at the new pane (review of PR 398, blocker 3)', async () => {
  await sql`select cb.iam('testbox', 'wM:q1', 'W9@testbox', 'demo', 'builder', null, null, null, 'codex')`;
  const reply = { machine: 'testbox', pane: 'wM:q1' };
  const [{ id: open }] = await sql`select cb.ask(project => 'demo', body => 'Synthetic: which?', reply_to => ${sql.json(reply)}, actor => 'W9@testbox') as id`;
  const [{ id: early }] = await sql`select cb.ask(project => 'demo', body => 'Synthetic: answered before?', reply_to => ${sql.json(reply)}, actor => 'W9@testbox') as id`;
  await sql`select cb.answer(${String(early)}, 'Yes')`;
  // another seat's question on another pane stays where it is
  await sql`select cb.iam('testbox', 'wM:q2', 'W8@testbox', 'demo', 'builder', null, null, null, 'codex')`;
  const [{ id: other }] = await sql`select cb.ask(project => 'demo', body => 'Synthetic: other?', reply_to => ${sql.json({ machine: 'testbox', pane: 'wM:q2' })}, actor => 'W8@testbox') as id`;
  await sql`select cb.seat_move('testbox', 'wM:q1', 'wT:q1', 'W9@testbox')`;
  await sql`select cb.answer(${String(open)}, 'Synthetic answer')`;
  const [{ i }] = await sql`select cb.inbox('testbox', 'wT:q1', 0) as i`;
  assert.deepEqual(i.answers.map((a: any) => Number(a.id)).sort(), [Number(open), Number(early)].sort(), 'both answers reach the moved seat');
  const panes = await sql`select id, reply_to ->> 'pane' as pane from cb.questions order by id`;
  assert.deepEqual(panes.map((p: any) => [Number(p.id), p.pane]), [[Number(open), 'wT:q1'], [Number(early), 'wT:q1'], [Number(other), 'wM:q2']]);
});

test('seat_move: only the seat itself moves its row; no row is false', async () => {
  await sql`select cb.iam('testbox', 'wM:p6', 'W2@testbox', 'demo', 'builder', null, null, null, 'agy')`;
  await assert.rejects(sql`select cb.seat_move('testbox', 'wM:p6', 'wT:p4', 'W3@testbox')`, /belongs to W2@testbox/);
  const [{ moved }] = await sql`select cb.seat_move('testbox', 'wM:nope', 'wT:p9', 'W2@testbox') as moved`;
  assert.equal(moved, false);
  await assert.rejects(sql`select cb.seat_move('testbox', 'wM:p6', 'wM:p6', 'W2@testbox')`, /another pane/);
});

test('seat_move: a row the relay made at the new pane (its own pane@machine name) or the same seat\'s is replaced; another seat\'s refuses', async () => {
  await sql`insert into cb.sessions (machine, pane, actor) values ('testbox', 'wT:p4', cb._seat_name('testbox', 'wT:p4'))`;
  await sql`select cb.seat_move('testbox', 'wM:p6', 'wT:p4', 'W2@testbox')`;
  assert.equal((await row('wT:p4')).actor, 'W2@testbox');
  // the seat already ran cb iam at its new pane (the old workaround): the old row goes
  await sql`select cb.iam('testbox', 'wM:p7', 'W4@testbox', 'demo', 'builder', null, null, null, 'codex')`;
  await sql`select cb.iam('testbox', 'wT:p5', 'W4@testbox', 'demo', 'builder', null, null, null, 'codex')`;
  await sql`select cb.seat_move('testbox', 'wM:p7', 'wT:p5', 'W4@testbox')`;
  assert.equal(await row('wM:p7'), undefined);
  assert.equal((await row('wT:p5')).actor, 'W4@testbox');
  // another seat's pane is never taken
  await sql`select cb.iam('testbox', 'wM:p8', 'W5@testbox', 'demo', 'builder', null, null, null, 'codex')`;
  await assert.rejects(sql`select cb.seat_move('testbox', 'wM:p8', 'wT:p5', 'W5@testbox')`, /wT:p5.*W4@testbox/);
  assert.equal((await row('wM:p8')).actor, 'W5@testbox');
});
