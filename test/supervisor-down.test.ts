// #6704: when no supervisor runs, nothing starts, restores or closes a seat, no quota stop is told and a stopped runner is
// not restarted, and until now only the Runners page said so. cb.supervisor_down says it where leads read: cb sessions,
// cb pending (leads and the owner), and once per outage in the digest.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { postgres, freshDb, TEST_URL } from './helpers.ts';
import { supervisorDownWords } from '../cli/supervisor-words.ts';
import { help } from '../cli/help.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
const SQUAD = { machines: { box: { herdr: 'box', repo: '/w/sv', board: '/w/board' } }, roles: { lead: { count: 1, model: 'opus', machine: 'box' } }, areas: [] };
async function setup() {
  const sql = await freshDb(); clients.push(sql);
  const sup = postgres(TEST_URL, { max: 1, onnotice: () => {}, connection: { application_name: 'cb-supervisor/test' } }); clients.push(sup);
  for (const p of ['sv', 'plain']) { await sql`select cb.ensure_project(${p})`; await sql`select cb.project_pipeline(${p}, true, 'ahmed')`; }
  return { sql, sup };
}
// when the board last started (the schema is applied on every start; a test board is emptied after it, so it has no such row: an old board)
const booted = (sql: any, ago: string) => sql`insert into cb.settings (key, value) values ('board_started_at', to_jsonb(now() - ${ago}::interval)) on conflict (key) do update set value = excluded.value`;
const withSquad = (sql: any, p = 'sv') => sql`select cb.squad_set(${p}, ${sql.json(SQUAD)}, 'ahmed')`;
const down = async (sql: any, project: string | null = null, actor: string | null = null) =>
  (await sql`select cb.supervisor_down(${project}, ${actor}) as d`)[0].d;
const take = async (sup: any) => (await sup`select cb.lease_take('supervisor', 'box pid 7') as r`)[0].r.token as string;
const bind = (sql: any, actor: string, role: string, project = 'sv') =>
  sql`insert into cb.sessions (machine, pane, actor, project, role, started_at, last_seen) values ('box', ${actor}, ${actor}, ${project}, ${role}, now(), now())`;
const near = (at: string, ms: number, slack = 5_000) => Math.abs(Date.parse(at) - ms) < slack;

test('#6704: no project with a squad: nothing to say, whether a supervisor runs or not', async () => {
  const { sql } = await setup();
  assert.equal(await down(sql), null);
  assert.equal(await down(sql, 'plain'), null);
});

test('#6704: a project with a squad and no supervisor: never run (no since), stopped (since its release), dead (since its lease ran out)', async () => {
  const { sql, sup } = await setup();
  await withSquad(sql);
  assert.deepEqual(await down(sql), { since: null, holder: null, projects: ['sv'] }, 'never ran on this board');
  const token = await take(sup);
  assert.equal(await down(sql), null, 'running');
  // a clean stop gives the lease back: the row stays, run out now, under a token nobody holds
  assert.equal((await sup`select cb.lease_release('supervisor', ${token}) as ok`)[0].ok, true);
  let d = await down(sql);
  assert.ok(near(d.since, Date.now()), d.since);
  assert.deepEqual([d.holder, d.projects], ['box pid 7', ['sv']]);
  assert.equal((await sup`select cb.lease_renew('supervisor', ${token}) as ok`)[0].ok, false, 'a released token renews nothing');
  assert.equal((await sup`select cb.lease_release('supervisor', ${token}) as ok`)[0].ok, false, 'nor releases again');
  // a supervisor that stalled past its lease and then stopped cleanly: down since its lease ran out, not since the stop
  const late = await take(sup);
  await sql`update cb.leases set expires_at = now() - interval '1 hour'`;
  assert.equal((await sup`select cb.lease_release('supervisor', ${late}) as ok`)[0].ok, true);
  assert.ok(near((await down(sql)).since, Date.now() - 3_600_000), 'the outage began when the lease ran out');
  await take(sup);
  assert.equal(await down(sql), null, 'a new start takes it at once');
  // a supervisor that died: down since its lease ran out
  await sql`update cb.leases set expires_at = now() - interval '2 hours'`;
  d = await down(sql);
  assert.ok(near(d.since, Date.now() - 7_200_000), d.since);
});

