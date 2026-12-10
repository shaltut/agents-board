// #6854 slice 1: roles are rows of a board-wide library (cb.roles) and the board checks what a role may do by its
// capabilities (cb._can), not by its name. The built-ins are rows with today's capabilities, so they behave as before;
// a role Ahmed defines works by its capabilities; an unknown role is refused; a role with none reads and reports.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './cb-run.ts';
import { postgres, TEST_URL } from './helpers.ts';
import { resolve } from 'node:path';
import { applySchema } from '../db/apply.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
// #7314: 'github' is the poller's own name: a fixture that writes as it uses a cb-github connection
let gh: any;
const github = () => (gh ??= (clients.push(postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: 'cb-github/test' } })), clients.at(-1)));

async function setup(pipeline = true) {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  if (pipeline) await sql`select cb.project_pipeline('demo', true, 'ahmed')`;
  return sql;
}
const can = async (sql: any, a: string, cap: string) => (await sql`select cb._can(${a}, ${cap}) as r`)[0].r;
const take = async (sql: any, actor: string) => (await sql`select * from cb.task_claim('demo', ${actor})`).map((r: any) => Number(r.id));
const addCard = async (sql: any, o: { type?: string } = {}) =>
  Number((await sql`select cb.task_add(project => 'demo', title => 'c', type => ${o.type ?? 'feature'}, status => 'next', actor => 'orch@pc') as id`)[0].id);
const toStage = (sql: any, id: number, st: string) => sql`select cb._stage_move(${id}, ${st}, null, 'x')`;
const seat = (sql: any, pane: string, actor: string, role: string | null) =>
  sql`insert into cb.sessions (machine, pane, actor, project, role) values ('mac', ${pane}, ${actor}, 'demo', ${role})`;

test('the built-ins are library rows with today\'s capabilities, scope, letter and default model', async () => {
  const sql = await setup(false);
  const rows = await sql`select name, caps, scope, letter, model from cb.roles order by name`;
  assert.deepEqual(rows.map((r: any) => ({ ...r })), [
    { name: 'architect', caps: ['design', 'steer', 'write', 'move', 'ask'], scope: 'project', letter: 'A', model: 'opus' },
    { name: 'builder', caps: ['build', 'write', 'move', 'ask'], scope: 'repo', letter: 'B', model: 'sonnet' },
    { name: 'investigator', caps: ['research', 'move', 'ask'], scope: 'project', letter: 'I', model: 'opus' },
    { name: 'lead', caps: ['lead', 'merge', 'write', 'move', 'ask'], scope: 'single', letter: null, model: 'opus' },
    { name: 'owner', caps: ['design', 'write', 'move', 'ask'], scope: 'area', letter: 'O', model: 'opus' },
    { name: 'qa', caps: ['qa', 'move', 'ask'], scope: 'project', letter: 'Q', model: 'sonnet' },
    { name: 'reviewer', caps: ['review', 'move', 'ask'], scope: 'repo', letter: 'R', model: 'opus' },
  ]);
  assert.equal((await sql`select cb._role_model('builder') as r`)[0].r, 'sonnet');
  assert.equal((await sql`select cb._role_model('lead') as r`)[0].r, 'opus');
});

test('_can reads the actor\'s role capabilities; orch@ with no role is the lead; no session or no role can nothing', async () => {
  const sql = await setup();
  await seat(sql, 'p1', 'B1@mac', 'builder'); await seat(sql, 'p2', 'R1@mac', 'reviewer');
  await sql`insert into cb.sessions (machine, pane, actor, project) values ('pc', 'p3', 'orch@pc', 'demo'), ('mac', 'p4', 'X1@mac', 'demo')`;
  assert.deepEqual([await can(sql, 'B1@mac', 'build'), await can(sql, 'B1@mac', 'write'), await can(sql, 'B1@mac', 'review')], [true, true, false]);
  assert.deepEqual([await can(sql, 'R1@mac', 'review'), await can(sql, 'R1@mac', 'write')], [true, false]);
  assert.deepEqual([await can(sql, 'orch@pc', 'lead'), await can(sql, 'orch@pc', 'merge')], [true, true]);
  assert.deepEqual([await can(sql, 'X1@mac', 'build'), await can(sql, 'nobody@mac', 'lead')], [false, false]);
});

test('iam takes a library role and refuses one that is not in the library', async () => {
  const sql = await setup(false);
  await sql`insert into cb.roles (name, caps, scope, letter) values ('tester', '{qa}', 'project', 'T')`;
  await sql`select cb.iam('mac', 'p1', 'T1@mac', 'demo', role => 'tester')`;
  assert.equal((await sql`select cb._role('T1@mac') as r`)[0].r, 'tester');
  await assert.rejects(() => sql`select cb.iam('mac', 'p2', 'Z1@mac', 'demo', role => 'boss')`, /unknown role "boss": one of .*tester/);
  await assert.rejects(() => sql`insert into cb.sessions (machine, pane, actor, role) values ('mac', 'p3', 'Z2@mac', 'boss')`, /foreign key|violates/);
});

test('a role Ahmed defines works by its capabilities: a qa-capable role takes and passes qa', async () => {
  const sql = await setup();
  await sql`insert into cb.roles (name, caps, scope, letter) values ('tester', '{qa,move}', 'project', 'T')`;
  await seat(sql, 'p1', 'T1@mac', 'tester');
  const qa = await addCard(sql); await toStage(sql, qa, 'qa');
  const build = await addCard(sql); await toStage(sql, build, 'build');
  assert.deepEqual(await take(sql, 'T1@mac'), [qa]);
  assert.deepEqual(await take(sql, 'T1@mac'), []);
  assert.equal((await sql`select cb.stage_pass(${qa}::text, 'checked', '{}'::jsonb, 'T1@mac') as r`)[0].r, 'done');
});

