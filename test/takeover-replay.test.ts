// #6744: after cb iam --takeover moved B3 to a new pane, its relay pushed the seat's whole day of messages again, old "go"
// lines included. The new pane's row was its relay's own (pane@machine), whose mark was set when that relay started and
// never moves (an unbound relay reads nothing, so it marks nothing); cb.iam kept that mark for the first bind there. A name
// that already has a row now brings its own delivered cursor: what reached it on its old pane is not pushed again, and what
// did not (sent after that cursor) still is. A name with no row anywhere keeps the relay's mark, so lines sent to a seat
// still starting up reach it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
const A = `wA:o${process.pid}`, B = `wB:n${process.pid}`;

async function setup() {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.iam('pc', 'wL:l1', 'lead@pc', 'demo', 'lead')`;
  const tell = (to: string, text: string) => sql`select cb.tell(${to}, ${text}, 'lead@pc') as id`.then((r: any) => Number(r[0].id));
  const pushed = (pane: string) => sql`select cb.inbox('pc', ${pane}, 0) as i`.then((r: any) => r[0].i.messages.map((m: any) => m.summary));
  return { sql, tell, pushed };
}

test('a takeover to a pane whose relay started earlier pushes only what the seat has not had: never its delivered history', async () => {
  const { sql, tell, pushed } = await setup();
  await sql`select cb.inbox('pc', ${B}, 0)`;  // the new pane's relay, up before the seat moves there (its own row)
  await sql`select cb.iam('pc', ${A}, 'B3@pc', 'demo', 'builder')`;
  const handled = await tell('B3@pc', 'go: push abc1234');
  assert.deepEqual(await pushed(A), ['go: push abc1234']);
  await sql`select cb.broadcast_seen('pc', ${A}, ${handled})`;  // the old pane's relay delivered it
  const missed = await tell('B3@pc', 'sent while it moved');  // after its cursor: not yet delivered
  await sql`select cb.iam('pc', ${B}, 'B3@pc', 'demo')`;  // cb iam --takeover in the new pane
  assert.deepEqual(await pushed(B), ['sent while it moved'], 'what reached it on its old pane is not pushed again');
  await sql`select cb.broadcast_seen('pc', ${B}, ${missed})`;
  await tell('B3@pc', 'after the move');
  assert.deepEqual(await pushed(B), ['after the move']);
});

test('a name with no row anywhere keeps the relay\'s mark: lines sent while it started up still reach it', async () => {
  const { sql, pushed } = await setup();
  await sql`select cb.inbox('pc', ${B}, 0)`;
  await sql`insert into cb.events (actor, kind, summary, data) values ('lead@pc', 'message', 'start on #12', '{"to": "W1@pc"}')`;
  await sql`select cb.iam('pc', ${B}, 'W1@pc', 'demo', 'builder')`;
  assert.deepEqual(await pushed(B), ['start on #12']);
});

test('a takeover of a pane another seat held brings the name\'s cursor too: nothing it had is pushed again, nothing it missed is lost', async () => {
  const { sql, tell, pushed } = await setup();
  await sql`select cb.iam('pc', ${B}, 'W2@pc', 'demo', 'builder')`;
  await sql`select cb.iam('pc', ${A}, 'B3@pc', 'demo', 'builder')`;
  const handled = await tell('B3@pc', 'go: push abc1234');
  await sql`select cb.broadcast_seen('pc', ${A}, ${handled})`;
  await tell('B3@pc', 'sent while it moved');
  await sql`select cb.iam('pc', ${B}, 'B3@pc', 'demo')`;
  assert.deepEqual(await pushed(B), ['sent while it moved']);
});