test('#6704 review: a board that has just started gives the supervisor time: 90 s to renew its lease, 10 minutes to run the first time', async () => {
  const { sql, sup } = await setup();
  await withSquad(sql);
  // a fresh deploy: no lease row yet, and no supervisor has had time to take one
  await booted(sql, '1 minute');
  assert.equal(await down(sql), null, 'never ran, board started a minute ago');
  await booted(sql, '9 minutes');
  assert.equal(await down(sql), null, 'never ran, board started 9 minutes ago');
  await booted(sql, '11 minutes');
  assert.deepEqual(await down(sql), { since: null, holder: null, projects: ['sv'] }, 'never ran, and the board has been up 11 minutes');
  // a board that was down past the lease: the supervisor renews within 90 s of its start
  await take(sup);
  await sql`update cb.leases set expires_at = now() - interval '5 minutes'`;
  await booted(sql, '30 seconds');
  assert.equal(await down(sql), null, 'the lease ran out while the board was down, 30 s after its start');
  await booted(sql, '2 minutes');
  assert.ok(near((await down(sql)).since, Date.now() - 300_000), 'two minutes after the start, and still no supervisor: down since the lease ran out');
  // a lease that runs out on a board that has been up a long time is said at once
  await booted(sql, '1 day');
  await sql`update cb.leases set expires_at = now() - interval '1 second'`;
  assert.ok(await down(sql), 'a long-up board: said at once');
});

test('#6704: only enabled projects with a squad count; a project named counts only itself', async () => {
  const { sql } = await setup();
  await withSquad(sql);
  assert.equal(await down(sql, 'plain'), null, 'the named project has no squad');
  assert.deepEqual((await down(sql, 'sv')).projects, ['sv']);
  await sql`update cb.projects set state = 'disabled' where slug = 'sv'`;
  assert.equal(await down(sql), null, 'a disabled project gets no work: nothing waits on the supervisor');
});

test('#6704: with an actor, only the owner and a lead of a project with a squad are told', async () => {
  const { sql } = await setup();
  await withSquad(sql);
  await bind(sql, 'orch@box', 'lead');
  await bind(sql, 'B1@box', 'builder');
  await bind(sql, 'L2@box', 'lead', 'plain');
  assert.deepEqual((await down(sql, null, 'orch@box'))?.projects, ['sv']);
  assert.deepEqual((await down(sql, null, 'ahmed'))?.projects, ['sv']);
  assert.equal(await down(sql, null, 'B1@box'), null, 'a builder is not told');
  assert.equal(await down(sql, null, 'L2@box'), null, 'the lead of a project with no squad is not told');
});

test('#6704: the digest says it once per outage, as urgent; a project without a squad never', async () => {
  const { sql, sup } = await setup();
  await withSquad(sql);
  await take(sup);
  await sql`update cb.leases set expires_at = now() - interval '20 minutes'`;
  const lines = async (p: string, sinceMin: number) =>
    (await sql`select cb.digest(${p}, now() - make_interval(mins => ${sinceMin})) as d`)[0].d as string[];
  const said = (l: string[]) => l.filter((x) => /^supervisor not running since \d\d:\d\dZ/.test(x));
  assert.equal(said(await lines('sv', 30)).length, 1, 'the outage began in this window');
  assert.match(said(await lines('sv', 30))[0]!, /no seat is started, restored or closed, no quota stop is told and a stopped runner is not restarted.*cb supervise/);
  assert.equal(said(await lines('sv', 10)).length, 1, 'not told yet, whatever the window: told once, by the tick');
  assert.equal(said(await lines('plain', 30)).length, 0);
  // the 60 s tick: the lead gets it, urgent (a relay never holds it)
  await bind(sql, 'orch@box', 'lead');
  await sql`insert into cb.settings (key, value) values ('digest:sv', ${sql.json({ at: new Date(Date.now() - 30 * 60_000).toISOString(), hash: '' })})`;
  await sql`select cb.digests_due()`;
  const [m] = await sql`select summary, data from cb.events where kind = 'message' and data ->> 'to' = 'orch@box'`;
  assert.match(m.summary, /supervisor not running since/);
  assert.equal(m.data.urgent, true);
  assert.equal(said(await lines('sv', 30)).length, 0, 'told: not again');
  await sql`update cb.settings set value = ${sql.json({ at: new Date(Date.now() - 30 * 60_000).toISOString(), hash: '' })} where key = 'digest:sv'`;
  await sql`select cb.digests_due()`;
  assert.equal((await sql`select 1 from cb.events where kind = 'message' and data ->> 'to' = 'orch@box'`).length, 1, 'one message for the outage');
});

