// #4744: in a project without pipeline stages nothing hands a reviewer a review card, so cb next, cb start, cb pass,
// cb fail and the reviewer's role text all say how a review reaches it there: the lead hands out the pull request.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, runCb } from './cb-run.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
async function db() {
  const s = await freshDb(); clients.push(s);
  await s`select cb.ensure_project('demo')`;
  await s`insert into cb.sessions (machine, pane, actor, project, agent, role) values
    ('pc', 'p1', 'B1@pc', 'demo', 'claude', 'builder'),
    ('pc', 'p2', 'P1@pc', 'demo', 'claude', null),
    ('pc', 'p3', 'R1@pc', 'demo', 'claude', 'reviewer'),
    ('pc', 'p4', 'Q1@pc', 'demo', 'claude', 'qa'),
    ('pc', 'p5', 'I1@pc', 'demo', 'claude', 'investigator')`;
  return s;
}
const inReview = async (sql: any) => {
  const id = Number((await sql`select cb.task_add(project => 'demo', title => 'built', status => 'in_progress', assignee => 'B1@pc')`)[0].task_add);
  await sql`select cb.task_move(${String(id)}, 'review', 'PR up', 'B1@pc')`;
  return id;
};
const cb = (args: string[], actor: string, env: Record<string, string> = {}) => {
  const r = runCb(args, { CB_ACTOR: actor, ...env });
  return { status: r.code, stdout: r.out, stderr: r.err };
};
// #6176: what a builder (any role but reviewer) is told by cb pass and cb fail there: a card with a pull request stays in
// review until the PR merges; cb done only then, or at once when there is no code. Never "finish it with cb done" alone.
const BUILDER_WORDS = (id: number) => new RegExp(`pipeline is off for demo: a card with a pull request stays in review until the PR merges.*`
  + `cb move ${id} review.*cb tell the lead the PR and its head sha.*cb done ${id} only once the PR is merged, or now if the card has no code`);
const WORDS = /demo has no pipeline stages.*the lead hands you pull requests \(cb tell\).*cb log <card>.*PR comment.*tell the builder.*Never cb done/;

test('cb next tells a reviewer in a project without stages how review reaches it, and claims nothing', async () => {
  const sql = await db();
  const id = await inReview(sql);
  const r = cb(['next', 'demo'], 'R1@pc');
  assert.match(r.stdout.trim(), WORDS, r.stderr);
  assert.equal(JSON.parse(cb(['next', 'demo', '--json'], 'R1@pc').stdout), null);
  const [t] = await sql`select status, assignee from cb.tasks where id = ${id}`;
  assert.deepEqual([t.status, t.assignee], ['review', 'B1@pc'], 'the card stays its builder\'s');
});

test('a builder there, and a reviewer in a project with stages, still read "nothing to claim"', async () => {
  const sql = await db();
  assert.equal(cb(['next', 'demo'], 'B1@pc').stdout.trim(), 'nothing to claim');
  await sql`select cb.project_pipeline('demo', true, 'ahmed')`;
  assert.equal(cb(['next', 'demo'], 'R1@pc').stdout.trim(), 'nothing to claim');
});

test('a reviewer there with a Next card of its own still claims it', async () => {
  const sql = await db();
  await sql`select cb.task_add(project => 'demo', title => 'read PR 9', status => 'next', assignee => 'R1@pc')`;
  assert.match(cb(['next', 'demo'], 'R1@pc').stdout, /read PR 9/);
});

test('cb start tells a reviewer with an empty queue the same, not to register work', async () => {
  await db();
  const r = cb(['start'], '', { HERDR_PANE_ID: 'p3', CB_MACHINE: 'pc' });
  assert.match(r.stdout, WORDS, r.stderr);
  assert.doesNotMatch(r.stdout, /nothing queued for you/);
});

test('cb pass and cb fail send a reviewer there to the card log and the PR, never to cb done', async () => {
  const sql = await db();
  const id = await inReview(sql);
  for (const verb of ['pass', 'fail']) {
    const r = cb([verb, String(id), 'GO at abc'], 'R1@pc');
    assert.notEqual(r.status, 0, verb);
    assert.match(r.stderr, WORDS, verb);
    assert.doesNotMatch(r.stderr, /finish it with cb done/, verb);
    const b = cb([verb, String(id), 'x'], 'B1@pc');
    assert.match(b.stderr, BUILDER_WORDS(id), `${verb} for a builder`);
    assert.doesNotMatch(b.stderr, /finish it with cb done/, `${verb} for a builder never says to close the card alone`);
  }
});

