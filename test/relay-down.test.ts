// #6798: a relay that is refused at start, or leaves, stops reading as live at once (cb.relay_exit), and a cb iam after that
// does not make it live again: only a relay checking in (cb.inbox) does. The refusal reads as "relay refused: <why>" in
// cb sessions and on the web.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers.ts';
import { runCb } from './cb-run.ts';
import { relayWords, waitingMessages, quietSession } from '../web/src/lib/relay.ts';
import { relayHead } from '../cli/tick.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
async function db() {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  return sql;
}
const M = 'testbox';
const paneOf = (n: string) => `p-down-${n}-${process.pid}`;
const row = async (sql: any, who: string) => (await sql`select cb.sessions_overview('demo') as o`)[0].o.find((r: any) => r.actor === who);
const told = async (sql: any, who: string) => (await sql`select live from cb.tell_delivery(${who})`)[0].live;
const REFUSED = "refused: CB_AGENT holds a seat name (it has an @), not an agent kind (claude, codex, opencode, opencode2, agy, pi); unset CB_AGENT in that seat's shell, or run cb relay --agent <kind>";

test('a live seat whose relay leaves is not live at once, everywhere; its words are kept', async () => {
  const sql = await db();
  const pane = paneOf('live');
  await sql`select cb.iam(${M}, ${pane}, 'W1@testbox', 'demo')`;
  await sql`select cb.inbox(${M}, ${pane})`;
  assert.equal((await row(sql, 'W1@testbox')).live, true);
  assert.equal(await told(sql, 'W1@testbox'), true);
  await sql`select cb.relay_exit(${M}, ${pane}, ${REFUSED})`;
  const r = await row(sql, 'W1@testbox');
  assert.equal(r.live, false);
  assert.equal(r.relay_down, REFUSED, 'the refusal is kept whole (over 120 characters)');
  assert.equal(await told(sql, 'W1@testbox'), false, 'cb tell says the relay is down too');
});

test('cb iam after the relay left does not make the seat live; a relay checking in does, and clears the words', async () => {
  const sql = await db();
  const pane = paneOf('iam');
  await sql`select cb.iam(${M}, ${pane}, 'W2@testbox', 'demo')`;
  await sql`select cb.inbox(${M}, ${pane})`;
  await sql`select cb.relay_exit(${M}, ${pane}, ${REFUSED})`;
  await sql`select cb.iam(${M}, ${pane}, 'W2@testbox', 'demo')`;
  const r = await row(sql, 'W2@testbox');
  assert.equal(r.live, false, 'a bind is no relay');
  assert.equal(r.relay_down, REFUSED);
  await sql`select cb.inbox(${M}, ${pane})`;
  const back = await row(sql, 'W2@testbox');
  assert.equal(back.live, true);
  assert.equal(back.relay_down, null);
});

test('a refusal in a pane with no row yet is kept: the bind that follows is not live and shows it', async () => {
  const sql = await db();
  const pane = paneOf('fresh');
  await sql`select cb.relay_exit(${M}, ${pane}, ${REFUSED})`;
  await sql`select cb.iam(${M}, ${pane}, 'W3@testbox', 'demo')`;
  const r = await row(sql, 'W3@testbox');
  assert.equal(r.live, false);
  assert.equal(r.relay_down, REFUSED);
});

test('a relay that left with no words is not live and shows no words', async () => {
  const sql = await db();
  const pane = paneOf('quiet');
  await sql`select cb.iam(${M}, ${pane}, 'W4@testbox', 'demo')`;
  await sql`select cb.inbox(${M}, ${pane})`;
  await sql`select cb.relay_exit(${M}, ${pane}, '')`;
  const r = await row(sql, 'W4@testbox');
  assert.equal(r.live, false);
  assert.equal(r.relay_down, null);
});

test('the words: relay refused: <why> for a refusal, relay down: <why> for any other exit, else as before', () => {
  for (const f of [relayWords, relayHead]) {
    assert.equal(f({ live: true, relay_down: REFUSED }), 'relay live');
    assert.equal(f({ live: false, relay_down: REFUSED }), `relay ${REFUSED}`);
    assert.equal(f({ live: false, relay_down: 'crashed (TypeError)' }), 'relay down: crashed (TypeError)');
    assert.equal(f({ live: false, relay_down: null }), 'no relay');
  }
});

