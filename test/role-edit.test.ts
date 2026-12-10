// #6854 slice 4: Ahmed edits the role library from his dashboard (cb.role_set, cb.role_drop). A role a live seat holds or
// a saved squad lists cannot be dropped (its seats would lose their rights; the supervisor could not plan that squad); its
// scope and letter stay while a squad lists it (the squad's seat names and counts hang off them). Old session rows that
// still name a dropped role are cleared, as the foreign key would otherwise refuse the drop for good (PR 490 review).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { postgres, TEST_URL } from './helpers.ts';
import { freshDb } from './cb-run.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));

async function setup() {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('rq')`;
  return sql;
}
const roleSet = (sql: any, o: any) => sql`select cb.role_set(${o.name}, ${o.caps ?? []}::text[], ${o.scope ?? 'project'}, ${o.letter ?? null}, ${o.model ?? null}, ${o.agent ?? null}, 'ahmed') as r`;
const lib = async (sql: any) => (await sql`select cb.role_library() as r`)[0].r as any[];

test('role_set adds a role and edits it; the library shows it; an event records each change', async () => {
  const sql = await setup();
  const [{ r }] = await roleSet(sql, { name: 'tester', caps: ['qa'], letter: 'T', model: 'sonnet' });
  assert.equal(r.changed, true);
  assert.deepEqual((await lib(sql)).find((x) => x.name === 'tester'), { name: 'tester', caps: ['qa'], scope: 'project', letter: 'T', model: 'sonnet', agent: null, builtin: false, squads: [] });
  await roleSet(sql, { name: 'tester', caps: ['qa', 'write'], letter: 'T', model: 'sonnet' });
  assert.deepEqual((await lib(sql)).find((x) => x.name === 'tester').caps, ['qa', 'write']);
  assert.equal((await roleSet(sql, { name: 'tester', caps: ['qa', 'write'], letter: 'T', model: 'sonnet' }))[0].r.changed, false);
  assert.equal((await sql`select count(*)::int n from cb.events where summary like 'role % set' and data->>'role' = 'tester'`)[0].n, 2);
});

test('role_set: built-ins are editable, capabilities included; bad input is refused in words', async () => {
  const sql = await setup();
  await roleSet(sql, { name: 'reviewer', caps: ['review', 'qa'], scope: 'repo', letter: 'R', model: 'opus' });
  assert.deepEqual((await lib(sql)).find((x) => x.name === 'reviewer'), { name: 'reviewer', caps: ['review', 'qa'], scope: 'repo', letter: 'R', model: 'opus', agent: null, builtin: true, squads: [] });
  await assert.rejects(() => roleSet(sql, { name: 'Bad Name' }), /role name/);
  await assert.rejects(() => roleSet(sql, { name: 'odd', caps: ['fly'], letter: 'Z' }), /unknown capability fly/);
  await assert.rejects(() => roleSet(sql, { name: 'odd', scope: 'galaxy', letter: 'Z' }), /scope/);
  await assert.rejects(() => roleSet(sql, { name: 'odd', letter: 'B' }), /letter B is builder's/);
  await assert.rejects(() => roleSet(sql, { name: 'odd' }), /needs a seat letter/);
  await assert.rejects(() => roleSet(sql, { name: 'boss', caps: ['lead'], scope: 'project', letter: 'X' }), /leads, so its scope is single/);
  await roleSet(sql, { name: 'boss', caps: ['lead', 'merge'], scope: 'single' });
});

test('only the dashboard edits the library', async () => {
  await setup();
  const seat = postgres(TEST_URL, { onnotice: () => {} }); clients.push(seat);
  await assert.rejects(() => seat`select cb.role_set('tester', '{qa}'::text[], 'project', 'T', null, 'B1@m')`, /only Ahmed can do this, on the Roles page/);
  await assert.rejects(() => seat`select cb.role_drop('qa', 'B1@m')`, /only Ahmed can do this, on the Roles page/);
});

test('role_drop: refused while a live seat holds the role or a squad lists it; old rows are cleared; built-ins stay', async () => {
  const sql = await setup();
  await roleSet(sql, { name: 'tester', caps: ['qa'], letter: 'T' });
  await sql`select cb.role_text_set('tester', '# Tester', 'ahmed')`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role, last_seen) values ('m', 'p1', 'T1@m', 'rq', 'tester', now())`;
  await assert.rejects(() => sql`select cb.role_drop('tester', 'ahmed')`, /T1@m holds tester/);
  await sql`update cb.sessions set last_seen = now() - interval '3 days' where actor = 'T1@m'`;
  await sql`select cb.squad_set('rq', ${sql.json({ machines: { m: { herdr: null, repo: '/w/x', board: '/w/b' } }, roles: { tester: { count: 1, machine: 'm' } }, areas: [] })}, 'ahmed')`;
  await assert.rejects(() => sql`select cb.role_drop('tester', 'ahmed')`, /the squad of rq lists tester/);
  await assert.rejects(() => roleSet(sql, { name: 'tester', caps: ['qa'], scope: 'repo', letter: 'T' }), /the squad of rq lists tester: its scope and letter stay/);
  await sql`update cb.projects set squad = null where slug = 'rq'`;
  await sql`select cb.role_drop('tester', 'ahmed')`;
  assert.equal((await lib(sql)).some((x) => x.name === 'tester'), false);
  assert.equal((await sql`select role from cb.sessions where actor = 'T1@m'`)[0].role, null);
  assert.equal((await sql`select count(*)::int n from cb.role_texts where role = 'tester'`)[0].n, 0);
  await assert.rejects(() => sql`select cb.role_drop('qa', 'ahmed')`, /qa is a built-in role: edit it instead/);
  await assert.rejects(() => sql`select cb.role_drop('nope', 'ahmed')`, /unknown role nope/);
});

