// #6367: a lead of another project can sit in a huddle as a guest: it reads and says there, and gains nothing else.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, runCb } from './cb-run.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
async function db() { const s = await freshDb(); clients.push(s); return s; }

// ih: the huddle's project (lead IL, worker IW); bd: the guest's project (lead BL, worker BW)
async function seats(sql: any) {
  await sql`select cb.ensure_project('ih'), cb.ensure_project('bd')`;
  await sql`select cb.iam('m', 'w1:p1', 'IL@m', 'ih', 'lead')`;
  await sql`select cb.iam('m', 'w1:p2', 'IW@m', 'ih', 'builder')`;
  await sql`select cb.iam('m', 'w2:p1', 'BL@m', 'bd', 'lead')`;
  await sql`select cb.iam('m', 'w2:p2', 'BW@m', 'bd', 'builder')`;
  const [{ id }] = await sql`select cb.huddle_open('demo-app night', ${sql.json(['IW@m'])}, null, 'IL@m') as id`;
  return String(id);
}
const refuses = async (p: Promise<unknown>, re: RegExp) => assert.rejects(p, (e: any) => re.test(String(e?.message)));

test('#6896: one shared line marks each addressed member once, including on reconnect', async () => {
  const sql = await db(), id = await seats(sql);
  await sql`select cb.huddle_add(${id}, ${sql.json(['BL@m'])}, 'IL@m')`;
  const text = '@IW@m, @IW@m. Ask help@example.org.';
  const [{ ev }] = await sql`select cb.huddle_say(${id}, ${text}, 'ahmed') as ev`;
  const inbox = async (machine: string, pane: string) => {
    const [{ i }] = await sql`select cb.inbox(${machine}, ${pane}, 0) as i`;
    return i.huddles.filter((h: any) => h.summary === text).map((h: any) => h.mentioned);
  };
  assert.deepEqual(await inbox('m', 'w1:p2'), [true]);
  assert.deepEqual(await inbox('m', 'w2:p1'), [false]);
  await sql`update cb.events set at = now() - interval '25 hours' where id = ${ev}`;
  assert.deepEqual(await inbox('m', 'w1:p2'), [true]);
  await refuses(sql`select cb.huddle_say(${id}, '@BW@m please review', 'IW@m')`, /Add this seat to the huddle first/);
  await sql`select cb.huddle_say(${id}, '@IL@m and @BL@m please review', 'IW@m')`;
  const lines = await sql`select mentions from cb.huddle_lines(${id}::bigint) where actor = 'IW@m'`;
  assert.deepEqual(lines.map((l: any) => l.mentions.sort()), [['BL@m', 'IL@m']]);
});

test('#6896: the full selected member gets the mention, and email stays prose', async () => {
  const sql = await db(), id = await seats(sql);
  const names = ['review', 'review+docs@demo'];
  for (const name of names) await sql`select cb.iam('m', ${name}, ${name}, 'ih', 'builder')`;
  await sql`select cb.huddle_add(${id}, ${sql.json(names)}, 'IL@m')`;
  const text = 'Ask (@review+docs@demo), or write help!@example.org.';
  const [{ ev }] = await sql`select cb.huddle_say(${id}, ${text}, 'IW@m') as ev`;
  const [event] = await sql`select data from cb.events where id = ${ev}`;
  assert.deepEqual(event.data.mentions, [names[1]]);
  for (const name of names) {
    const [{ i }] = await sql`select cb.inbox('m', ${name}, 0) as i`;
    assert.equal(i.huddles.find((line: any) => line.summary === text)?.mentioned, name === names[1]);
  }
  await refuses(sql`select cb.huddle_say(${id}, '@review+other', 'IW@m')`, /Add this seat/);
});

test('#6367: the huddle project lead adds a lead of another project as a guest', async () => {
  const sql = await db();
  const id = await seats(sql);
  const [{ added }] = await sql`select cb.huddle_add(${id}, ${sql.json(['BL@m'])}, 'IL@m') as added`;
  assert.deepEqual(added, ['BL@m']);
});