test('the reviewer role text says what to do in a project without stages', async () => {
  const sql = await db();
  const [{ t }] = await sql`select cb.role_text('reviewer') as t`;
  assert.match(t, /no stages.*the lead hands you PRs.*cb log.*PR comment.*Never `cb done`/is);
  // #4749: the lead merges from the reviewer's word, so a GO there goes to the lead too; in that bullet, not only in the
  // pipeline rule further down ("the lead only if the PR comment failed")
  const bullet = t.split('\n').find((line: string) => line.startsWith('- A project with no stages'));
  assert.match(bullet!, /On a GO.*tell the lead too.*PR.*full head sha.*merge/);
});

test('#4972: without stages, reviewer, qa and investigator never claim unassigned Next cards; builders and role-less seats still do', async () => {
  const sql = await db();
  const c1 = Number((await sql`select cb.task_add(project => 'demo', title => 'unassigned chore', type => 'chore', status => 'next')`)[0].task_add);
  const c2 = Number((await sql`select cb.task_add(project => 'demo', title => 'unassigned research', type => 'research', status => 'next')`)[0].task_add);

  for (const who of ['R1@pc', 'Q1@pc', 'I1@pc']) {
    const [{ ok }] = await sql`select cb._claimable(t, ${who}) as ok from cb.tasks t where t.id = ${c1}`;
    assert.strictEqual(ok, false, `cb._claimable must be false (not null) for ${who}`);
  }

  const r = cb(['next', 'demo'], 'R1@pc');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout.trim(), WORDS);
  assert.match(r.stdout.trim(), /builders take unassigned Next cards/);
  assert.equal(JSON.parse(cb(['next', 'demo', '--json'], 'R1@pc').stdout), null);
  const rStart = cb(['start'], '', { HERDR_PANE_ID: 'p3', CB_MACHINE: 'pc' });
  assert.match(rStart.stdout, WORDS, rStart.stderr);
  assert.doesNotMatch(rStart.stdout, /unassigned chore/);

  for (const [actor, role, pane] of [['Q1@pc', 'qa', 'p4'], ['I1@pc', 'investigator', 'p5']] as const) {
    const out = cb(['next', 'demo'], actor);
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout.trim(), new RegExp(`demo has no pipeline stages.*builders take unassigned Next cards.*${role}`));
    assert.equal(JSON.parse(cb(['next', 'demo', '--json'], actor).stdout), null);
    const st = cb(['start'], '', { HERDR_PANE_ID: pane, CB_MACHINE: 'pc' });
    assert.match(st.stdout, /builders take unassigned Next cards/, st.stderr);
    assert.doesNotMatch(st.stdout, /unassigned chore/);
  }

  // neither unassigned card was touched
  const rows = await sql`select id, status, assignee from cb.tasks where id in (${c1}, ${c2}) order by id`;
  assert.deepEqual(rows.map((x: any) => [Number(x.id), x.status, x.assignee]), [[c1, 'next', null], [c2, 'next', null]]);

  // builder and role-less seats still claim unassigned Next cards
  assert.match(cb(['next', 'demo'], 'B1@pc').stdout, /unassigned chore/);
  assert.match(cb(['next', 'demo'], 'P1@pc').stdout, /unassigned research/);
});

test('#4972: without stages, reviewer, qa and investigator skip unassigned P1 cards and still claim their own assigned Next cards', async () => {
  const sql = await db();
  const top = Number((await sql`select cb.task_add(project => 'demo', title => 'top unassigned build', priority => 'P1', status => 'next')`)[0].task_add);
  for (const [actor, title] of [['R1@pc', 'my review task'], ['Q1@pc', 'my qa task'], ['I1@pc', 'my investigation']] as const) {
    await sql`select cb.task_add(project => 'demo', title => ${title}, priority => 'P2', status => 'next', assignee => ${actor})`;
    const r = cb(['next', 'demo'], actor);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(title), `claimed assigned card for ${actor}`);
  }
  const [still] = await sql`select status, assignee from cb.tasks where id = ${top}`;
  assert.deepEqual([still.status, still.assignee], ['next', null], 'higher-priority unassigned card stays in Next');
});

test('#4972: without stages, qa and investigator still get the normal pipeline-off message on cb pass/fail', async () => {
  const sql = await db();
  const id = await inReview(sql);
  for (const actor of ['Q1@pc', 'I1@pc']) {
    const r = cb(['pass', String(id), 'done'], actor);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, BUILDER_WORDS(id));
    assert.doesNotMatch(r.stderr, /finish it with cb done/);
  }
});