test('cb roles lists the library, an added role marked and a role with none read-and-report', async () => {
  const sql = await setup();
  await roleSet(sql, { name: 'watcher', caps: [], letter: 'W' });
  await roleSet(sql, { name: 'coder', caps: ['build'], scope: 'repo', letter: 'C', agent: 'codex', model: 'gpt-x' });
  const { runCb } = await import('./cb-run.ts');
  const r = runCb(['roles'], { CB_ACTOR: 'B1@m' });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^lead  lead,merge,write,move,ask  scope single  model opus$/m);
  assert.match(r.out, /^watcher \(added\)  none: reads and reports  scope project  letter W  model opus$/m);
  assert.match(r.out, /^coder \(added\)  build  scope repo  letter C  agent codex  model gpt-x$/m);
  const j = JSON.parse(runCb(['roles', '--json'], { CB_ACTOR: 'B1@m' }).out);
  assert.equal(j.find((x: any) => x.name === 'builder').scope, 'repo');
});

test('role_library names the projects whose squad lists each role (the Roles page shows where a role is used)', async () => {
  const sql = await setup();
  await roleSet(sql, { name: 'tester', caps: ['qa'], letter: 'T' });
  await sql`select cb.squad_set('rq', ${sql.json({ machines: { m: { herdr: null, repo: '/w/x', board: '/w/b' } }, roles: { lead: { count: 1, machine: 'm' }, tester: { count: 1, machine: 'm' } }, areas: [] })}, 'ahmed')`;
  const l = await lib(sql);
  assert.deepEqual(l.find((x) => x.name === 'tester').squads, ['rq']);
  assert.deepEqual(l.find((x) => x.name === 'builder').squads, []);
});

