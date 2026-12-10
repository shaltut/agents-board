// #6178 (Ahmed, Q3951): a project's lead may cb tell another project's lead or architect seats; every other cross-project
// tell stays refused. The rule is SQL (cb.tell), so the CLI, the worker API and psql agree; the message is marked as from the
// other project's lead, so its receiver weighs it as a peer lead's, never as Ahmed's.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, runCb } from './cb-run.ts';
import { replyHint } from '../cli/reply-hint.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
async function db() {
  const s = await freshDb(); clients.push(s);
  await s`select cb.ensure_project('a'), cb.ensure_project('b')`;
  // project a: its lead, an architect, a builder; project b: a lead, an architect, a builder, a reviewer, a qa, an owner
  for (const [pane, who, proj, role] of [
    ['a1', 'LA@m', 'a', 'lead'], ['a2', 'AA@m', 'a', 'architect'], ['a3', 'BA@m', 'a', 'builder'],
    ['b1', 'LB@m', 'b', 'lead'], ['b2', 'AB@m', 'b', 'architect'], ['b3', 'BB@m', 'b', 'builder'], ['b4', 'RB@m', 'b', 'reviewer'],
    ['b5', 'QB@m', 'b', 'qa'], ['b6', 'OB@m', 'b', 'owner'], ['b7', 'orch@m', 'b', null]] as [string, string, string, string | null][])
    await sql_iam(s, pane, who, proj, role);
  return s;
}
const sql_iam = (s: any, pane: string, who: string, proj: string, role: string | null) => s`select cb.iam('m', ${pane}, ${who}, ${proj}, ${role})`;
const tell = (s: any, to: string, text: string, from: string) => s`select cb.tell(${to}, ${text}, ${from}) as id`;
const REFUSED = /works in b; this session works in a\. Sessions only talk inside their project: tell one of yours \(cb sessions\), or ask your orchestrator to pass it on\./;
const lineFor = async (s: any, who: string, pane: string) => {
  const [{ i }] = await s`select cb.inbox('m', ${pane}, 0) as i`;
  assert.equal(i.actor, who);
  return i.messages;
};

test('a lead tells another project\'s lead or architect: delivered, and marked as from the other project\'s lead', async () => {
  const s = await db();
  for (const [to, pane] of [['LB@m', 'b1'], ['AB@m', 'b2'], ['orch@m', 'b7']]) {
    await lineFor(s, to, pane); // first read: the seat's cursor starts now
    const [{ id }] = await tell(s, to, 'The relay fix is on main: restart yours', 'LA@m');
    const msgs = await lineFor(s, to, pane);
    const m = msgs.find((x: any) => Number(x.id) === Number(id));
    assert.ok(m, `${to} has the line`);
    assert.equal(m.actor, 'LA@m');
    assert.match(m.summary, /^\[from a lead LA@m\] The relay fix is on main: restart yours$/, to);
  }
  const [e] = await s`select project, data from cb.events where kind = 'message' order by id desc limit 1`;
  assert.deepEqual({ ...e.data }, { to: 'orch@m', from_project: 'a' }, 'the event says where it came from');
});

test('a lead\'s tell to another project\'s builder, reviewer, qa or owner stays refused, and nothing is stored', async () => {
  const s = await db();
  for (const to of ['BB@m', 'RB@m', 'QB@m', 'OB@m'])
    await assert.rejects(() => tell(s, to, 'do this', 'LA@m'), REFUSED, to);
  assert.equal((await s`select count(*)::int n from cb.events where kind = 'message'`)[0].n, 0);
});

test('a non-lead sender stays refused: a builder or an architect telling another project\'s lead', async () => {
  const s = await db();
  for (const from of ['BA@m', 'AA@m']) for (const to of ['LB@m', 'AB@m'])
    await assert.rejects(() => tell(s, to, 'hello', from), REFUSED, `${from} -> ${to}`);
  assert.equal((await s`select count(*)::int n from cb.events where kind = 'message'`)[0].n, 0);
});

test('a tell inside one project is unchanged: any role to any role, no mark', async () => {
  const s = await db();
  await lineFor(s, 'BA@m', 'a3');
  const [{ id }] = await tell(s, 'BA@m', 'take #19 next', 'LA@m');
  const [{ id: back }] = await tell(s, 'LA@m', 'done', 'BA@m');
  const m = (await lineFor(s, 'BA@m', 'a3')).find((x: any) => Number(x.id) === Number(id));
  assert.equal(m.summary, 'take #19 next');
  assert.ok(back);
  assert.deepEqual({ ...(await s`select data from cb.events where id = ${id}`)[0].data }, { to: 'BA@m' });
});

test('the owner and an unbound sender can tell across projects, while reserved sender names are refused', async () => {
  const s = await db();
  for (const from of ['ahmed', 'nobody@m']) await tell(s, 'BB@m', 'hi', from);
  for (const from of ['board', 'runner']) await assert.rejects(tell(s, 'BB@m', 'hi', from), /is the board's own name/);
  assert.equal((await s`select count(*)::int n from cb.events where kind = 'message'`)[0].n, 2);
});

test('cb tell from the CLI: the refusal has today\'s words, a lead gets through and the line says who sent it', async () => {
  const s = await db();
  await s`update cb.sessions set machine = 'm'`;
  const run = (who: string, to: string) => runCb(['tell', to, 'from the CLI'], { CB_ACTOR: who, CB_MACHINE: 'm', HERDR_PANE_ID: who === 'LA@m' ? 'a1' : 'a3' });
  const bad = run('BA@m', 'BB@m');
  assert.notEqual(bad.code, 0);
  assert.match(bad.err, /BB@m works in b; this session works in a\. Sessions only talk inside their project/);
  const good = run('LA@m', 'LB@m');
  assert.equal(good.code, 0, good.err);
  assert.match(good.out, /^message #\d+ to LB@m/);
  assert.match((await s`select summary from cb.events where kind = 'message' order by id desc limit 1`)[0].summary, /^\[from a lead LA@m\] from the CLI$/);
});

test('the inbox says which project a line came from, and the reply hint sends a non-lead to its own lead (review of PR 407)', async () => {
  const s = await db();
  await lineFor(s, 'AB@m', 'b2');
  await tell(s, 'AB@m', 'architect, please look', 'LA@m');
  await tell(s, 'AB@m', 'same project line', 'LB@m');
  const msgs = await lineFor(s, 'AB@m', 'b2');
  const across = msgs.find((x: any) => /^\[from a lead/.test(x.summary)), same = msgs.find((x: any) => x.summary === 'same project line');
  assert.equal(across.from_project, 'a');
  assert.equal(same.from_project, null);
  assert.equal(replyHint(same), '  (reply: cb tell LB@m "...")', 'a same-project line keeps its hint');
  const hint = replyHint(across);
  assert.match(hint, /lead of a\. Reply if you lead your project: cb tell LA@m "\.\.\."; any other seat tells its own lead/);
});
