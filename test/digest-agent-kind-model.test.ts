// #6247: cb digest told the lead to "restart it with --model gpt-6.1-sol" for four Codex seats that already ran it. Their
// session rows held model 'codex': the agent's name, typed after --model by hand-started seats (cb iam W1@host p --model
// codex --agent codex). An agent name is not a model: cb.iam refuses it and says what to type, and group 10 of the digest
// (and the squad drift read) does not judge a row that already holds one.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './cb-run.ts';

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

test('cb.iam refuses an agent name after --model, saying to give the model and --agent; a model and no model pass', async () => {
  for (const m of ['codex', 'Codex', ' claude ', 'opencode', 'opencode2', 'agy', 'pi']) {
    await assert.rejects(bind('p9', 'W9@dv', m), (e: any) => {
      assert.match(e.message, new RegExp(`--model takes a model id, and ${m.trim()} is an agent`, 'i'));
      assert.match(e.message, new RegExp(`--agent ${m.trim().toLowerCase()}`), 'names the flag that says the agent');
      return true;
    }, m);
  }
  assert.deepEqual((await sql`select actor from cb.sessions where actor = 'W9@dv'`).length, 0, 'nothing was bound');
  await bind('p9', 'W9@dv', 'gpt-6.1-sol');
  await bind('p9', 'W9@dv', null);
  const [row] = await sql`select model from cb.sessions where actor = 'W9@dv'`;
  assert.equal(row!.model, 'gpt-6.1-sol', 'a bind with no model keeps the one it said');
});

test('the squad drift read (cb squad show) does not call a row holding an agent name different from its seat', async () => {
  const page = (await sql`select cb.squad_page('demo') as s`)[0]!.s as any;
  const byName = Object.fromEntries((page.seats as any[]).map((x) => [x.actor, x]));
  assert.equal(byName['W1@dv'].same, true, 'W1 holds an agent name, not another model');
  assert.equal(byName['W3@dv'].same, true);
  assert.equal(byName['W4@dv'].same, false, 'W4 holds a really other model');
});
