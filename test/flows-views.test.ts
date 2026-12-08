// #7447 (#6857, second slice): a step under its own key gets a seat and is shown under its own name. The supervisor's demand
// (cb.supervise_state), the stall nudges (cb.stage_stalls_due), the digest and the stage words read the card's step from its
// project's flow: its capability (an approval: Ahmed), and its label. With the default flow nothing changes (supervise-state,
// squad-timers and squad-stages pin that); here, a saved flow whose six steps all have other keys.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, postgres, TEST_URL } from './helpers.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));

const step = (key: string, kind: string, cap: string | null, label = key, o: { not_by?: string[]; on_fail?: string | null } = {}) =>
  ({ key, label, kind, cap, optional_for: [], not_by: o.not_by ?? [], on_fail: o.on_fail ?? null });
const FLOW = [
  step('spec', 'page', 'design', 'Spec'),
  step('signoff', 'approve', null, 'Sign-off', { on_fail: 'spec' }),
  step('make', 'change', 'build', 'Make it'),
  step('check', 'verdict', 'review', 'Check', { not_by: ['make'], on_fail: 'make' }),
  step('ship', 'merge', 'merge', 'Ship'),
  step('verify', 'check', 'qa', 'Verify', { not_by: ['make'], on_fail: 'make' }),
];
const SQUAD = {
  machines: { macbook: { herdr: 'macbook', repo: '/Users/me/Work/x', board: '/Users/me/Work/claude-board' } },
  roles: { lead: { count: 1, model: 'opus', machine: 'macbook' }, architect: { count: 1, model: 'opus', machine: 'macbook' },
           builder: { count: 3, model: 'sonnet', machine: 'macbook' }, owner: { model: 'opus', machine: 'macbook' } },
  areas: ['claims'], supervise: true,
};
async function setup() {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('sv')`;
  await sql`select cb.project_pipeline('sv', true, 'ahmed')`;
  await sql`select cb.squad_set('sv', ${sql.json(SQUAD)}, 'ahmed')`;
  await sql`insert into cb.flows (project, version, steps, updated_by) values ('sv', 2, ${sql.json(FLOW as any)}, 'ahmed')`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values ('macbook', 'p1', 'sv-B1@macbook', 'sv', 'builder')`;
  const sup = postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: 'cb-supervisor/test' } }); clients.push(sup);
  return { sql, sup };
}
/** A card at a step, nobody holding it unless assignee says so. */
async function card(sql: any, stage: string, o: { labels?: string[]; assignee?: string; status?: string } = {}) {
  const [{ id }] = await sql`select cb.task_add(project => 'sv', title => 'c', type => 'feature', status => 'next', actor => 'orch@pc') as id`;
  await sql`update cb.tasks set stage = ${stage}, stage_since = now(), labels = ${o.labels ?? []}, assignee = ${o.assignee ?? null},
              status = ${o.status ?? 'next'} where id = ${id}`;
  return Number(id);
}

test('#7447: the supervisor counts a step under its own key as work for the seat its capability names; an approval for none', async () => {
  const { sql, sup } = await setup();
  for (const st of ['make', 'check', 'verify', 'signoff', 'ship']) await card(sql, st);
  await card(sql, 'spec', { labels: ['other'] }); // no squad area: the architect's at once
  await card(sql, 'spec', { labels: ['claims'] }); // the area owner's first
  const s = (await sup`select cb.supervise_state('sv') as r`)[0].r;
  assert.deepEqual(s.waiting, { builder: { main: 1 }, reviewer: { main: 1 }, qa: 1, investigator: 0, architect: 1, owner: { claims: 1 } });
});

test('#7447: a step under its own key is named by its label, and who takes it by its capability', async () => {
  const { sql } = await setup();
  const words = async (id: number) => {
    const [n] = await sql`select cb.next_step(${String(id)}) as r`;
    const [w] = await sql`select stage_words from cb.task_words(${id})`;
    const [b] = await sql`select cb.stage_words_for(${sql.json([['sv', (await sql`select stage from cb.tasks where id = ${id}`)[0].stage]])}) as r`;
    assert.equal(w.stage_words, n.r.stage_words, 'cb show says what cb pass says');
    assert.deepEqual(b.r, [n.r.stage_words], 'cb brief and cb mine say it too');
    return [n.r.stage_words, n.r.takes_it];
  };
  assert.deepEqual(await words(await card(sql, 'spec')), ['Spec', 'an owner or architect']);
  assert.deepEqual(await words(await card(sql, 'signoff', { status: 'review' })), ['Sign-off', 'Ahmed']);
  assert.deepEqual(await words(await card(sql, 'make')), ['Make it', 'a builder']);
  assert.deepEqual(await words(await card(sql, 'check')), ['Check', 'a reviewer']);
  assert.deepEqual(await words(await card(sql, 'ship')), ['Ship', 'the lead']);
  assert.deepEqual(await words(await card(sql, 'verify')), ['Verify', 'QA']);
  // the six built-in keys keep their words, whatever their label
  assert.equal((await sql`select cb._step_words('sv', 'build') as w`)[0].w, 'Building');
  assert.equal((await sql`select cb._step_words('sv', null) as w`)[0].w, 'Not staged');
});

test('#7447: the digest counts each step of the flow under its label, and names approval and merge work by kind', async () => {
  const { sql } = await setup();
  await card(sql, 'make'); await card(sql, 'make');
  await card(sql, 'signoff', { status: 'review' });
  const ship = await card(sql, 'ship');
  const lines: string[] = (await sql`select cb.digest('sv', now() - interval '1 day', false) as d`)[0].d;
  assert.equal(lines[0], 'Stages: Spec 0 · Sign-off 1 · Make it 2 · Check 0 · Ship 1 · Verify 0');
  const all = lines.join('\n');
  assert.match(all, /1 designs wait for Ahmed's approval/);
  assert.match(all, new RegExp(`#${ship} reviewed: merge it, then cb pass ${ship} "<what merged>" --commit <sha>`));
});

test('#7447: a quiet hold at a step under its own key is nudged under the step\'s label', async () => {
  const { sql } = await setup();
  await sql`update cb.sessions set last_seen = now() where actor = 'sv-B1@macbook'`;
  const id = await card(sql, 'make', { assignee: 'sv-B1@macbook', status: 'in_progress' });
  await sql`update cb.tasks set updated_at = now() - interval '40 minutes' where id = ${id}`;
  await sql`update cb.sessions set started_at = now() - interval '40 minutes'`;
  await sql`update cb.events set at = now() - interval '40 minutes' where not (data ? 'nudge')`;
  assert.equal((await sql`select cb.stage_stalls_due() as n`)[0].n, 1);
  const [m] = await sql`select summary from cb.events where task_id = ${id} and kind = 'message' and data ? 'stall'`;
  assert.match(m.summary, /has had no update for 0h 4\dm at Make it\./);
});

test('#7447: cb tick knows a merge step under its own key, so a merged PR there gets the lead\'s cb pass line', async () => {
  const { sql } = await setup();
  const ship = await card(sql, 'ship');
  const make = await card(sql, 'make');
  await sql`update cb.tasks set links = ${sql.json({ pr: 'https://github.com/o/r/pull/3' })} where id in (${ship}, ${make})`;
  const prs = (await sql`select cb.tick('sv') as t`)[0].t.prs;
  assert.deepEqual(prs.filter((r: any) => [ship, make].includes(Number(r.id))).map((r: any) => [Number(r.id), r.stage_kind]), [[ship, 'merge'], [make, 'change']]);
});
