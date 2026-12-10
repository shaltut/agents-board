// #6857 slice 1: the supervisor's rules as data. Defaults are today's constants; Ahmed changes them per project from
// the dashboard; the supervisor reads them in supervise_state.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, postgres, TEST_URL } from './helpers.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
const conn = (name: string) => { const c = postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: name } }); clients.push(c); return c; };

const SQUAD = { machines: { m: { herdr: null, repo: '/r', board: '/b' } }, roles: { lead: { count: 1, model: 'opus', machine: 'm' } }, supervise: true };
async function setup() {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('sv')`;
  await sql`select cb.squad_set('sv', ${sql.json(SQUAD)}, 'ahmed')`;
  return { sql, sup: conn('cb-supervisor/test'), seat: conn('cb-test/session') };
}
const rules = async (c: any) => (await c`select cb.supervisor_rules_of('sv') as r`)[0].r;
const set = (c: any, rule: string, value: unknown, actor = 'ahmed') =>
  c`select cb.supervisor_rule_set('sv', ${rule}, ${value === null ? null : JSON.stringify(value)}::text::jsonb, ${actor}) as r`;

const DEFAULTS = { start: true, close: true, restore: true, restart: true, paused: false,
  close_after_min: 20, restore_every_min: 30, restart_after_min: 5, wind_down_after_min: 10,
  nudge_after_min: 30, release_after_min: 90, pr_grace_min: 1440, architect_after_min: 15 };

test('every rule has today\'s value until Ahmed changes it, and supervise_state carries them', async () => {
  const { sql, sup } = await setup();
  const r = await rules(sql);
  for (const [k, v] of Object.entries(DEFAULTS)) {
    assert.equal(r[k].value, v, k);
    assert.equal(r[k].default, v, k);
    assert.equal(r[k].set, false, k);
  }
  const st = (await sup`select cb.supervise_state('sv') as r`)[0].r;
  assert.deepEqual(st.rules, DEFAULTS);
});

test('Ahmed sets a rule; null puts it back to the default; each change is a note', async () => {
  const { sql, sup } = await setup();
  await set(sql, 'close_after_min', 45);
  await set(sql, 'restart', false);
  const st = (await sup`select cb.supervise_state('sv') as r`)[0].r;
  assert.equal(st.rules.close_after_min, 45);
  assert.equal(st.rules.restart, false);
  const r = await rules(sql);
  assert.equal(r.close_after_min.set, true);
  assert.equal(r.close_after_min.by, 'ahmed');
  await set(sql, 'close_after_min', null);
  assert.equal((await rules(sql)).close_after_min.value, 20);
  assert.equal((await rules(sql)).close_after_min.set, false);
  const notes = await sql`select summary from cb.events where kind = 'note' and summary like 'supervisor rule%' order by id`;
  assert.deepEqual(notes.map((n: any) => n.summary), [
    'supervisor rule close_after_min = 45 for sv', 'supervisor rule restart = false for sv', 'supervisor rule close_after_min back to 20 for sv']);
});

test('only Ahmed from the dashboard; unknown rules, wrong types and out-of-bounds values are refused with the bounds', async () => {
  const { sql, sup, seat } = await setup();
  for (const c of [seat, sup]) await assert.rejects(set(c, 'close_after_min', 30), /only from Ahmed's dashboard|Project settings/);
  await assert.rejects(set(sql, 'close_after_min', 30, 'cai'), /only Ahmed/);
  await assert.rejects(set(sql, 'nope', 1), /no supervisor rule nope.*close_after_min/);
  await assert.rejects(set(sql, 'close_after_min', 'x'), /close_after_min is a number of minutes from 5 to 240/);
  await assert.rejects(set(sql, 'close_after_min', 2), /from 5 to 240/);
  await assert.rejects(set(sql, 'close_after_min', 7.5), /from 5 to 240/);
  await assert.rejects(set(sql, 'start', 1), /start is on or off/);
  assert.equal((await rules(sql)).close_after_min.value, 20);
});

test('a project with no squad still has its rules; an unknown project is refused', async () => {
  const { sql } = await setup();
  await sql`select cb.ensure_project('bare')`;
  assert.equal((await sql`select cb.supervisor_rules_of('bare') as r`)[0].r.close_after_min.value, 20);
  await assert.rejects(sql`select cb.supervisor_rules_of('nosuch') as r`, /nosuch/);
});

// ---------------- #6857 slice 2: the supervisor's live view, one row per project, and the pause switch
const VIEW = { paused: false, groups: [{ role: 'builder', repo: 'main', waiting: 2, live: 1, idle: 0, seats: 2 }],
  did: ['started sv-B2@macbook'], why: [{ what: 'start', group: 'builder/main', why: '1 card waits beyond the 2 seats the squad allows' }] };
const viewSet = (c: any, view: unknown, project = 'sv') => c`select cb.supervise_view_set(${project}, ${JSON.stringify(view)}::text::jsonb) as r`;
const viewOf = async (c: any) => (await c`select cb.supervisor_view_of('sv') as r`)[0].r;

test('#6857: only the supervisor writes the view; one row per project, replaced each tick; the page reads it with its age', async () => {
  const { sql, sup, seat } = await setup();
  for (const c of [sql, seat]) await assert.rejects(viewSet(c, VIEW), /only the supervisor/);
  assert.deepEqual(await viewOf(sql), { view: null, at: null, stale: true, supervisor: false });
  await viewSet(sup, VIEW);
  let v = await viewOf(sql);
  assert.deepEqual(v.view, VIEW);
  assert.equal(v.stale, false);
  await viewSet(sup, { ...VIEW, did: [] });
  assert.deepEqual((await viewOf(sql)).view.did, []);
  assert.equal((await sql`select count(*)::int as n from cb.supervisor_view`)[0].n, 1);
  await sql`update cb.supervisor_view set at = now() - interval '4 minutes'`;
  assert.equal((await viewOf(sql)).stale, true, 'no tick for over 3 minutes: the page says it is old');
});

// #6903: the Supervisor section refreshes from the live stream. The supervisor writes every tick, so the view notifies
// (on its own channel, which no relay listens to) only when what the page shows changes: not on a repeat, not on memory
test('#6903: a view write notifies cb_view only when what the page shows changes', async () => {
  const { sup } = await setup();
  const seen: string[] = [];
  const l = conn('cb-test/listen');
  await l.listen('cb_view', (p: string) => seen.push(p));
  const settle = () => new Promise((r) => setTimeout(r, 300));
  await viewSet(sup, VIEW); await settle();
  assert.deepEqual(seen, ['sv'], 'the first view');
  await viewSet(sup, VIEW); await settle();
  assert.deepEqual(seen, ['sv'], 'the same view again: no event');
  await viewSet(sup, { ...VIEW, memory: { failedAt: { x: 1 } } }); await settle();
  assert.deepEqual(seen, ['sv'], 'only the memory changed (the page never shows it): no event');
  await viewSet(sup, { ...VIEW, did: [] }); await settle();
  assert.deepEqual(seen, ['sv', 'sv'], 'what the page shows changed: one event');
});

test('#6857: the view is bounded: an object, at most 64 KB, of a known project', async () => {
  const { sup } = await setup();
  await assert.rejects(viewSet(sup, [1, 2]), /view is an object/);
  await assert.rejects(viewSet(sup, { why: 'x'.repeat(70_000) }), /at most 64 KB/);
  await assert.rejects(viewSet(sup, VIEW, 'nosuch'), /nosuch/);
});

test('#6857: pause is a rule, off by default; supervise_state carries it', async () => {
  const { sql, sup } = await setup();
  assert.equal((await sup`select cb.supervise_state('sv') as r`)[0].r.rules.paused, false);
  await set(sql, 'paused', true);
  assert.equal((await sup`select cb.supervise_state('sv') as r`)[0].r.rules.paused, true);
});

test('#6857 slice 3: the page sets switches and minutes through the server, and resets with null', async () => {
  const { sql } = await setup();
  const { callFn } = await import('../server/rpc.ts');
  await callFn('supervisor_rule_set', { project: 'sv', rule: 'close', value: 'false', actor: 'ahmed' }, sql);
  await callFn('supervisor_rule_set', { project: 'sv', rule: 'close_after_min', value: '45', actor: 'ahmed' }, sql);
  const r = await callFn('supervisor_rules_of', { project: 'sv' }, sql);
  assert.deepEqual([r.close.value, r.close_after_min.value], [false, 45]);
  await callFn('supervisor_rule_set', { project: 'sv', rule: 'close', value: null, actor: 'ahmed' }, sql);
  assert.equal((await callFn('supervisor_rules_of', { project: 'sv' }, sql)).close.value, true);
  assert.deepEqual(await callFn('supervisor_view_of', { project: 'sv' }, sql), { view: null, at: null, stale: true, supervisor: false });
});
