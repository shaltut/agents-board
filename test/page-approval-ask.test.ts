// #6997 (Ahmed, Q4294: option A, buttons only): cb page ask <card> [--version N] opens a question the BOARD words, about one stored
// version of the card's page; Ahmed's picked "Approve" (dashboard or Telegram: both are cb-web as ahmed) stamps exactly that version
// through the code the Pages button uses (cb._page_stamp). A seat can never reach the stamp: not by answering, not by --as ahmed, not by
// changing a delivered question. A typed answer stamps nothing.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { freshDb, postgres, TEST_URL } from './helpers.ts';
import { help } from '../cli/help.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
const seatConn = () => { const c = postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: 'claude-session' } }); clients.push(c); return c; };

/** demo (no pipeline) with builder B1 and reviewer R1, card #1 with a page at v2 (v1 is the older text), card #2 of project other. */
async function seed() {
  const sql = await freshDb(); clients.push(sql); // cb-web: the dashboard
  await sql`select cb.ensure_project('demo'), cb.ensure_project('other')`;
  await sql`select cb.iam('m', 'b1', 'B1@m', 'demo', role => 'builder')`;
  await sql`select cb.iam('m', 'r1', 'R1@m', 'demo', role => 'reviewer')`;
  await sql`select cb.iam('m', 'o1', 'O1@m', 'other', role => 'builder')`;
  await sql`insert into cb.tasks (project, title) values ('demo', 'first card'), ('other', 'their card')`;
  await sql`select cb.page_set('the first text', task => '1', actor => 'B1@m')`;
  await sql`select cb.page_set('the second text', task => '1', actor => 'B1@m')`;
  return { sql, seat: seatConn() };
}
const ask = (c: any, task: string | number, version: number | null = null, actor = 'B1@m') =>
  c`select cb.page_ask_approval(task => ${String(task)}, version => ${version}, actor => ${actor}) as q`.then((r: any) => Number(r[0].q));
const q = async (sql: any, id: number) => (await sql`select * from cb.questions where id = ${id}`)[0];
const answer = (c: any, id: number, text: string, actor = 'ahmed') => c`select cb.answer(${String(id)}, ${text}, ${actor})`;
/** an option button: what the dashboard and Telegram send for it; `answer` is typed text, the same words without the flag */
const press = (c: any, id: number, text: string, actor = 'ahmed') => c`select cb.answer(${String(id)}, ${text}, ${actor}, null, true)`;
const get = async (sql: any) => (await sql`select cb.page_get(task => '1') as g`)[0].g;

test('#6997: the board words the question and fixes the version, the options and the card; the seat chooses neither', async () => {
  const { sql, seat } = await seed();
  const id = await ask(seat, 1, 1);
  const row = await q(sql, id);
  assert.equal(row.asked_by, 'board');
  assert.equal(Number(row.approval_for), 1);
  assert.equal(row.page_version, 1);
  assert.equal(row.page_ask, true);
  assert.equal(row.body, 'Approve the design of #1 "first card", v1?');
  assert.deepEqual(row.options.map((o: any) => o.label), ['Approve', 'Changes needed']);
  assert.match(row.context, /the first text/, 'the body of the version asked, from the stored versions');
  assert.doesNotMatch(row.context, /the second text/);
  assert.match(row.context, /asked by B1@m/);
  // no version: the page's current one
  const cur = await ask(seat, 1);
  assert.equal((await q(sql, cur)).page_version, 2);
  assert.equal((await q(sql, id)).status, 'withdrawn', 'a newer ask replaces the open one of another version');
});