test('role_set refuses a capability change that breaks the rules of a saved squad listing the role, naming the squad', async () => {
  const sql = await setup();
  const squad = (s: any) => sql`select cb.squad_set('rq', ${sql.json(s)}, 'ahmed')`;
  // a second lead: a single-scope role in a squad that has a lead may not take the lead capability
  await roleSet(sql, { name: 'scribe', caps: ['write'], scope: 'single', letter: 'S' });
  await squad({ machines: { m: { herdr: null, repo: '/w/x', board: '/w/b' } }, roles: { lead: { count: 1, machine: 'm' }, scribe: { count: 1, machine: 'm' } }, areas: [] });
  await assert.rejects(() => roleSet(sql, { name: 'scribe', caps: ['lead', 'write'], scope: 'single', letter: 'S' }), /the squad of rq would have two leads: lead and scribe/);
  // the only review role of a repo with a build role may not lose review
  const repos = { api: { home: true, paths: { m: '/w/api' } } };
  await roleSet(sql, { name: 'checker', caps: ['review'], scope: 'repo', letter: 'K' });
  await squad({ machines: { m: { herdr: null, board: '/w/b' } }, repos, roles: { lead: { count: 1, machine: 'm' }, builder: { count: { api: 1 }, machine: 'm' }, checker: { count: { api: 1 }, machine: 'm' } }, areas: [] });
  await assert.rejects(() => roleSet(sql, { name: 'checker', caps: ['qa'], scope: 'repo', letter: 'K' }), /the squad of rq: repo api would have builders but no reviewers/);
  assert.deepEqual((await lib(sql)).find((x) => x.name === 'checker').caps, ['review'], 'the refused change is not saved');
  await roleSet(sql, { name: 'checker', caps: ['review', 'qa'], scope: 'repo', letter: 'K' }); // keeping review is fine
});

test('a role\'s agent: one the board can start, with a model for it; a squad that names no agent for the role runs it', async () => {
  const sql = await setup();
  await assert.rejects(() => roleSet(sql, { name: 'tester', caps: ['qa'], letter: 'T', agent: 'unknown' }), /role tester agent "unknown": the board starts/);
  await assert.rejects(() => roleSet(sql, { name: 'tester', caps: ['qa'], letter: 'T', agent: 'cursor' }), /role tester model for cursor must be a Grok model id/);
  await assert.rejects(() => roleSet(sql, { name: 'tester', caps: ['qa'], letter: 'T', agent: 'codex' }), /role tester model/);
  await assert.rejects(() => roleSet(sql, { name: 'tester', caps: ['qa'], letter: 'T', model: 'gpt-x' }), /role tester model must be opus, sonnet, haiku or fable/);
  await roleSet(sql, { name: 'tester', caps: ['qa'], letter: 'T', agent: 'codex', model: 'gpt-x' });
  assert.equal((await lib(sql)).find((x) => x.name === 'tester').agent, 'codex');
  const M = { m: { herdr: null, repo: '/w/x', board: '/w/b' } };
  await sql`select cb.squad_set('rq', ${sql.json({ machines: M, roles: { lead: { count: 1, machine: 'm' }, tester: { count: 1, machine: 'm' } }, areas: [] })}, 'ahmed')`;
  let [{ squad }] = await sql`select squad from cb.projects where slug = 'rq'`;
  assert.deepEqual([squad.roles.tester.agent, squad.roles.tester.model], ['codex', 'gpt-x'], 'the library agent and its model are saved with the squad');
  // squad up launches it with that agent
  const { wantList, launchFor } = await import('../cli/squad-up.ts');
  const { setLibrary, BUILTIN_LIBRARY } = await import('../cli/roles.ts');
  setLibrary(await lib(sql));
  try {
    const w = wantList('rq', squad).find((x) => x.role === 'tester')!;
    assert.equal(launchFor('rq', squad, w).env.CB_AGENT, 'codex');
  } finally { setLibrary(BUILTIN_LIBRARY); }
  // a squad that names claude for it keeps claude
  await sql`select cb.squad_set('rq', ${sql.json({ machines: M, roles: { lead: { count: 1, machine: 'm' }, tester: { count: 1, machine: 'm', agent: 'claude', model: 'sonnet' } }, areas: [] })}, 'ahmed')`;
  [{ squad }] = await sql`select squad from cb.projects where slug = 'rq'`;
  assert.deepEqual([squad.roles.tester.agent ?? 'claude', squad.roles.tester.model], ['claude', 'sonnet']);
});

test('role_drop keeps the dropped row and its role text in the event', async () => {
  const sql = await setup();
  await roleSet(sql, { name: 'tester', caps: ['qa'], letter: 'T' });
  await sql`select cb.role_text_set('tester', 'Test what was built.', 'ahmed')`;
  await sql`select cb.role_drop('tester', 'ahmed')`;
  const [{ data }] = await sql`select data from cb.events where summary = 'role tester dropped'`;
  assert.equal(data.text, 'Test what was built.');
  assert.deepEqual([data.before.caps, data.before.letter], [['qa'], 'T']);
});

