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
  const [{ id }] = await sql`select cb.huddle_open('iHop night', ${sql.json(['IW@m'])}, null, 'IL@m') as id`;
  return String(id);
}
const refuses = async (p: Promise<unknown>, re: RegExp) => assert.rejects(p, (e: any) => re.test(String(e?.message)));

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
});