test('a lead-capable role Ahmed defines leads its project', async () => {
  const sql = await setup();
  await sql`insert into cb.roles (name, caps, scope) values ('boss', '{lead,merge}', 'single')`;
  await seat(sql, 'p1', 'Boss@pc', 'boss');
  assert.equal((await sql`select cb._is_lead('Boss@pc', 'demo') as r`)[0].r, true);
  const merge = await addCard(sql); await toStage(sql, merge, 'merge');
  assert.deepEqual(await take(sql, 'Boss@pc'), [merge]);
});

test('a role with no capabilities reads and reports: it takes no card that is not assigned to it, with or without stages', async () => {
  const sql = await setup();
  await sql`insert into cb.roles (name, caps, scope, letter) values ('watcher', '{}', 'project', 'W')`;
  await seat(sql, 'p1', 'W1@mac', 'watcher');
  const plain = Number((await github()`select cb.task_add(project => 'demo', title => 'pr', type => 'feature', status => 'next', actor => 'github') as id`)[0].id);
  for (const st of ['design', 'build', 'review', 'merge', 'qa']) { const id = await addCard(sql); await toStage(sql, id, st); }
  await addCard(sql, { type: 'research' });
  assert.deepEqual(await take(sql, 'W1@mac'), []);
  await sql`select cb.project_pipeline('demo', false, 'ahmed')`;
  assert.deepEqual(await take(sql, 'W1@mac'), []);
  await sql`update cb.tasks set assignee = 'W1@mac' where id = ${plain}`;
  assert.deepEqual(await take(sql, 'W1@mac'), [plain]);
});

test('built-ins are editable: a builder without the build capability takes no build card', async () => {
  const sql = await setup();
  await seat(sql, 'p1', 'B1@mac', 'builder');
  const build = await addCard(sql); await toStage(sql, build, 'build');
  await sql`update cb.roles set caps = '{write}' where name = 'builder'`;
  assert.deepEqual(await take(sql, 'B1@mac'), []);
  await sql`update cb.roles set caps = '{build,write}' where name = 'builder'`;
  assert.deepEqual(await take(sql, 'B1@mac'), [build]);
});

test('role texts: a library role takes a text, gets the common rules without one, and an unknown role is refused', async () => {
  const sql = await setup(false);
  await sql`insert into cb.roles (name, caps, scope, letter) values ('tester', '{qa}', 'project', 'T')`;
  const text = async (r: string) => (await sql`select cb.role_text(${r}) as t`)[0].t as string;
  const common = (await sql`select body from cb.role_texts where role = '_common'`)[0].body as string;
  assert.ok((await text('tester')).startsWith(common), 'the rules every role follows come first');
  assert.match(await text('tester'), /# tester\n\nThis role has no text of its own yet/);
  await sql`select cb.role_text_set('tester', '# Tester\n\nYou test.', 'ahmed')`;
  assert.match(await text('tester'), /# Tester\n\nYou test\.$/);
  await assert.rejects(() => sql`select cb.role_text_set('boss', 'x', 'ahmed')`, /unknown role boss: one of lead, .*tester/);
  await assert.rejects(() => sql`select cb.role_text('boss')`, /unknown role boss: one of lead, .*tester/);
});

test('after a rollback put the old role check back, the next schema apply drops it again (PR 490 review)', async () => {
  const sql = await setup(false);
  // what an older schema run adds back (its cb._ensure_check of sessions_role_check), with the foreign key still there
  await sql`alter table cb.sessions add constraint sessions_role_check check (role is null or role in ('lead','architect','owner','builder','reviewer','qa','investigator'))`;
  await applySchema(sql, resolve('db/schema.sql'));
  assert.equal((await sql`select count(*)::int n from pg_constraint where conname = 'sessions_role_check'`)[0].n, 0);
  assert.equal((await sql`select count(*)::int n from pg_constraint where conname = 'sessions_role_fk'`)[0].n, 1);
  await sql`insert into cb.roles (name, caps, scope, letter) values ('tester', '{qa}', 'project', 'T')`;
  await sql`select cb.iam('mac', 'p1', 'T1@mac', 'demo', role => 'tester')`;
  assert.equal((await sql`select cb._role('T1@mac') as r`)[0].r, 'tester');
});

test('a capability word outside the list is refused', async () => {
  const sql = await setup(false);
  await assert.rejects(() => sql`insert into cb.roles (name, caps, scope) values ('odd', '{fly}', 'project')`, /check|capabilit/);
  await assert.rejects(() => sql`insert into cb.roles (name, caps, scope) values ('odd', '{}', 'galaxy')`, /check|scope/);
});

test('#6874: upgrade edited built-ins once and preserve later removals', async () => {
  const sql = await setup(false);
  await sql`update cb.roles set caps = array_remove(array_remove(caps, 'move'), 'ask')`;
  await sql`update cb.roles set caps = '{research}' where name = 'builder'`;
  await sql`insert into cb.roles (name) values ('watcher')`;
  await sql`alter table cb.roles drop constraint roles_caps_check`;
  await applySchema(sql, resolve('db/schema.sql'));
  const caps = async (name: string) => (await sql`select caps from cb.roles where name = ${name}`)[0].caps;
  assert.deepEqual(await caps('builder'), ['research', 'move', 'ask']);
  assert.deepEqual(await caps('watcher'), []);
  await sql`update cb.roles set caps = '{research}' where name = 'builder'`;
  await applySchema(sql, resolve('db/schema.sql'));
  assert.deepEqual(await caps('builder'), ['research']);
});