test('role_history: a role\'s sets and drop from the events, newest first, each with who, when and the row before', async () => {
  const sql = await setup();
  await roleSet(sql, { name: 'tester', caps: ['qa'], letter: 'T' });
  await roleSet(sql, { name: 'tester', caps: ['qa', 'write'], letter: 'T' });
  await roleSet(sql, { name: 'other', caps: [], letter: 'X' });
  const [{ h }] = await sql`select cb.role_history('tester') as h`;
  assert.deepEqual(h.map((e: any) => [e.summary, e.actor]), [['role tester set', 'ahmed'], ['role tester set', 'ahmed']]);
  assert.deepEqual(h[0].before.caps, ['qa']);
  assert.deepEqual(h[0].after.caps, ['qa', 'write']);
  assert.equal(h[1].before, null);
  assert.ok(h[0].at);
  await sql`select cb.role_drop('tester', 'ahmed')`;
  assert.equal((await sql`select cb.role_history('tester') as h`)[0].h[0].summary, 'role tester dropped');
  assert.deepEqual((await sql`select cb.role_history('nope') as h`)[0].h, []);
});

test('a role\'s default model follows its agent: squad_options and a seat that inherits it read the library pair', async () => {
  const sql = await setup();
  await roleSet(sql, { name: 'qa', caps: ['qa'], letter: 'Q', agent: 'codex', model: 'gpt-x' });
  const [{ o }] = await sql`select cb.squad_options() as o`;
  assert.equal(o.default_models.qa, 'gpt-x');
  const [{ c, b, q }] = await sql`select cb._role_model('builder', 'codex') c, cb._role_model('builder') b, cb._role_model('qa') q`;
  assert.deepEqual([c, b, q], [null, 'sonnet', 'opus'], 'another agent has no default; claude for a codex role is opus');
  // a seat override that names only a fallback inherits the role's codex agent and model: a fallback to that same pair is refused
  const M = { m: { herdr: null, repo: '/w/x', board: '/w/b' } };
  await assert.rejects(() => sql`select cb.squad_set('rq', ${sql.json({ machines: M, roles: { lead: { count: 1, machine: 'm' },
    qa: { count: 1, machine: 'm', seats: { 1: { fallback: [{ agent: 'codex', model: 'gpt-x' }] } } } }, areas: [] })}, 'ahmed')`, /is the same as its own agent and model/);
});

test('a squad that names claude for a role whose library agent is another keeps claude when saved again unchanged', async () => {
  const sql = await setup();
  await roleSet(sql, { name: 'tester', caps: ['qa'], letter: 'T', agent: 'codex', model: 'gpt-x' });
  const M = { m: { herdr: null, repo: '/w/x', board: '/w/b' } };
  await sql`select cb.squad_set('rq', ${sql.json({ machines: M, roles: { lead: { count: 1, machine: 'm' }, tester: { count: 1, machine: 'm', agent: 'claude', model: 'sonnet' } }, areas: [] })}, 'ahmed')`;
  const [{ squad }] = await sql`select squad from cb.projects where slug = 'rq'`;
  assert.equal(squad.roles.tester.agent, 'claude', 'saved explicitly: the library would put codex back');
  const { version: _v, ...doc } = squad;
  await sql`select cb.squad_set('rq', ${sql.json(doc)}, 'ahmed')`;
  const [{ squad: again }] = await sql`select squad from cb.projects where slug = 'rq'`;
  assert.deepEqual([again.roles.tester.agent, again.roles.tester.model], ['claude', 'sonnet']);
  // a claude library role still saves no agent key
  await roleSet(sql, { name: 'tester', caps: ['qa'], letter: 'T' });
  await sql`select cb.squad_set('rq', ${sql.json(doc)}, 'ahmed')`;
  assert.equal((await sql`select squad from cb.projects where slug = 'rq'`)[0].squad.roles.tester.agent, undefined);
});
