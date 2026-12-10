// #6687: a seat whose pushes kept failing (#6667, E2BIG) never moved its message cursor (sessions.broadcast_seen), so every
// read returned every line since the relay started: 513 at once on one Codex seat. A relay now reads at most max_lines of
// the lines that share that cursor (messages, broadcasts, huddle lines, bugs to triage), the oldest first, and the board
// says more: true when it left some for the next read. The cap is one id across the four lists, since they share one
// cursor: a later broadcast must never move the cursor past an earlier message left out. A full batch is never held.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './cb-run.ts';
import { INBOX_MAX_LINES, holdStep } from '../cli/notice-hold.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
async function db() {
  const s = await freshDb(); clients.push(s);
  await s`select cb.ensure_project('demo')`;
  await s`select cb.iam('pc', 'p1', 'B1@pc', 'demo')`;
  await s`select cb.iam('pc', 'p2', 'L1@pc', 'demo')`;
  await s`select cb.inbox('pc', 'p1', 0)`; // the row's cursor starts now
  return s;
}
const ids = (i: any) => [...i.messages, ...i.broadcasts, ...i.huddles].map((x: any) => Number(x.id)).sort((a, b) => a - b);

test('a bounded read returns the oldest max_lines lines across the lists that share the cursor, then the rest', async () => {
  const sql = await db();
  const sent: number[] = [];
  for (let k = 0; k < 5; k++) {
    sent.push(Number((await sql`select cb.tell('B1@pc', ${`line ${k}`}, 'L1@pc') as id`)[0].id));
    if (k === 1) sent.push(Number((await sql`select cb.broadcast('all hands', 'demo', 'L1@pc') as id`)[0].id));
  }
  const [{ i: first }] = await sql`select cb.inbox_ping('pc', 'p1', 0, null, 1, max_lines => 3) as i`;
  assert.deepEqual(ids(first), sent.slice(0, 3), 'the three oldest, the broadcast among them');
  assert.equal(first.more, true);
  await sql`select cb.broadcast_seen('pc', 'p1', ${Math.max(...ids(first))})`;
  const [{ i: second }] = await sql`select cb.inbox_ping('pc', 'p1', 0, null, 2, max_lines => 3) as i`;
  assert.deepEqual(ids(second), sent.slice(3));
  assert.equal(second.more, false);
  // an old relay (no max_lines) reads everything, as before
  const [{ i: all }] = await sql`select cb.inbox('pc', 'p1', 0) as i`;
  assert.deepEqual(ids(all), sent.slice(3));
  assert.equal(all.more, false);
});

test('a full batch is delivered at once, never held; the relay reads a bounded batch', () => {
  const routine = (id: number) => ({ id, actor: 'runner', summary: `job #${id}: passed`, raw: false, notice: null, urgent: false });
  const box = { hold: null, messages: [routine(1), routine(2)], events: [], broadcasts: [], memory: [], answers: [], asks: [],
    sent_back: [], bugs: [], huddles: [], next_work: [] };
  assert.equal(holdStep(box, []).action, 'hold');
  assert.equal(holdStep({ ...box, more: true }, []).action, 'deliver');
  assert.ok(INBOX_MAX_LINES >= 20 && INBOX_MAX_LINES <= 100, String(INBOX_MAX_LINES));
});

test('a read reads after the lines the relay pasted whose cursor mark is pending, for the same binding only', async () => {
  const sql = await db();
  const sent: number[] = [];
  for (let k = 0; k < 5; k++) sent.push(Number((await sql`select cb.tell('B1@pc', ${`line ${k}`}, 'L1@pc') as id`)[0].id));
  const read = async (pasted: any) => ids((await sql`select cb.inbox_ping('pc', 'p1', 0, null, 1, max_lines => 2, pasted => ${pasted === null ? null : sql.json(pasted)}) as i`)[0].i);
  assert.deepEqual(await read({ upto: sent[1], actor: 'B1@pc', project: 'demo' }), sent.slice(2, 4));
  assert.deepEqual(await read({ upto: sent[1], actor: 'L1@pc', project: 'demo' }), sent.slice(0, 2), 'another name: the row cursor');
  assert.deepEqual(await read({ upto: sent[1], actor: 'B1@pc', project: 'other' }), sent.slice(0, 2), 'another project: the row cursor');
  assert.deepEqual(await read(null), sent.slice(0, 2));
  const [{ seen }] = await sql`select broadcast_seen as seen from cb.sessions where pane = 'p1'`;
  assert.ok(Number(seen) < sent[0]!, 'a read moves no cursor');
});