test('#6997: the same ask twice is the same question; refused: no card, no page, no such version, another project, an approved version', async () => {
  const { sql, seat } = await seed();
  const id = await ask(seat, 1, 2);
  assert.equal(await ask(seat, 1, 2), id, 'a retry opens nothing new');
  assert.equal((await sql`select count(*)::int as n from cb.questions where approval_for = 1`)[0].n, 1);
  await assert.rejects(ask(seat, 99), /no card #99/);
  await assert.rejects(ask(seat, 2, null, 'O1@m'), /has no page: write it first: cb page set 2 -f <file>/);
  await assert.rejects(ask(seat, 1, 7), /the page has no v7: it is at v2/);
  await assert.rejects(ask(seat, 1, 2, 'O1@m'), /a seat of demo asks for approval of its card's page \(O1@m is a seat of other\)/);
  await sql`select cb.page_approve(task => '1', version => 2, actor => 'ahmed')`;
  await assert.rejects(ask(seat, 1, 2), /v2 of #1 is already approved/);
});

test('#6997: a card at a pipeline approval step has the board\'s own question: the ask names it', async () => {
  const { sql, seat } = await seed();
  await sql`update cb.projects set pipeline = true where slug = 'demo'`;
  await sql`update cb.tasks set stage = 'approval', status = 'review' where id = 1`;
  await assert.rejects(ask(seat, 1), /waits for your approval/);
});

test('#6997: a seat can never answer it: not as itself, not as ahmed, not from another connection', async () => {
  const { sql, seat } = await seed();
  const id = await ask(seat, 1);
  await assert.rejects(answer(seat, id, 'Approve', 'B1@m'), /only Ahmed approves designs, from the board/);
  await assert.rejects(answer(seat, id, 'Approve', 'R1@m'), /only Ahmed approves designs, from the board/);
  await assert.rejects(answer(seat, id, 'Approve', 'ahmed'), /ahmed|dashboard/i);
  await assert.rejects(answer(sql, id, 'Approve', 'B1@m'), /only Ahmed approves designs, from the board/, 'the dashboard connection with a seat name');
  assert.equal((await q(sql, id)).status, 'open');
  assert.equal((await get(sql)).approved_version, null);
});

test('#6997: Ahmed\'s picked Approve stamps exactly the version asked, as the Pages button does; the page keeps showing changed after a newer save', async () => {
  const { sql, seat } = await seed();
  const id = await ask(seat, 1, 1);
  await sql`select cb.page_set('a third text', task => '1', actor => 'B1@m')`; // v3 saved after the ask
  await press(sql, id, 'Approve');
  const g = await get(sql);
  assert.equal(g.approved_version, 1, 'the version he saw, not the newest');
  assert.equal(g.approval.by, 'ahmed'); assert.equal(Number(g.approval.q), id); assert.ok(g.approval.at);
  assert.equal(g.version, 3);
  assert.equal((await sql`select approved_version from cb.tasks where id = 1`)[0].approved_version, 1);
  assert.equal((await sql`select count(*)::int as n from cb.events where task_id = 1 and summary like 'page v1 approved (Q%'`)[0].n, 1);
  assert.equal((await q(sql, id)).status, 'delivered');
});

test('#6997: a typed answer, the other button and a typed Approve v2 stamp nothing; a delivered question cannot be changed by a seat', async () => {
  const { sql, seat } = await seed();
  const a = await ask(seat, 1);
  await answer(sql, a, 'Approve v2');
  assert.equal((await get(sql)).approved_version, null, 'typed: nothing');
  assert.equal((await q(sql, a)).status, 'delivered');
  await assert.rejects(answer(seat, a, 'Approve', 'B1@m'), /already delivered|only Ahmed approves designs/);
  await assert.rejects(answer(seat, a, 'Approve', 'ahmed'), /ahmed|dashboard|already delivered/i);
  assert.equal((await get(sql)).approved_version, null);
  assert.equal((await q(sql, a)).answer, 'Approve v2');
  const b = await ask(seat, 1);
  assert.notEqual(b, a, 'a delivered question is history: a new ask opens a new one');
  assert.equal((await q(sql, b)).status, 'open');
});

test('#6997: Changes needed notes the card and approves nothing; Ahmed changing his answer approves, or takes his own approval back', async () => {
  const { sql, seat } = await seed();
  const id = await ask(seat, 1, 2);
  await press(sql, id, 'Changes needed — shorten it');
  assert.equal((await get(sql)).approved_version, null);
  assert.equal((await sql`select count(*)::int as n from cb.events where task_id = 1 and summary like 'v2 of the page is not approved%'`)[0].n, 1);
  await press(sql, id, 'Approve');
  assert.equal((await get(sql)).approved_version, 2);
  await press(sql, id, 'Changes needed');
  const g = await get(sql);
  assert.equal(g.approved_version, null, 'his own approval, taken back');
  assert.equal((await sql`select approved_version from cb.tasks where id = 1`)[0].approved_version, null);
  // a version approved some other way (the Pages button) is not touched by a Changes needed answer on a question that never approved it
  const other = await ask(seat, 1, 1);
  await sql`select cb.page_approve(task => '1', version => 2, actor => 'ahmed')`;
  await press(sql, other, 'Changes needed');
  assert.equal((await get(sql)).approved_version, 2);
});

test('#6997: the stamp is reached through no seat or web call; page_approve keeps its words; help says it', () => {
  const web = readFileSync(new URL('../server/rpc.ts', import.meta.url), 'utf8'), ops = readFileSync(new URL('../server/ops.ts', import.meta.url), 'utf8'); // URLs, not .pathname: on Windows that is /C:/...
  for (const f of [web, ops]) assert.ok(!f.includes('_page_stamp'));
  assert.ok(!web.includes('page_ask_approval'), 'not a web call');
  assert.match(ops, /\bpage_ask_approval\b/);
  assert.match(JSON.stringify(help('page')), /cb page ask <task> \[--version <N>\]/);
});

test('#6997: a card that later reaches a pipeline approval step has the board\'s own question there: an open page question is withdrawn, not answered by mistake', async () => {
  const { sql, seat } = await seed();
  const id = await ask(seat, 1);
  await sql`update cb.projects set pipeline = true where slug = 'demo'`;
  await sql`update cb.tasks set stage = 'approval', status = 'review' where id = 1`;
  assert.equal((await q(sql, id)).status, 'withdrawn');
  const [own] = await sql`select id, page_ask from cb.questions where approval_for = 1 and status = 'open'`;
  assert.ok(own && own.page_ask === false, 'the pipeline question is the open one');
  await assert.rejects(answer(sql, id, 'Approve'), /withdrawn/);
});

// R4's NO-GO at 5967542d: the board cannot tell Ahmed typing the word Approve from his pressing the button when only the text arrives. Q4294: buttons
// only. The dashboard and Telegram send picked = true for an option button; typed text is picked = false, whatever it says
test('#6997: typing exactly Approve stamps nothing; pressing the button stamps; a typed change takes a pressed approval back', async () => {
  const { sql, seat } = await seed();
  const id = await ask(seat, 1, 2);
  await answer(sql, id, 'Approve'); // typed: the same word, no button
  assert.equal((await get(sql)).approved_version, null);
  assert.equal((await q(sql, id)).answer_picked, false);
  assert.equal((await sql`select count(*)::int as n from cb.events where task_id = 1 and summary like 'v2 of the page is not approved: the answer was "Approve" (only the Approve button approves)'`)[0].n, 1);
  await press(sql, id, 'Approve');
  assert.equal((await get(sql)).approved_version, 2);
  assert.equal((await q(sql, id)).answer_picked, true);
  await answer(sql, id, 'Approve — looks fine'); // typed again: not a button
  assert.equal((await get(sql)).approved_version, null, 'his own approval taken back: the typed answer is not a button press');
  await press(sql, id, 'Approve — with a note');
  assert.equal((await get(sql)).approved_version, 2, 'the button with a note is still the button');
});

test('#6997: the flag is the dashboard\'s alone: a seat that sends picked is refused as for any answer, and it is read only on cb-web', async () => {
  const { sql, seat } = await seed();
  const id = await ask(seat, 1);
  await assert.rejects(press(seat, id, 'Approve', 'B1@m'), /only Ahmed approves designs, from the board/);
  await assert.rejects(press(seat, id, 'Approve', 'ahmed'), /ahmed|dashboard/i);
  assert.equal((await get(sql)).approved_version, null);
  // an ordinary question answered with the flag from a seat's connection records no press
  const [{ n }] = await sql`select cb.ask('demo', 'which colour?', '["red","blue"]'::jsonb, actor => 'B1@m') as n`;
  await seat`select cb.answer(${String(n)}, 'red', 'B1@m', null, true)`.catch(() => null);
  assert.notEqual((await q(sql, Number(n))).answer_picked, true);
});

// R2's note on PR 759: reask and question_image_add check only the asker's name, and 'board' is not reserved: a seat acting as board could change what
// Ahmed reads before his Approve stamps the version
test('#6997: a seat cannot rewrite the board\'s page question or add a picture to it, as board or otherwise; the dashboard can', async () => {
  const { sql, seat } = await seed();
  const id = await ask(seat, 1);
  const before = await q(sql, id);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  for (const who of ['board', 'B1@m']) {
    await assert.rejects(seat`select cb.reask(${String(id)}, 'Approve the design of something else?', actor => ${who})`, /is the board's approval question: only Ahmed changes it|is the board's own name/);
    await assert.rejects(seat`select cb.question_image_add(${String(id)}, ${png}, 'x', false, ${who})`, /is the board's approval question: only Ahmed changes it|is the board's own name/);
  }
  const after = await q(sql, id);
  assert.equal(after.body, before.body); assert.deepEqual(after.options, before.options); assert.equal(after.context, before.context);
  assert.equal((await sql`select count(*)::int as n from cb.question_images where question_id = ${id}`)[0].n, 0);
  // Ahmed, on the dashboard, may still rewrite it
  await sql`select cb.reask(${String(id)}, 'Approve the design, v1, please?', context => 'new context', actor => 'ahmed')`;
  assert.equal((await q(sql, id)).body, 'Approve the design, v1, please?');
});

// R4's NO-GO at 690516a5: two first asks at once both saw no open question and opened two; and an answer must still belong to the card's current
// page question when it stamps. Two connections, one holding its transaction open (the second sees nothing of it until it commits, unless it waits)
test('#6997: two first asks at once for one card open one question (the second waits for the first, then returns it)', async () => {
  const { sql, seat } = await seed();
  const other = seatConn();
  let release!: () => void; const held = new Promise<void>((r) => (release = r));
  let started!: () => void; const began = new Promise<void>((r) => (started = r));
  const first = seat.begin(async (tx: any) => {
    const [{ q }] = await tx`select cb.page_ask_approval(task => '1', version => 2, actor => 'B1@m') as q`;
    started(); await held; return Number(q);
  });
  await began;
  const second = ask(other, 1, 2, 'R1@m');
  await new Promise((r) => setTimeout(r, 300)); // the second is waiting on the card's lock now
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a, b, 'one question');
  assert.equal((await sql`select count(*)::int as n from cb.questions where approval_for = 1 and page_ask and status <> 'withdrawn'`)[0].n, 1);
});

test('#6997: Approve pressed on a question a newer ask is withdrawing stamps nothing (two connections)', async () => {
  const { sql, seat } = await seed();
  const other = seatConn();
  const q1 = await ask(seat, 1, 1);
  let release!: () => void; const held = new Promise<void>((r) => (release = r));
  let started!: () => void; const began = new Promise<void>((r) => (started = r));
  const newer = other.begin(async (tx: any) => {
    await tx`select cb.page_ask_approval(task => '1', version => 2, actor => 'R1@m')`; // withdraws q1, opens another, not yet committed
    started(); await held;
  });
  await began;
  const pressing = press(sql, q1, 'Approve').then(() => null, (e: any) => e);
  await new Promise((r) => setTimeout(r, 300));
  release(); await newer;
  const err = await pressing;
  assert.match(String(err?.message), /already withdrawn/);
  assert.equal((await get(sql)).approved_version, null);
});

test('#6997: an older question changed after a newer ask no longer stamps; the current one does', async () => {
  const { sql, seat } = await seed();
  const q1 = await ask(seat, 1, 1);
  await press(sql, q1, 'Changes needed'); // delivered by the board at once
  const q2 = await ask(seat, 1, 2);
  assert.notEqual(q2, q1);
  await press(sql, q1, 'Approve'); // he changes his mind on the old one
  assert.equal((await get(sql)).approved_version, null, 'v1 is not approved through a question that is no longer the current one');
  assert.equal((await sql`select count(*)::int as n from cb.events where task_id = 1 and summary like ${'v1 of the page is not approved: Q' + q1 + ' is no longer the current approval question for #1: answer Q' + q2}`)[0].n, 1);
  await press(sql, q2, 'Approve');
  assert.equal((await get(sql)).approved_version, 2);
});

// R4's NO-GO at e4c8c8fb: the two functions that write or clear the stamp check the owner themselves, at the write, not only in their callers:
// any connection can call a function
test('#6997: cb._page_stamp and cb._page_unstamp refuse a seat connection and a signed-in admin who is not the owner; the owner passes', async () => {
  const { sql, seat } = await seed();
  await sql`insert into cb.users (name, display, role) values ('guest1', 'Guest One', 'admin')`;
  const stamp = (c: any, name: string) => c`select cb._page_stamp((select g from cb.pages g where g.task_id = 1), 1, ${name}, null)`;
  const unstamp = (c: any, name: string) => c`select cb._page_unstamp(1, 1, null, ${name})`;
  const OWNER = /only Ahmed approves a design, from the board/;
  // a seat connection, naming itself or the owner
  for (const name of ['B1@m', 'ahmed']) {
    await assert.rejects(stamp(seat, name), OWNER);
    await assert.rejects(unstamp(seat, name), OWNER);
  }
  // a signed-in admin: the dashboard connection under their own name, naming themselves or the owner
  for (const name of ['guest1', 'ahmed']) {
    await assert.rejects(sql.begin(async (tx: any) => { await tx`select cb.set_actor('guest1')`; await stamp(tx, name); }), OWNER);
    await assert.rejects(sql.begin(async (tx: any) => { await tx`select cb.set_actor('guest1')`; await unstamp(tx, name); }), OWNER);
  }
  assert.equal((await get(sql)).approved_version, null);
  // a missing identity: no actor in the transaction, or no name from the caller (null made the combined test null, and a null test skips the refusal)
  await assert.rejects(stamp(sql, null as any), OWNER);
  await assert.rejects(unstamp(sql, null as any), OWNER);
  await assert.rejects(stamp(seat, null as any), OWNER);
  await assert.rejects(sql.begin(async (tx: any) => { await tx`select set_config('cb.actor', '', true)`; await stamp(tx, 'ahmed'); }), OWNER);
  await assert.rejects(sql.begin(async (tx: any) => { await tx`select set_config('cb.actor', '', true)`; await unstamp(tx, 'ahmed'); }), OWNER);
  // the root: cb._is_owner is false, never null, without a name, on the dashboard connection as on a seat's
  for (const [name, onDashboard] of [[null, false], ['', false], ['ahmed', true], ['guest1', false]] as const) {
    assert.equal((await sql`select cb._is_owner(${name}) as o`)[0].o, onDashboard, `dashboard connection, ${JSON.stringify(name)}`);
    assert.equal((await seat`select cb._is_owner(${name}) as o`)[0].o, false, `seat connection, ${JSON.stringify(name)}`);
  }
  // the cases that made the test NULL rather than false: (null AND true) and (true AND null) skip a plpgsql refusal
  await assert.rejects(sql.begin(async (tx: any) => { await tx`select cb.set_actor('ahmed')`; await stamp(tx, null as any); }), OWNER);
  await assert.rejects(sql.begin(async (tx: any) => { await tx`select cb.set_actor('ahmed')`; await unstamp(tx, null as any); }), OWNER);
  const fresh = postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: 'cb-web' } }); clients.push(fresh); // cb.actor never set here: null
  await assert.rejects(stamp(fresh, 'ahmed'), OWNER);
  await assert.rejects(unstamp(fresh, 'ahmed'), OWNER);
  assert.equal((await get(sql)).approved_version, null);
  // the owner: the dashboard connection acting as ahmed
  await sql.begin(async (tx: any) => { await tx`select cb.set_actor('ahmed')`; await stamp(tx, 'ahmed'); });
  assert.equal((await get(sql)).approved_version, 1);
});