test('cb sessions says relay refused and why', async () => {
  const sql = await db();
  const pane = paneOf('cli');
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values ('mac', 'p-cli-lead', 'L1@mac', 'demo', 'lead')`;
  await sql`select cb.iam(${M}, ${pane}, 'W5@testbox', 'demo')`;
  await sql`select cb.inbox(${M}, ${pane})`;
  await sql`select cb.task_add(project => 'demo', title => 'held', assignee => 'W5@testbox', status => 'in_progress')`;
  await sql`select cb.relay_exit(${M}, ${pane}, ${REFUSED})`;
  const r = runCb(['sessions', 'demo'], { CB_ACTOR: 'L1@mac', HERDR_PANE_ID: 'p-cli-lead', CB_MACHINE: 'mac' });
  assert.equal(r.code, 0, r.err);
  assert.ok(r.out.includes(`W5@testbox relay ${REFUSED}`), r.out);
});

test('cb iam with CB_AGENT holding no agent kind binds, and warns that the relay will not start, with the fix and never the name', async () => {
  const sql = await db();
  const pane = paneOf('iam-env');
  const r = runCb(['iam', 'W6@testbox', 'demo'], { HERDR_PANE_ID: pane, CB_MACHINE: M, CB_AGENT: 'BLEAD@dev-vps' });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^warning: CB_AGENT holds a seat name \(it has an @\), not an agent kind \(claude, codex/);
  assert.match(r.out, /unset CB_AGENT in that seat's shell, or run cb relay --agent <kind>; until then this seat's relay does not start/);
  assert.doesNotMatch(r.out, /BLEAD/);
  const [s] = await sql`select actor, agent from cb.sessions where pane = ${pane}`;
  assert.equal(s.actor, 'W6@testbox');
  // an explicit --agent that names no kind is still refused by the board
  const bad = runCb(['iam', 'W6@testbox', 'demo', '--agent', 'nope'], { HERDR_PANE_ID: pane, CB_MACHINE: M });
  assert.notEqual(bad.code, 0);
});
// #6798 review: 28 readers take a name's row by its latest last_seen. A bind in a pane whose relay exit stands must still be
// the name's newest row: not live and down, but newer than any row that is not live
test('a bind in a pane a relay was refused in long ago is the name\'s newest row: its project, tells across it work, still down', async () => {
  const sql = await db();
  await sql`select cb.ensure_project('demo2')`;
  const [pA1, pA2] = [paneOf('a1'), paneOf('a2')];
  await sql`insert into cb.sessions (machine, pane, actor, project, role, last_seen) values
    (${M}, ${pA1}, 'W3@testbox', 'demo', 'builder', now() - interval '5 minutes'),
    ('mac', 'p-lead2', 'L2@mac', 'demo2', 'lead', now())`;
  await sql`select cb.relay_exit(${M}, ${pA2}, ${REFUSED})`;
  await sql`update cb.sessions set relay_exit_at = relay_exit_at - interval '1 hour', last_seen = last_seen - interval '1 hour' where pane = ${pA2}`;
  await sql`select cb.iam(${M}, ${pA2}, 'W3@testbox', 'demo2', 'reviewer')`;
  const o = (await sql`select cb.sessions_overview('demo2') as o`)[0].o.find((r: any) => r.actor === 'W3@testbox');
  assert.deepEqual([o?.pane, o?.project, o?.live, o?.relay_down], [pA2, 'demo2', false, REFUSED]);
  await sql`select cb.tell('W3@testbox', 'from the lead', 'L2@mac')`;
  await sql`select cb.tell('L2@mac', 'from the reviewer', 'W3@testbox')`;
  const sent = await sql`select actor, data ->> 'to' as to from cb.events where kind = 'message' order by id`;
  assert.deepEqual(sent.map((m: any) => [m.actor, m.to]), [['L2@mac', 'W3@testbox'], ['W3@testbox', 'L2@mac']]);
});
test('#6742: messages waiting for a seat are their own count on the web, and keep an offline seat in view', () => {
  const idle = { live: false, doing: [], queued: 0, open_questions: 0 };
  assert.equal(quietSession(idle), true, 'no relay, nothing open: quiet');
  const waiting = { ...idle, unreachable: { waiting: 2 } };
  assert.equal(waitingMessages(waiting), 2, '0 in next, 2 messages waiting');
  assert.equal(quietSession(waiting), false, 'a seat with messages waiting is not hidden');
  for (const u of [null, undefined, {}, { waiting: null }, { waiting: 0 }]) assert.equal(waitingMessages({ unreachable: u as any }), 0);
  assert.equal(quietSession({ ...idle, queued: 1 }), false);
  assert.equal(quietSession({ ...idle, live: true }), false);
});
