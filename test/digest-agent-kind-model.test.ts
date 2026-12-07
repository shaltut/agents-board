// #6247: cb digest told the lead to "restart it with --model gpt-6.1-sol" for four Codex seats that already ran it. Their
// session rows held model 'codex': the agent's name, typed after --model by hand-started seats (cb iam W1@host p --model
// codex --agent codex). An agent name is not a model: cb.iam stores no model for it and says what to type, and group 10 of the digest
// (and the squad drift read) does not judge a row that already holds one.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { freshDb, runCb } from './cb-run.ts';
import { applySchema } from '../db/apply.ts';

let sql: Awaited<ReturnType<typeof freshDb>>;
after(async () => { await sql?.end(); });
const wrong = async () => ((await sql`select cb.digest('demo') as d`)[0]!.d as string[]).filter((l) => / the role runs /.test(l));
const bind = (pane: string, actor: string, model: string | null, agent = 'codex') =>
  sql`select cb.iam('dv', ${pane}, ${actor}, 'demo', 'builder', null, ${model}, null, ${agent})`;

test('a Codex seat whose row holds the agent name as its model is not told to restart; a really wrong model still is', async () => {
  sql = await freshDb();
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.project_pipeline('demo', true, 'ahmed')`;
  await sql`select cb.squad_set('demo', ${sql.json({
    machines: { dv: { herdr: 'dv', repo: '/srv/x', board: '/srv/board' } },
    roles: { lead: { count: 1, machine: 'dv' }, builder: { count: 2, agent: 'codex', model: 'gpt-6.1-sol', machine: 'dv' } },
  })}, 'ahmed')`;
  // rows as the live board holds them: written before cb.iam refused an agent name
  await sql`insert into cb.sessions (machine, pane, actor, project, role, model, agent) values
    ('dv', 'p1', 'W1@dv', 'demo', 'builder', 'codex', 'codex'), ('dv', 'p2', 'W2@dv', 'demo', 'builder', 'Codex', 'codex'),
    ('dv', 'p3', 'W3@dv', 'demo', 'builder', 'gpt-6.1-sol', 'codex'), ('dv', 'p4', 'W4@dv', 'demo', 'builder', 'gpt-5-old', 'codex')`;
  assert.deepEqual(await wrong(), ['W4@dv is a builder on gpt-5-old; the role runs gpt-6.1-sol: restart it with --model gpt-6.1-sol']);
});

test('cb.iam with an agent name as --model binds, stores no model, and a bind later heals a row that held one', async () => {
  for (const m of ['codex', 'Codex', ' claude ', 'opencode', 'opencode2', 'agy', 'pi', 'cursor']) {
    await bind('p9', 'W9@dv', m);
    const [row] = await sql`select model, agent from cb.sessions where actor = 'W9@dv'`;
    assert.equal(row!.model, null, `'${m}' is no model`);
  }
  await bind('p9', 'W9@dv', 'gpt-6.1-sol');
  await bind('p9', 'W9@dv', 'codex'); // an agent name never replaces a model the seat said
  assert.equal((await sql`select model from cb.sessions where actor = 'W9@dv'`)[0]!.model, 'gpt-6.1-sol');
  await bind('p9', 'W9@dv', null);
  assert.equal((await sql`select model from cb.sessions where actor = 'W9@dv'`)[0]!.model, 'gpt-6.1-sol', 'a bind with no model keeps the one it said');
  // a row written before: the same seat binding again clears the agent name instead of keeping it
  await sql`insert into cb.sessions (machine, pane, actor, project, role, model, agent) values ('dv', 'p8', 'W8@dv', 'demo', 'builder', 'codex', 'codex')`;
  await bind('p8', 'W8@dv', null);
  assert.equal((await sql`select model from cb.sessions where actor = 'W8@dv'`)[0]!.model, null);
});

test('cb iam --model codex says it stored no model and what to run, in one line; a real model says nothing extra', async () => {
  const noHerdr = `--import ${pathToFileURL(resolve('test/fixtures/no-herdr.mjs')).href}`;
  const env = { HERDR_PANE_ID: 'wD:p1', CB_MACHINE: 'dvbox', CB_ACTOR: '', CB_AGENT: '', CLAUDE_CODE_MESSAGING_SOCKET: '', NODE_OPTIONS: noHerdr };
  const r = runCb(['iam', 'W7@dvbox', 'demo', '--role', 'builder', '--model', 'codex'], env);
  assert.equal(r.code, 0, r.err);
  const note = r.out.split(/\r?\n/).filter((l) => /not the agent name/.test(l));
  assert.deepEqual(note, ['--model takes a model such as gpt-6.1-sol, not the agent name codex: stored no model; cb iam W7@dvbox --model <model> to set it']);
  assert.equal((await sql`select model from cb.sessions where actor = 'W7@dvbox'`)[0]!.model, null);
  const ok = runCb(['iam', 'W7@dvbox', 'demo', '--model', 'gpt-6.1-sol'], env);
  assert.equal(ok.code, 0, ok.err);
  assert.doesNotMatch(ok.out, /not the agent name/);
  assert.equal((await sql`select model from cb.sessions where actor = 'W7@dvbox'`)[0]!.model, 'gpt-6.1-sol');
});

test('the squad drift read (cb squad show) does not call a row holding an agent name different from its seat', async () => {
  const page = (await sql`select cb.squad_page('demo') as s`)[0]!.s as any;
  const byName = Object.fromEntries((page.seats as any[]).map((x) => [x.actor, x]));
  assert.equal(byName['W1@dv'].same, true, 'W1 holds an agent name, not another model');
  assert.equal(byName['W3@dv'].same, true);
  assert.equal(byName['W4@dv'].same, false, 'W4 holds a really other model');
});

// review (NO-GO at dae67eae): the rows already on the live board (W1-W4 hold codex) are never rewritten by cb.iam, and two more
// readers judge them (the supervisor's restart check, the squad page's started-on line). The schema clears them, once and again.
test('applying the schema again nulls an agent-name model, with any blanks around it, and leaves a real model alone', async () => {
  const old = [['W20@dv', 'codex'], ['W21@dv', ' Codex\t'], ['W22@dv', 'OPENCODE2\n'], ['W23@dv', 'pi'], ['W24@dv', 'gpt-6.1-sol'], ['W25@dv', 'codex-mini'], ['W26@dv', null]] as const;
  for (const [actor, model] of old)
    await sql`insert into cb.sessions (machine, pane, actor, project, role, model, agent) values ('dv', ${actor}, ${actor}, 'demo', 'builder', ${model}, 'codex')`;
  await applySchema(sql, resolve('db/schema.sql'));
  const now = Object.fromEntries((await sql`select actor, model from cb.sessions where actor like 'W2_@dv'`).map((r: any) => [r.actor, r.model]));
  assert.deepEqual(now, { 'W20@dv': null, 'W21@dv': null, 'W22@dv': null, 'W23@dv': null, 'W24@dv': 'gpt-6.1-sol', 'W25@dv': 'codex-mini', 'W26@dv': null });
  await applySchema(sql, resolve('db/schema.sql')); // and a second time changes nothing
  assert.equal((await sql`select model from cb.sessions where actor = 'W24@dv'`)[0]!.model, 'gpt-6.1-sol');
});
