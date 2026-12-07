// #6650: a project's WIP limit, enforced by the board. While more cards wait in review than the limit, cb next hands out
// no P2/P3 card (and says why), cb add -s in_progress and cb move <id> in_progress refuse one; P0/P1 are never held.
// cb brief and cb next print "review <count>/<limit>". The rules are SQL (cb._wip_held in cb._claimable_any).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { postgres } from './helpers.ts';
import { TEST_URL } from './helpers.ts';
import { freshDb, runCb } from './cb-run.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
const conn = (name: string) => { const c = postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: name } }); clients.push(c); return c; };

async function db() {
  const s = await freshDb(); clients.push(s);
  await s`select cb.ensure_project('demo'), cb.ensure_project('other')`;
  await s`insert into cb.sessions (machine, pane, actor, project, agent, role) values ('pc', 'p1', 'B1@pc', 'demo', 'claude', 'builder'),
    ('pc', 'p2', 'orch@pc', 'demo', 'claude', 'lead'), ('pc', 'p3', 'orch2@pc', 'other', 'claude', 'lead')`;
  return s;
}
const cb = (args: string[], actor = 'B1@pc') => runCb(args, { CB_ACTOR: actor });
const add = async (sql: any, title: string, priority = 'P2', status = 'next', project = 'demo') =>
  Number((await sql`select cb.task_add(project => ${project}, title => ${title}, status => ${status}, priority => ${priority}, actor => 'W1@pc')`)[0].task_add);
const reviews = async (sql: any, n: number, project = 'demo') => { for (let i = 0; i < n; i++) await add(sql, `in review ${i}`, 'P2', 'review', project); };
// a seat's connection: what the lead's cb runs on (never the dashboard)
const seat = () => conn('cb-test/session');
const setWip = (sql: any, n: number | null, actor = 'orch@pc', project = 'demo') => sql`select cb.project_wip_set(${project}, ${n}, ${actor}) as r`;
const status = async (sql: any, id: number) => (await sql`select status from cb.tasks where id = ${id}`)[0].status;

test('the limit: none by default; the project lead or Ahmed sets it, 0 or more, off again with null; nobody else', async () => {
  const sql = await db();
  await reviews(sql, 2);
  assert.deepEqual((await sql`select cb.wip('demo') as r`)[0].r, { project: 'demo', review: 2, limit: null, over: false });
  const s = seat();
  assert.equal((await setWip(s, 1))[0].r, 1);
  assert.deepEqual((await sql`select cb.wip('demo') as r`)[0].r, { project: 'demo', review: 2, limit: 1, over: true });
  await assert.rejects(setWip(s, 5, 'B1@pc'), /only Ahmed or the lead of demo sets its WIP limit/);
  await assert.rejects(setWip(s, 5, 'orch2@pc'), /only Ahmed or the lead of demo/, 'the lead of another project');
  await assert.rejects(setWip(s, -1), /0 or more/);
  assert.equal((await setWip(sql, 2, 'ahmed'))[0].r, 2, 'Ahmed, from the dashboard');
  assert.equal((await sql`select cb.wip('demo') as r`)[0].r.over, false, 'at the limit is not over it');
  assert.equal((await setWip(s, null))[0].r, null);
  assert.equal((await sql`select cb.wip('demo') as r`)[0].r.limit, null);
  assert.match((await sql`select summary from cb.events where project = 'demo' and kind = 'note' order by id desc limit 1`)[0].summary,
    /^WIP limit for demo: none \(was 2\), by orch@pc$/);
});

test('over the limit cb next skips P2 and P3 cards, says why and names them; P0 and P1 still come; under it, all flow', async () => {
  const sql = await db();
  await reviews(sql, 3);
  await setWip(seat(), 2);
  const p2 = await add(sql, 'p2 work', 'P2'), p3 = await add(sql, 'p3 work', 'P3');
  const p1 = await add(sql, 'p1 work', 'P1');
  let r = cb(['next', 'demo']);
  assert.match(r.out, new RegExp(`#${p1}(?![0-9])`), r.err);
  assert.match(r.out, /^review 3\/2: over the WIP limit, P2\/P3 cards wait; P0\/P1 still come$/m);
  assert.equal(await status(sql, p1), 'in_progress');
  r = cb(['next', 'demo']);
  assert.match(r.out, new RegExp(`^nothing to claim: review 3/2 is over the WIP limit, so P2/P3 cards wait \\(#${p2}, #${p3}\\); P0/P1 still come\\. Help clear review$`, 'm'), r.out + r.err);
  assert.equal(JSON.parse(cb(['next', 'demo', '--json']).out).wip.review, 3);
  for (const id of [p2, p3]) assert.equal(await status(sql, id), 'next');
  // a P0 filed now is still handed out
  const p0 = await add(sql, 'p0 work', 'P0');
  assert.match(cb(['next', 'demo']).out, new RegExp(`#${p0}(?![0-9])`));
  // review drops to the limit: P2/P3 flow again, and next says the count
  await sql`update cb.tasks set status = 'done' where id = (select min(id) from cb.tasks where status = 'review')`;
  r = cb(['next', 'demo']);
  assert.match(r.out, new RegExp(`#${p2}(?![0-9])`), r.out + r.err);
  assert.match(r.out, /^review 2\/2$/m);
});