// R4 on PR 465: a digest that ran inside the restart grace (or on a board that never had a supervisor, inside its first 10
// minutes) used up the window, and the outage, which began before it, was never told once the grace was over
// one 60 s tick, 30 minutes after the last digest: the digest's own hash stays, as it does on a real board (a duplicate body is not sent)
const tick = async (sql: any) => {
  await sql`insert into cb.settings (key, value) values ('digest:sv', ${sql.json({ at: new Date(Date.now() - 30 * 60_000).toISOString(), hash: '' })})
    on conflict (key) do update set value = jsonb_set(cb.settings.value, '{at}', to_jsonb(now() - interval '30 minutes'))`;
  await sql`select cb.digests_due()`;
};
const told = (sql: any) => sql`select summary, data from cb.events where kind = 'message' and data ->> 'to' = 'orch@box' order by id`;

test('#6704 review (R4): a digest inside the restart grace does not use the outage up: told once after it, urgent, not again', async () => {
  const { sql, sup } = await setup();
  await withSquad(sql);
  await bind(sql, 'orch@box', 'lead');
  await take(sup);
  await sql`update cb.leases set expires_at = date_trunc('minute', now()) - interval '1 hour' + interval '10 seconds'`;
  await booted(sql, '30 seconds');
  await tick(sql);
  assert.equal((await told(sql)).length, 0, 'inside the grace: nothing to say');
  await booted(sql, '3 minutes');
  await tick(sql);
  let m = await told(sql);
  assert.equal(m.length, 1, 'after the grace: told');
  assert.match(m[0].summary, /supervisor not running since \d\d:\d\dZ/);
  assert.equal(m[0].data.urgent, true);
  // a later outage is a new one, though its digest reads the same as the first (same minute, same holder): no tick in between, so the digest
  // hash the first one left is what the second is compared with. Its expiry is the first one's plus ten seconds, not a second rounding of now()
  const first = (await sql`select expires_at from cb.leases`)[0].expires_at as Date;
  await take(sup);
  await sql`update cb.leases set expires_at = ${first}::timestamptz + interval '10 seconds'`;
  await tick(sql);
  m = await told(sql);
  assert.equal(m.length, 2, 'the second outage is told too');
  assert.equal(m[1].summary, m[0].summary, 'and reads the same as the first');
  await tick(sql);
  assert.equal((await told(sql)).length, 2, 'not again');
});

test('#6704 review (R4): a board that never had a supervisor tells it once, after its first 10 minutes', async () => {
  const { sql } = await setup();
  await withSquad(sql);
  await bind(sql, 'orch@box', 'lead');
  await booted(sql, '5 minutes');
  await tick(sql);
  assert.equal((await told(sql)).length, 0, 'inside the first 10 minutes');
  await booted(sql, '11 minutes');
  await tick(sql);
  const m = await told(sql);
  assert.equal(m.length, 1);
  assert.ok(m[0].summary.includes('supervisor not running (it has never run on this board)'), m[0].summary);
  assert.match(m[0].summary, /\(cb supervise start\)/, m[0].summary);
  assert.equal(m[0].data.urgent, true);
  await tick(sql);
  assert.equal((await told(sql)).length, 1, 'not again');
});

test('#6704: the words: since when, how long, who ran last; never ran', () => {
  const now = Date.parse('2026-01-10T15:15:00Z');
  assert.equal(supervisorDownWords({ since: '2026-01-10T13:05:00Z', holder: 'box pid 7', projects: ['sv'] }, now),
    '⚠ supervisor not running since 13:05Z (2h 10m; last run: box pid 7): no seat is started, restored or closed, no quota stop is told and a stopped runner is not restarted for sv until Ahmed starts it (cb supervise start)');
  // #7032: the command in the warning is the one the CLI accepts. A bare `cb supervise` only prints the usage and exits 1.
  const page = help('pending');
  assert.match(page ?? '', /Ahmed starts it \(cb supervise start\)/);
  assert.match(supervisorDownWords({ since: '2026-01-09T23:00:00Z', holder: 'box pid 7', projects: ['sv', 'qa'] }, now), /since 01-09 23:00Z \(16h 15m;.*for sv, qa until/);
  assert.match(supervisorDownWords({ since: null, holder: null, projects: ['sv'] }, now), /^⚠ supervisor not running \(it has never run on this board\): no seat/);
});