test('#6367: Ahmed can add the guest too; a plain member of the huddle cannot', async () => {
  const sql = await db();
  const id = await seats(sql);
  await refuses(sql`select cb.huddle_add(${id}, ${sql.json(['BL@m'])}, 'IW@m')`, /guest|lead/i);
  const [{ added }] = await sql`select cb.huddle_add(${id}, ${sql.json(['BL@m'])}, 'ahmed') as added`;
  assert.deepEqual(added, ['BL@m']);
});

test('#6367: a seat of another project that is not a lead is still refused', async () => {
  const sql = await db();
  const id = await seats(sql);
  await refuses(sql`select cb.huddle_add(${id}, ${sql.json(['BW@m'])}, 'IL@m')`, /huddles stay inside one project/);
  // opening a huddle with one is refused the same way
  await refuses(sql`select cb.huddle_open('x', ${sql.json(['BW@m'])}, null, 'IL@m')`, /huddles stay inside one project/);
});

test('#6367: a guest reads and says; its lines are marked with its project and reach the members', async () => {
  const sql = await db();
  const id = await seats(sql);
  await sql`select cb.huddle_add(${id}, ${sql.json(['BL@m'])}, 'IL@m')`;
  await sql`select cb.huddle_say(${id}, 'board lead here', 'BL@m')`;
  await sql`select cb.huddle_say(${id}, 'welcome', 'IL@m')`;
  const lines = await sql`select actor, summary, guest_project from cb.huddle_lines(${id}::bigint)`;
  assert.deepEqual(lines.filter((l: any) => l.actor === 'BL@m').map((l: any) => l.guest_project), ['bd']);
  assert.deepEqual(lines.filter((l: any) => l.actor !== 'BL@m').map((l: any) => l.guest_project), [null, null, null]);
  // the relay pushes the guest's line to the worker, marked; and the lead's line to the guest
  const [{ i: worker }] = await sql`select cb.inbox('m', 'w1:p2', 0) as i`;
  const g = worker.huddles.find((h: any) => h.actor === 'BL@m');
  assert.equal(g.guest_project, 'bd');
  const [{ i: guest }] = await sql`select cb.inbox('m', 'w2:p1', 0) as i`;
  assert.ok(guest.huddles.some((h: any) => h.actor === 'IW@m' || h.actor === 'IL@m'), 'the guest hears the huddle');
});

test('#6367: a guest cannot add members or close the huddle', async () => {
  const sql = await db();
  const id = await seats(sql);
  await sql`select cb.huddle_add(${id}, ${sql.json(['BL@m'])}, 'IL@m')`;
  await refuses(sql`select cb.huddle_add(${id}, ${sql.json(['IW@m'])}, 'BL@m')`, /guest/i);
  await refuses(sql`select cb.huddle_close(${id}, 'done', 'BL@m')`, /guest/i);
  // a non-guest member still may talk, and the lead still closes
  await sql`select cb.huddle_close(${id}, 'done', 'IL@m')`;
});

test('#6367: the guest gains nothing else in the huddle project', async () => {
  const sql = await db();
  const id = await seats(sql);
  await sql`select cb.huddle_add(${id}, ${sql.json(['BL@m'])}, 'IL@m')`;
  await sql`select cb.huddle_say(${id}, 'hello', 'BL@m')`;
  // not a seat of ih: not in its session list, and a lead of bd is still not offered ih's work
  const rows = await sql`select cb.sessions_overview('ih') as o`;
  assert.equal(rows[0].o.some((r: any) => r.actor === 'BL@m'), false, 'the guest is not a seat of the huddle project');
  const [{ t }] = await sql`select cb.tick('ih') as t`;
  assert.equal(JSON.stringify(t).includes('BL@m'), false, 'tick of the huddle project names no guest');
});