test('no limit: cb next prints the review count and holds nothing; another project\'s limit holds nothing here', async () => {
  const sql = await db();
  await reviews(sql, 4);
  await reviews(sql, 3, 'other');
  await setWip(seat(), 1, 'orch2@pc', 'other');
  const id = await add(sql, 'p3 work', 'P3');
  const r = cb(['next', 'demo']);
  assert.match(r.out, new RegExp(`#${id}(?![0-9])`), r.err);
  assert.match(r.out, /^review 4$/m);
});

test('cb add -s in_progress and cb move to in_progress refuse a P2/P3 card while over, naming the count and the limit; P0/P1 pass', async () => {
  const sql = await db();
  await reviews(sql, 3);
  await setWip(seat(), 2);
  let r = cb(['add', 'demo', 'start now', '-s', 'in_progress', '-p', 'P2']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /review 3\/2 is over demo's WIP limit: a P2 card does not start now/, r.err);
  assert.equal((await sql`select count(*)::int as n from cb.tasks where title = 'start now'`)[0].n, 0);
  r = cb(['add', 'demo', 'urgent', '-s', 'in_progress', '-p', 'P1']);
  assert.equal(r.code, 0, r.err);
  const p3 = await add(sql, 'later', 'P3');
  r = cb(['move', String(p3), 'in_progress']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /review 3\/2 is over demo's WIP limit: a P3 card does not start now/, r.err);
  assert.equal(await status(sql, p3), 'next');
  const p0 = await add(sql, 'fire', 'P0');
  assert.equal(cb(['move', String(p0), 'in_progress']).code, 0);
  // a card sent back from review to work lowers the count: never refused
  const back = Number((await sql`select min(id) as id from cb.tasks where status = 'review'`)[0].id);
  assert.equal(cb(['move', String(back), 'in_progress']).code, 0);
  // Ahmed's dashboard starts what he chooses
  await sql`select cb.task_move(${String(p3)}, 'in_progress', null, 'ahmed')`;
  assert.equal(await status(sql, p3), 'in_progress');
});

test('cb brief prints the review count and the limit first', async () => {
  const sql = await db();
  await reviews(sql, 3);
  await setWip(seat(), 2);
  const r = cb(['brief', 'demo']);
  assert.match(r.out.split('\n')[0], /^review 3\/2: over the WIP limit, P2\/P3 cards wait; P0\/P1 still come$/, r.out + r.err);
  assert.deepEqual(JSON.parse(cb(['brief', 'demo', '--json']).out).wip, { project: 'demo', review: 3, limit: 2, over: true });
});

test('cb wip shows and sets the limit', async () => {
  const sql = await db();
  await reviews(sql, 3);
  assert.equal(cb(['wip', 'demo']).out.trim(), 'demo: review 3, no WIP limit (the lead sets one: cb wip demo <n>)');
  let r = cb(['wip', 'demo', '35'], 'orch@pc');
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim(), 'demo: review 3/35');
  r = cb(['wip', 'demo', '2'], 'B1@pc');
  assert.notEqual(r.code, 0);
  assert.match(r.err, /only Ahmed or the lead of demo/);
  assert.equal(cb(['wip', 'demo', 'off'], 'orch@pc').out.trim(), 'demo: review 3, no WIP limit (the lead sets one: cb wip demo <n>)');
  assert.notEqual(cb(['wip', 'demo', 'lots'], 'orch@pc').code, 0);
});

test('the settings page reads the limit and the count', async () => {
  const sql = await db();
  await reviews(sql, 1);
  await setWip(seat(), 9);
  const r = (await sql`select cb.squad_page('demo') as r`)[0].r;
  assert.deepEqual([r.wip_limit, r.review_count], [9, 1]);
});

test('a staged pipeline card is never held, over the limit or not: its stages decide when it moves', async () => {
  const sql = await db();
  await reviews(sql, 3);
  await setWip(seat(), 1);
  const plain = await add(sql, 'p2 work', 'P2'), staged = await add(sql, 'p2 staged work', 'P2');
  await sql`update cb.tasks set stage = 'build' where id = ${staged}`;
  const held = async (id: number) => (await sql`select cb._wip_held(t) as h from cb.tasks t where t.id = ${id}`)[0].h;
  assert.equal(await held(plain), true, 'the same card with no stage is held');
  assert.equal(await held(staged), false);
  // by hand, too: moving it to in_progress is not refused for the limit
  const r = cb(['move', String(staged), 'in_progress'], 'orch@pc');
  assert.doesNotMatch(r.err, /WIP limit/, r.err);
});
