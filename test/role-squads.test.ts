// #6854 slice 3: a squad picks its roles from the library. cb.squad_set reads each role's scope, letter and capabilities
// (not its name); the supervisor's waiting counts and the seat keys follow the same. Every output the code on main reads
// keeps its shape: roles, repo_bound_roles and default_models in squad_options, the built-in keys of waiting and kept.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './cb-run.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));

const M = { mac: { herdr: 'macbook', repo: '/w/x', board: '/w/board' } };
const NOREPO = { mac: { herdr: 'macbook', board: '/w/board' } }; // with repos a machine names no repo folder
const base = (roles: any, extra: any = {}) => ({ machines: extra.repos ? NOREPO : M, roles: { lead: { count: 1, machine: 'mac' }, ...roles }, areas: [], ...extra });
async function setup() {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('sq')`;
  await sql`select cb.project_pipeline('sq', true, 'ahmed')`;
  await sql`insert into cb.roles (name, caps, scope, letter, model) values ('tester', '{qa}', 'project', 'T', 'sonnet'),
    ('boss', '{lead,merge,write}', 'single', null, 'opus'), ('steward', '{design,write}', 'area', 'S', null),
    ('maker', '{build,write}', 'repo', 'M', 'sonnet'), ('checker', '{review}', 'repo', 'C', null)`;
  return sql;
}
const set = (sql: any, squad: any) => sql`select cb.squad_set('sq', ${sql.json(squad)}, 'ahmed') as r`;

test('squad_set takes library roles and refuses a name not in the library', async () => {
  const sql = await setup();
  await set(sql, base({ tester: { count: 2, machine: 'mac' } }));
  const saved = (await sql`select cb.squad_get('sq') as s`)[0].s;
  assert.deepEqual(saved.roles.tester, { count: 2, model: 'sonnet', machine: 'mac' });
  await assert.rejects(() => set(sql, base({ wizard: { count: 1, machine: 'mac' } })), /unknown role wizard: one of lead, .*tester/);
});

test('scope rules: one lead-capable single role with count 1; area roles need areas; repo roles count per repo', async () => {
  const sql = await setup();
  // a custom lead in place of the built-in one
  await set(sql, { machines: M, roles: { boss: { count: 1, machine: 'mac' }, tester: { count: 1, machine: 'mac' } }, areas: [] });
  await assert.rejects(() => set(sql, base({ boss: { count: 1, machine: 'mac' } })), /one lead: (lead and boss|boss and lead) both lead/);
  await assert.rejects(() => set(sql, { machines: M, roles: { boss: { count: 2, machine: 'mac' } }, areas: [] }), /boss count must be 1/);
  await assert.rejects(() => set(sql, base({ steward: { machine: 'mac' } })), /steward needs areas/);
  await set(sql, base({ steward: { machine: 'mac' } }, { areas: ['claims'] }));
  await assert.rejects(() => set(sql, base({ steward: { count: 1, machine: 'mac' } }, { areas: ['claims'] })), /steward takes no count/);
});

test('a repo with a build-capable role needs a review-capable role there', async () => {
  const sql = await setup();
  const repos = { api: { home: true, paths: { mac: '/w/api' } }, web: { paths: { mac: '/w/web' } } };
  await assert.rejects(() => set(sql, base({ maker: { count: { api: 1, web: 1 }, machine: 'mac' }, checker: { count: { api: 1 }, machine: 'mac' } }, { repos })),
    /repo web has builders but no reviewers/);
  await set(sql, base({ maker: { count: { api: 1, web: 1 }, machine: 'mac' }, checker: { count: { api: 1, web: 1 }, machine: 'mac' } }, { repos }));
});

test('seat keys and expected models follow the role\'s scope', async () => {
  const sql = await setup();
  const repos = { api: { home: true, paths: { mac: '/w/api' } }, web: { paths: { mac: '/w/web' } } };
  await set(sql, base({ tester: { count: 2, machine: 'mac', seats: { '2': { model: 'opus' } } },
    maker: { count: { api: 1, web: 1 }, machine: 'mac', seats: { 'web:1': { model: 'opus' } } }, checker: { count: { api: 1, web: 1 }, machine: 'mac' },
    steward: { machine: 'mac', seats: { claims: { model: 'haiku' } } } }, { repos, areas: [{ name: 'claims', repo: 'api' }] }));
  const want = async (actor: string, role: string, area: string | null, repo: string | null) =>
    (await sql`select cb._seat_want('sq', ${actor}, ${role}, ${area}, ${repo}) as r`)[0].r;
  assert.deepEqual(await want('sq-T2@mac', 'tester', null, null), { seat: '2', agent: 'claude', model: 'opus', effort: null });
  assert.deepEqual(await want('sq-web-M1@mac', 'maker', null, 'web'), { seat: 'web:1', agent: 'claude', model: 'opus', effort: null });
  assert.deepEqual(await want('sq-S-claims@mac', 'steward', 'claims', 'api'), { seat: 'claims', agent: 'claude', model: 'haiku', effort: null });
  assert.equal((await sql`select cb._expected_model('sq', 'sq-T2@mac', 'tester', null, null, 'claude') as r`)[0].r, 'opus');
  assert.equal((await sql`select cb._expected_model('sq', 'sq-T1@mac', 'tester', null, null, 'claude') as r`)[0].r, 'sonnet');
});

test('a session name over 32 characters is refused with the role\'s own letter', async () => {
  const sql = await setup();
  const long = 'm'.repeat(28);
  await assert.rejects(() => set(sql, { machines: { [long]: { herdr: 'macbook', repo: '/w/x', board: '/w/b' } }, roles: { tester: { count: 1, machine: long } }, areas: [] }),
    /sq-T1@m+ is over herdr's 32 characters/);
});

test('squad_options keeps its keys and adds the library; role_library lists it', async () => {
  const sql = await setup();
  const o = (await sql`select cb.squad_options() as o`)[0].o;
  assert.deepEqual(o.roles, ['lead', 'architect', 'owner', 'builder', 'reviewer', 'qa', 'investigator']);
  assert.deepEqual(o.repo_bound_roles, ['builder', 'reviewer']);
  assert.equal(o.default_models.builder, 'sonnet');
  const tester = o.library.find((r: any) => r.name === 'tester');
  assert.deepEqual(tester, { name: 'tester', caps: ['qa'], scope: 'project', letter: 'T', model: 'sonnet', agent: null, builtin: false, squads: [] });
  assert.equal(o.library[0].name, 'lead');
  const lib = (await sql`select cb.role_library() as r`)[0].r;
  assert.deepEqual(lib, o.library);
});

test('supervise_state: built-in keys unchanged; a custom role waits on the work its capabilities take', async () => {
  const sql = await setup();
  await set(sql, base({ tester: { count: 1, machine: 'mac' }, builder: { count: 1, machine: 'mac' }, steward: { machine: 'mac' } },
    { areas: ['claims'], supervise: true }));
  const card = async (stage: string, labels: string[] = []) => {
    const [{ id }] = await sql`select cb.task_add(project => 'sq', title => 'c', type => 'bug', status => 'next', actor => 'orch@pc') as id`;
    await sql`update cb.tasks set stage = ${stage}, stage_since = now(), labels = ${labels} where id = ${id}`;
  };
  await card('qa'); await card('qa'); await card('build'); await card('design', ['claims']);
  const st = (await sql`select cb.supervise_state('sq') as r`)[0].r;
  assert.equal(st.waiting.qa, 2);
  assert.equal(st.waiting.builder.main, 1);
  assert.deepEqual(st.waiting.owner, { claims: 1 });
  assert.equal(st.waiting.tester, 2);
  assert.deepEqual(st.waiting.steward, { claims: 1 });
  assert.deepEqual(st.kept.tester, {});
  assert.equal(st.library.find((r: any) => r.name === 'tester').scope, 'project');
});

test('supervise_state: a custom area role that designs covers its areas, so the architect waits as for owners', async () => {
  const sql = await setup();
  await set(sql, base({ architect: { count: 1, machine: 'mac' }, steward: { machine: 'mac' } }, { areas: ['claims'], supervise: true }));
  const [{ id }] = await sql`select cb.task_add(project => 'sq', title => 'c', type => 'feature', status => 'next', actor => 'orch@pc') as id`;
  await sql`update cb.tasks set stage = 'design', stage_since = now(), labels = '{claims}' where id = ${id}`;
  const st = (await sql`select cb.supervise_state('sq') as r`)[0].r;
  assert.equal(st.waiting.architect, 0);
  assert.deepEqual(st.waiting.steward, { claims: 1 });
});