test('#6367: the guest cannot cb tell a seat of the huddle project, in the huddle or out of it', async () => {
  const sql = await db();
  const id = await seats(sql);
  await sql`select cb.huddle_add(${id}, ${sql.json(['BL@m'])}, 'IL@m')`;
  const env = { HERDR_PANE_ID: 'w2:p1', CB_MACHINE: 'm', CB_ACTOR: '' };
  const r = runCb(['tell', 'IW@m', 'psst'], env);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /Sessions only talk inside their project/);
  // the huddle is the channel
  const s = runCb(['huddle', 'say', id, 'hello from the board lead'], env);
  assert.equal(s.code, 0, s.err);
  assert.match(runCb(['huddle', 'show', id]).out, /BL@m \(guest from bd\): hello from the board lead/);
  const ping = runCb(['huddle', 'say', id, '@IW@m please review'], env);
  assert.equal(ping.code, 0, ping.err);
  assert.match(runCb(['huddle', 'show', id], { CB_MACHINE: 'm', HERDR_PANE_ID: 'w1:p2', CB_ACTOR: '' }).out, /Mentioned you\): @IW@m please review/);
});

// round 2 (PR 426 review): the guest is the latest session's project, not any older row of another project
test('#6367: a member with an older pane row in another project is no guest: unmarked, and it still closes', async () => {
  const sql = await db();
  const id = await seats(sql);
  await sql`select cb.iam('m', 'w9:p9', 'IL@m', 'bd', 'builder')`;
  await sql`update cb.sessions set last_seen = now() - interval '2 days' where machine = 'm' and pane = 'w9:p9'`;
  await sql`select cb.huddle_say(${id}, 'from the lead', 'IL@m')`;
  const lines = await sql`select actor, guest_project from cb.huddle_lines(${id}::bigint) where actor = 'IL@m'`;
  assert.ok(lines.length > 0);
  assert.deepEqual(lines.map((l: any) => l.guest_project), lines.map(() => null), 'no line of the lead is marked');
  await sql`select cb.huddle_close(${id}, 'done', 'IL@m')`;
});

// a huddle event of a member carries no guest_project key at all (a json null would still be the key)
test('#6367: a member\'s huddle line has no guest_project key, and a member whose only event is a huddle line is still listed', async () => {
  const sql = await db();
  const id = await seats(sql);
  await sql`select cb.huddle_say(${id}, 'hello', 'IW@m')`;
  const ev = await sql`select data from cb.events where kind = 'huddle' and actor = 'IW@m'`;
  assert.ok(ev.length > 0);
  for (const e of ev) assert.equal('guest_project' in e.data, false, 'no guest_project key on a member line');
  // its pane row is gone and it has no other event this week: the huddle line keeps it listed
  await sql`delete from cb.sessions where actor = 'IW@m'`;
  await sql`delete from cb.events where actor = 'IW@m' and kind <> 'huddle'`;
  const [{ o }] = await sql`select cb.sessions_overview('ih') as o`;
  assert.equal(o.some((r: any) => r.actor === 'IW@m'), true, 'IW@m is listed');
});

// #6406: a seat opens a huddle only in its own project; the project of a card (-t) or the project argument does not take
// it into another one, where it could talk builder to builder although cb tell refuses that. A lead of another project
// joins only as a guest (#6367); Ahmed opens anywhere
test('#6406: a seat of another project cannot open a huddle in this one, by card or by project', async () => {
  const sql = await db();
  await seats(sql);
  const [{ id: card }] = await sql`select (cb.task_add(project => 'ih', title => 'ih card', actor => 'IL@m')) as id`;
  const fence = /works in bd.*huddle in ih|huddles open in your own project/i;
  await refuses(sql`select cb.huddle_open('x', ${sql.json(['IW@m'])}, ${String(card)}, 'BW@m')`, fence);
  await refuses(sql`select cb.huddle_open('x', ${sql.json(['IW@m'])}, null, 'BW@m', 'ih')`, fence);
  // a lead of another project too: it joins as a guest instead
  await refuses(sql`select cb.huddle_open('x', ${sql.json(['IW@m'])}, ${String(card)}, 'BL@m')`, fence);
  // its own project, Ahmed, and a seat of the card's project still open one
  assert.ok((await sql`select cb.huddle_open('x', ${sql.json(['BL@m'])}, null, 'BW@m') as id`)[0].id);
  assert.ok((await sql`select cb.huddle_open('x', ${sql.json(['IW@m'])}, ${String(card)}, 'ahmed') as id`)[0].id);
  assert.ok((await sql`select cb.huddle_open('x', ${sql.json(['IL@m'])}, ${String(card)}, 'IW@m') as id`)[0].id);
});
