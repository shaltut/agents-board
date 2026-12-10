import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, runCb } from './cb-run.ts';
import { postgres, TEST_URL } from './helpers.ts';
import { wantList } from '../cli/squad-up.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
// #7314: 'github' is the poller's own name: only a cb-github connection may write as it
let gh: any;
const github = () => (gh ??= (clients.push(postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: 'cb-github/test' } })), clients.at(-1)));

// demo has the pipeline on; B1 builds (live), card 1 is staged at build and held in progress by B1
async function setup(o: { type?: string } = {}) {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.project_pipeline('demo', true, 'ahmed')`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values ('mac','p2','B1@mac','demo','builder'), ('pc','p4','orch@pc','demo',null)`;
  await sql`select cb.task_add(project => 'demo', title => 'Fix the thing', type => ${o.type ?? 'bug'}, stage => ${o.type === 'research' ? null : 'build'}, why => 'small', actor => 'orch@pc')`;
  await sql`update cb.tasks set status = 'in_progress', assignee = 'B1@mac' where id = 1`;
  const age = (mins: number) => sql`update cb.tasks set updated_at = now() - ${mins + ' minutes'}::interval where id = 1`
    .then(() => sql`update cb.sessions set started_at = now() - ${mins + ' minutes'}::interval where actor = 'B1@mac'`)
    .then(() => sql`update cb.events set at = now() - ${mins + ' minutes'}::interval where (task_id = 1 or actor = 'B1@mac') and not (data ? 'nudge')`);
  const nudges = async () => (await sql`select data ->> 'to' as to_, summary from cb.events where data ? 'stall' and kind = 'message' order by id`) as any[];
  const due = async () => (await sql`select cb.stage_stalls_due() as n`)[0].n;
  return { sql, age, nudges, due };
}

test('a quiet card is nudged at 30 minutes and freed at 90 if nobody answers', async () => {
  const { sql, age, nudges, due } = await setup();
  await age(20);
  assert.equal(await due(), 0);
  await age(31);
  assert.equal(await due(), 1);
  let m = await nudges();
  assert.equal(m.length, 1);
  assert.equal(m[0].to_, 'B1@mac');
  assert.match(m[0].summary, /#1 "Fix the thing" has had no update for 0h 31m at Building\. Say where it stands \(cb log 1 "\.\.\."\) or it goes back to the queue in an hour\./);
  assert.equal(await due(), 0, 'one nudge only');
  await age(91);
  await sql`update cb.stage_nudges set nudged_at = now() - interval '60 minutes'`;
  assert.equal(await due(), 2, 'a note to the holder and the release');
  const [t] = await sql`select status, assignee, stage from cb.tasks where id = 1`;
  assert.deepEqual({ ...t }, { status: 'next', assignee: null, stage: 'build' });
  assert.equal((await sql`select count(*)::int n from cb.events where task_id = 1 and summary like 'freed from B1@mac: %'`)[0].n, 1);
  assert.equal((await sql`select count(*)::int n from cb.events where task_id = 1 and kind = 'message' and summary like '#1 went back to the queue: %' and data ->> 'to' = 'B1@mac'`)[0].n, 1);
  // #3221 review M2: taken off its holder, so its relay never holds it (urgent); still a nudge, so no card activity
  assert.equal((await sql`select count(*)::int n from cb.events where summary like '#1 went back to the queue: %' and data ->> 'urgent' = 'true' and data ? 'nudge'`)[0].n, 1);
  assert.equal((await sql`select count(*)::int n from cb.stage_nudges`)[0].n, 0);
});

test('work elsewhere is not quiet', async () => {
  const { sql, age, due } = await setup();
  await age(31);
  assert.equal(await due(), 1);
  await sql`select cb.task_add(project => 'demo', title => 'other', actor => 'B1@mac')`; // holder acts on another card
  await age(91);
  await sql`update cb.events set at = now() - interval '50 minutes' where actor = 'B1@mac' and task_id = 2`;
  await sql`update cb.stage_nudges set nudged_at = now() - interval '45 minutes'`;
  assert.equal(await due(), 0);
  assert.equal((await sql`select assignee from cb.tasks where id = 1`)[0].assignee, 'B1@mac');
});

test('a session that is down keeps its cards (Q2324)', async () => {
  const { sql, age, nudges, due } = await setup();
  await sql`update cb.sessions set last_seen = now() - interval '3 hours' where actor = 'B1@mac'`;
  await age(180);
  assert.equal(await due(), 0);
  assert.equal((await nudges()).length, 0);
  await sql`update cb.tasks set status = 'next' where id = 1`; // a hold
  await age(180);
  assert.equal(await due(), 0);
  assert.equal((await sql`select assignee from cb.tasks where id = 1`)[0].assignee, 'B1@mac');
});

test('a hold whose live holder is quiet for 90 minutes is released', async () => {
  const { sql, age, due } = await setup();
  await sql`update cb.tasks set status = 'next' where id = 1`;
  await age(89);
  assert.equal(await due(), 0);
  await age(91);
  assert.equal(await due(), 2, 'the release and its message');
  const [t] = await sql`select status, assignee from cb.tasks where id = 1`;
  assert.deepEqual({ ...t }, { status: 'next', assignee: null });
});

test('a released card goes to the head of Next', async () => {
  const { sql, age, due } = await setup();
  await sql`select cb.task_add(project => 'demo', title => 'queued', status => 'next', actor => 'orch@pc')`;
  const [{ r }] = await sql`select rank as r from cb.tasks where id = 2`;
  await age(91);
  await sql`insert into cb.stage_nudges (task_id, nudged_at) values (1, now() - interval '60 minutes')`;
  await due();
  assert.ok(Number((await sql`select rank from cb.tasks where id = 1`)[0].rank) < Number(r));
});

test('approval, investigation and non-pipeline cards are never touched', async () => {
  const { sql, age, nudges, due } = await setup({ type: 'research' });
  await age(180);
  assert.equal(await due(), 0);
  assert.equal((await nudges()).length, 0);
  assert.equal((await sql`select assignee from cb.tasks where id = 1`)[0].assignee, 'B1@mac');
  // a card waiting at approval, held by its designer
  await sql`select cb.task_add(project => 'demo', title => 'wait', type => 'bug', stage => 'build', why => 'small', actor => 'orch@pc')`;
  await sql`select cb._stage_move(2, 'approval', 'B1@mac', 'design done')`;
  await sql`update cb.tasks set updated_at = now() - interval '5 hours' where id = 2`;
  // a card in a project without the pipeline
  await sql`select cb.ensure_project('old')`;
  await sql`select cb.task_add(project => 'old', title => 'plain', status => 'in_progress', assignee => 'B1@mac', actor => 'B1@mac')`;
  await sql`update cb.tasks set updated_at = now() - interval '5 hours' where id = 3`;
  await sql`update cb.events set at = now() - interval '5 hours'`;
  assert.equal(await due(), 0);
});

test('nudge rows of cards that left the pipeline are cleaned up', async () => {
  const { sql, due } = await setup();
  await sql`insert into cb.stage_nudges (task_id, nudged_at) values (1, now())`;
  await sql`update cb.tasks set stage = null where id = 1`;
  await due();
  assert.equal((await sql`select count(*)::int n from cb.stage_nudges`)[0].n, 0);
});

test('a restored session keeps its cards: nudged once, never freed a minute later', async () => {
  const { sql, age, due } = await setup();
  await sql`update cb.sessions set last_seen = now() - interval '3 hours' where actor = 'B1@mac'`;
  await age(180);
  assert.equal(await due(), 0);
  await sql`update cb.sessions set last_seen = now(), started_at = now() where actor = 'B1@mac'`; // Ahmed restores it
  assert.equal(await due(), 0, 'a fresh session is not quiet');
  assert.equal(await due(), 0);
  assert.equal((await sql`select assignee from cb.tasks where id = 1`)[0].assignee, 'B1@mac');
  // a nudge sent under 60 minutes ago is not followed by a release, however quiet the card was
  await age(180);
  await sql`update cb.sessions set started_at = now() - interval '3 hours'`;
  assert.equal(await due(), 1);
  assert.equal(await due(), 0);
  assert.equal((await sql`select assignee from cb.tasks where id = 1`)[0].assignee, 'B1@mac');
});

// ---- the lead's digest (Task 9) ----
async function digestSetup() {
  const { sql } = await setup();
  const add = async (title: string, o: any = {}) => Number((await (o.actor === 'github' ? github() : sql)`select cb.task_add(project => 'demo', title => ${title}, type => ${o.type ?? null}, actor => ${o.actor ?? 'orch@pc'}) as id`)[0].id);
  await sql`update cb.sessions set model = 'opus' where actor = 'B1@mac'`;
  const merge = await add('to merge'); await sql`update cb.tasks set stage = 'merge', status = 'next' where id = ${merge}`;
  const appr = await add('to approve'); await sql`update cb.tasks set stage = 'approval', status = 'review', stage_since = now() - interval '3 hours' where id = ${appr}`;
  const plain = await add('unstaged', { actor: 'github' });
  const freed = await add('freed one'); await sql`update cb.tasks set stage = 'build', status = 'next' where id = ${freed}`;
  await sql`insert into cb.events (actor, project, task_id, kind, summary, data) values ('board','demo',${freed},'note','freed from B1@mac: held for 1h 40m with no activity','{"stall":true}')`;
  await sql`insert into cb.events (actor, project, task_id, kind, summary, data) values ('orch@pc','demo',1,'note','small work, skipped design: tiny','{"small":true}')`;
  const design = await add('held at design'); await sql`update cb.tasks set status = 'next', assignee = 'B1@mac' where id = ${design}`;
  const research = await add('look into it', { type: 'research' }); await sql`update cb.tasks set status = 'next' where id in (${research}, ${plain})`;
  const tagged = await add('needs an owner'); await sql`update cb.tasks set labels = array['billing'] where id = ${tagged}`;
  const rebound = await add('re-bound'); await sql`update cb.tasks set stage = 'build', status = 'next', assignee = 'W1@mac' where id = ${rebound}`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values ('mac','p9','W9@mac','demo','builder')`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role, last_seen) values ('mac','p7','B2@mac','demo','builder', now() - interval '3 hours')`;
  const gone = await add('on a down session'); await sql`update cb.tasks set stage = 'build', status = 'in_progress', assignee = 'B2@mac' where id = ${gone}`;
  return { sql, merge, appr, plain, freed, design, research, rebound, gone, tagged };
}

test('the digest names what needs the lead, each with its command', async () => {
  const { sql, merge, appr, plain, freed, design, research, rebound, gone, tagged } = await digestSetup();
  // the question answered is this one, by its id: a card set to approval with its status review opens its own approval question
  // (cb.tasks_open_approval, #6857 5b-1), so Q1 is no longer the first question asked here
  const [{ q }] = await sql`select cb.ask(project => 'demo', body => 'Which one?', actor => 'orch@pc') as q`;
  await sql`select cb.answer(${String(q)}, 'this one')`;
  const lines: string[] = (await sql`select cb.digest('demo') as d`)[0].d;
  assert.ok(lines.length <= 20);
  assert.match(lines[0], /^Stages: design 2 · waiting for Ahmed 1 · build \d · review 0 · merge 1 · QA on dev 0$/);
  const has = (re: RegExp) => assert.ok(lines.some((l) => re.test(l)), `${re}\n${lines.join('\n')}`);
  has(new RegExp(`^#${freed} freed from B1@mac \\(held for 1h 40m with no activity\\): cb session B1@mac$`));
  has(/^1 designs wait for Ahmed's approval, oldest 3h \(#\d+\)/);
  has(new RegExp(`^#${merge} reviewed: merge it, then cb pass ${merge} "<what merged>" --commit <sha>$`));
  has(new RegExp(`^Q${q} answered for orch@pc \\(.*\\): cb pending$`));
  has(new RegExp(`^#${tagged} has no area owner \\(tags: billing\\): an architect takes it after 15 min, or cb tag ${tagged} <area>`));
  has(/small work, skipped design: tiny: cb show 1$/);
  has(new RegExp(`^#${plain} is not staged: cb edit ${plain} --assignee <session>$`));
  has(new RegExp(`^W1@mac is down and holds #${rebound}: restore it, or cb edit ${rebound} --assignee <session>$`));
  has(new RegExp(`^B2@mac is down and holds #${gone}: `));
  has(/^B1@mac is a builder on opus; the role runs sonnet: restart it with --model sonnet$/);
  has(new RegExp(`^nobody can take: #${design} \\(held by B1@mac, a builder, at Design\\), #${research} \\(research, no investigator\\), #${tagged} \\(Design, no live session can take it\\)$`));
  assert.equal((await sql`select count(*)::int n from cb.tasks where id = ${appr} and assignee is not null`)[0].n, 0, 'the digest frees nothing');
  assert.equal((await sql`select count(*)::int n from cb.events where task_id is not null and (data ->> 'digest') = 'true'`)[0].n, 0, 'and writes nothing on cards');
});

test('P0 cards come first, behind the stage line', async () => {
  const { sql, plain } = await digestSetup();
  await sql`update cb.tasks set priority = 'P0' where id = ${plain}`;
  const lines: string[] = (await sql`select cb.digest('demo') as d`)[0].d;
  assert.match(lines[1], new RegExp(`^#${plain} is P0: "unstaged": cb show ${plain}$`));
  assert.match(lines[2], new RegExp(`^#${plain} is not staged`));
});

test('digests go every 15 minutes, at once on a P0, and never empty', async () => {
  const { sql } = await digestSetup();
  const due = async () => (await sql`select cb.digests_due() as n`)[0].n;
  const sent = async () => (await sql`select data ->> 'to' as to_, summary from cb.events where data ? 'digest' and kind = 'message' and actor = 'board' order by id`) as any[];
  assert.equal(await due(), 1);
  const m = await sent();
  assert.equal(m.length, 1);
  assert.equal(m[0].to_, 'orch@pc');
  assert.match(m[0].summary, /^Digest for demo:\nStages: design 2/);
  assert.equal(await due(), 0, 'again at once: nothing');
  const [{ id: later }] = await github()`select cb.task_add(project => 'demo', title => 'turns hot', actor => 'github') as id`; // made before the next digest
  await github()`select cb.task_add(project => 'demo', title => 'on fire', priority => 'P0', actor => 'github')`;
  assert.equal(await due(), 1, 'a new P0 goes out at once');
  // #3221: the lead's relay may hold a routine digest up to 10 minutes; one with a new P0 is marked urgent, never held
  assert.deepEqual((await sql`select data ->> 'urgent' as u from cb.events where data ? 'digest' order by id`).map((r: any) => r.u), [null, 'true']);
  // #3221 review: a card made before the last digest and raised to P0 since is a new P0 too: at once, named, urgent
  assert.equal(await due(), 0, 'nothing new: nothing at once');
  await sql`select cb.task_update(${String(later)}, ${sql.json({ priority: 'P0' })}, 'orch@pc')`;
  assert.equal(await due(), 1, 'raised to P0: at once');
  const raised = (await sent()).at(-1)!;
  assert.match(raised.summary, new RegExp(`^#${later} is P0: "turns hot": cb show ${later}$`, 'm'));
  assert.equal((await sql`select data ->> 'urgent' as u from cb.events where data ? 'digest' order by id desc limit 1`)[0].u, 'true');
  // quiet: clear every reason to speak, age the last digest 16 minutes
  await sql`update cb.tasks set status = 'cancelled'`;
  await sql`delete from cb.sessions where actor in ('W9@mac', 'B2@mac')`;
  await sql`update cb.sessions set model = 'sonnet'`;
  await sql`update cb.questions set status = 'delivered'`;
  await sql`delete from cb.events where data ? 'small' or data ? 'stall'`;
  await sql`update cb.settings set value = jsonb_build_object('at', now() - interval '16 minutes') where key = 'digest:demo'`;
  const before = (await sent()).length;
  assert.equal(await due(), 0);
  assert.equal((await sent()).length, before, 'only the stage line: nothing to say');
  const [{ at }] = await sql`select (value ->> 'at')::timestamptz > now() - interval '1 minute' as at from cb.settings where key = 'digest:demo'`;
  assert.equal(at, true, 'and the time is still recorded');
});

for (const pipeline of [true, false]) test(`#6986: one daily line per parked card with pipeline=${pipeline}`, async () => {
  const { sql } = await setup();
  await sql`select cb.project_pipeline('demo', ${pipeline}, 'ahmed')`;
  for (let i = 0; i < 7; i++) {
    const [{ id }] = await sql`select cb.task_add(project => 'demo', title => ${'Parked ' + i}, actor => 'orch@pc') as id`;
    await sql`select cb.task_move(${String(id)}, 'blocked', ${'Waiting for decision ' + i}, 'orch@pc')`;
  }
  await sql`select cb.task_move('1', 'blocked', 'Held by B1', 'orch@pc')`;
  await sql`select cb.task_move('2', 'blocked', 'Revised wait', 'orch@pc')`;
  await sql`select cb.task_block('3', '1', 'orch@pc')`;
  await sql`select cb.ask(project => 'demo', body => 'Which release?', blocking => true, task_id => '4', actor => 'orch@pc')`;
  const lines = async (last: string | null, utc: string) =>
    (await sql`select cb._parked_digest('demo', ${last}::text::date, ${utc}::text::timestamp) as lines`)[0].lines;
  assert.equal(await lines(null, '2026-12-08 07:59'), null);
  const morning = await lines(null, '2026-12-08 08:00');
  assert.equal(morning.split('\n').length, 7);
  assert.match(morning, /#2 .*Revised wait/);
  assert.match(morning, /#3 .*waits on #1/);
  assert.match(morning, /#4 .*Q\d+: Which release\?/);
  assert.doesNotMatch(morning, /Held by B1|Waiting for decision 0/);
  assert.equal(await lines('2026-12-08', '2026-12-08 12:00'), null);
  assert.equal(await lines('2026-12-08', '2026-12-09 08:00'), morning);
  await sql`select cb.digests_due()`;
  await sql`update cb.settings set value = value || jsonb_build_object('at', now() - interval '16 minutes') where key = 'digest:demo'`;
  await sql`select cb.digests_due()`;
  const [{ count, due }] = await sql`select count(*) filter (where summary like '%Revised wait%')::int as count,
    (now() at time zone 'UTC')::time >= time '08:00' as due from cb.events where data ? 'digest' and data ->> 'to' = 'orch@pc'`;
  assert.equal(count, due ? 1 : 0);
  if (!pipeline) {
    const [{ ordinary }] = await sql`select count(*)::int as ordinary from cb.events where data ? 'digest' and summary like '%Stages:%'`;
    assert.equal(ordinary, 0);
  }
});

test('no project sends the lead per-event answer copies; pipeline projects also skip the other copies (#5935)', async () => {
  const { sql, age } = await setup();
  await sql`select cb.ensure_project('old')`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values ('pc','p5','orch@pc2','old',null), ('mac','p6','W2@mac','old',null)`;
  const q = async (proj: string, who: string) => Number((await sql`select cb.ask(project => ${proj}, body => 'ok?', actor => ${who}) as id`)[0].id);
  const dq = await q('demo', 'B1@mac'), oq = await q('old', 'W2@mac');
  await sql`select cb.answer(${String(dq)}, 'yes')`; await sql`select cb.answer(${String(oq)}, 'yes')`;
  const box = async (m: string, p: string) => (await sql`select cb.inbox(${m}, ${p}, 0) as i`)[0].i;
  assert.equal('answer_copies' in await box('pc', 'p4'), false, 'pipeline: no copy');
  assert.equal('answer_copies' in await box('pc', 'p5'), false, 'plain project: no copy either');
  // a pinged staged card asks its holder only
  await age(120);
  await sql`select cb.task_ping_set('1', true, 'ahmed')`;
  assert.equal((await sql`select cb.pings_due() as n`)[0].n, 1);
  assert.deepEqual((await sql`select data ->> 'to' as t from cb.events where kind = 'message' and data ? 'nudge' and summary like 'Card #1 %'`).map((r: any) => r.t), ['B1@mac']);
  // a freed blocked card is not copied to the lead either
  await sql`select cb.task_add(project => 'demo', title => 'blocker', actor => 'orch@pc')`;
  await sql`select cb.task_add(project => 'demo', title => 'waits', status => 'backlog', actor => 'orch@pc')`;
  await sql`select cb.task_block('3', '2', 'orch@pc')`;
  await sql`select cb.task_move('2', 'cancelled', null, 'orch@pc')`;
  assert.equal((await sql`select count(*)::int n from cb.events where kind = 'message' and summary like 'unblocked: #3%'`)[0].n, 0);
});

test('a new P0 in a quiet project is sent at once, and named', async () => {
  const { sql } = await setup();
  const due = async () => (await sql`select cb.digests_due() as n`)[0].n;
  await sql`delete from cb.events where data ? 'small'`;
  assert.equal(await due(), 0, 'quiet: only the stage line');
  await github()`select cb.task_add(project => 'demo', title => 'on fire', priority => 'P0', actor => 'github')`;
  assert.equal(await due(), 1);
  const [m] = await sql`select summary from cb.events where data ? 'digest' and kind = 'message' order by id desc limit 1`;
  assert.match(m.summary, /#2 is P0: "on fire": cb show 2/);
});

test('each group is capped at 5 lines and never buries a later group', async () => {
  const { sql } = await setup();
  for (let i = 0; i < 8; i++) await github()`select cb.task_add(project => 'demo', title => ${'plain ' + i}, status => 'next', actor => 'github')`;
  await sql`update cb.sessions set model = 'opus' where actor = 'B1@mac'`;
  const lines: string[] = (await sql`select cb.digest('demo') as d`)[0].d;
  assert.equal(lines.filter((l) => /is not staged/.test(l)).length, 5);
  assert.equal(lines.filter((l) => /\+3 more/.test(l)).length, 1);
  assert.ok(lines.some((l) => /B1@mac is a builder on opus/.test(l)), lines.join('\n'));
  // many P0 lines: total cap with a closing line
  for (let i = 0; i < 5; i++) await github()`select cb.task_add(project => 'demo', title => 'x', priority => 'P0', status => 'next', actor => 'github')`;
  for (let i = 0; i < 5; i++) await sql`select cb.task_add(project => 'demo', title => 'm', actor => 'orch@pc')`;
  await sql`update cb.tasks set stage = 'merge', status = 'next' where title = 'm'`;
  for (let i = 0; i < 5; i++) await sql`select cb.task_add(project => 'demo', title => 'd', actor => 'orch@pc')`;
  await sql`update cb.tasks set labels = array['billing'] where title = 'd'`;
  const all: string[] = (await sql`select cb.digest('demo') as d`)[0].d;
  assert.ok(all.length <= 20);
  assert.match(all.at(-1)!, /^\+\d+ more: cb digest demo --all$/);
});

test('an identical digest is not repeated, a changed one is', async () => {
  const { sql } = await digestSetup();
  const due = async () => (await sql`select cb.digests_due() as n`)[0].n;
  const age = () => sql`update cb.settings set value = value || jsonb_build_object('at', now() - interval '16 minutes') where key = 'digest:demo'`;
  assert.equal(await due(), 1);
  await age();
  assert.equal(await due(), 0, 'same body 16 minutes later: nothing');
  // #3221: a session the supervisor could not keep up makes the digest urgent (the lead's relay never holds it)
  await age();
  await sql`insert into cb.events (actor, project, kind, summary, data) values ('supervisor', 'demo', 'supervisor', 'down again', ${sql.json({ what: 'down_again', session: 'B7@mac' })})`;
  assert.equal(await due(), 1);
  assert.equal((await sql`select data ->> 'urgent' as u from cb.events where data ? 'digest' order by id desc limit 1`)[0].u, 'true');
  assert.equal((await sql`select data ->> 'urgent' as u from cb.events where data ? 'digest' order by id limit 1`)[0].u, null, 'a routine digest is not');
  await age();
  await github()`select cb.task_add(project => 'demo', title => 'another', status => 'next', actor => 'github')`;
  assert.equal(await due(), 1, 'a changed body goes out');
});

test('#6986: a parked list accompanies an ordinary digest only when that digest is due', async () => {
  const { sql } = await setup();
  await sql`select cb.task_add(project => 'demo', title => 'Ready for review', actor => 'orch@pc')`;
  await sql`update cb.tasks set stage = 'merge', status = 'next' where id = 2`;
  await sql`select cb.task_add(project => 'demo', title => 'Parked item', actor => 'orch@pc')`;
  await sql`select cb.task_move('3', 'blocked', 'Need a release date', 'orch@pc')`;
  const send = async () => (await sql`select cb.digests_due() as n`)[0].n;
  const latest = async () => (await sql`select summary from cb.events where data ? 'digest' order by id desc limit 1`)[0].summary;
  const nextMorning = async () => sql`update cb.settings set value = (value - 'parked_day') ||
    jsonb_build_object('at', now() - interval '16 minutes') where key = 'digest:demo'`;
  assert.equal(await send(), 1);
  assert.match(await latest(), /#2 reviewed/);
  const [{ morning }] = await sql`select (now() at time zone 'UTC')::time >= time '08:00' as morning`;
  await nextMorning();
  assert.equal(await send(), morning ? 1 : 0);
  if (morning) {
    assert.match(await latest(), /Need a release date/);
    assert.doesNotMatch(await latest(), /#2 reviewed/);
  }
  await sql`select cb.task_add(project => 'demo', title => 'Another reviewed card', actor => 'orch@pc')`;
  await sql`update cb.tasks set stage = 'merge', status = 'next' where id = 4`;
  await nextMorning();
  assert.equal(await send(), 1);
  assert.match(await latest(), /#4 reviewed/);
  if (morning) assert.match(await latest(), /Need a release date/);
});

test('an unheld review card whose only live reviewer built it is named; a down holder of a blocked card too', async () => {
  const { sql } = await setup();
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values ('mac','p8','R1@mac','demo','reviewer')`;
  await sql`select cb.task_add(project => 'demo', title => 'to review', actor => 'orch@pc')`;
  await sql`update cb.tasks set stage = 'review', status = 'next', crew = '{"build":"R1@mac"}' where id = 2`;
  await sql`select cb.task_add(project => 'demo', title => 'blocked one', actor => 'orch@pc')`;
  await sql`update cb.tasks set stage = 'build', status = 'blocked', assignee = 'W7@mac' where id = 3`;
  const lines: string[] = (await sql`select cb.digest('demo') as d`)[0].d;
  assert.ok(lines.some((l) => /^nobody can take: #2 \(In review, no live session can take it\)/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /^W7@mac is down and holds #3:/.test(l)), lines.join('\n'));
});

// #4379 with #4341: a new Claude in the holder's pane resets the pane's row, so the name has no session row: a
// re-bound pane, down, whatever it wrote to the board minutes ago
test('a holder whose pane a new session took (another session id) is down, not relay down (#4379)', async () => {
  const { sql } = await setup();
  await sql`update cb.sessions set last_seen = now() - interval '20 minutes', session_id = 'S1' where actor = 'B1@mac'`;
  await sql`insert into cb.events (actor, project, task_id, kind, summary, at) values ('B1@mac', 'demo', 1, 'note', 'working', now() - interval '5 minutes')`;
  const holder = async () => ((await sql`select cb.digest('demo') as d`)[0].d as string[]).filter((l) => l.includes('B1@mac'));
  assert.deepEqual(await holder(), [`B1@mac's relay is down, but the session last wrote to the board 5m ago; it holds #1: have it run cb relay --restart (a cb tell to it waits for its relay)`]);
  await sql`select cb.inbox('mac', 'p2', 0, 'S2')`;
  assert.deepEqual(await holder(), ['B1@mac is down and holds #1: restore it, or cb edit 1 --assignee <session>']);
});

test('a holder whose relay is down but who still writes to the board is not called down (#4341)', async () => {
  const { sql } = await setup();
  await sql`update cb.sessions set last_seen = now() - interval '20 minutes' where actor = 'B1@mac'`;
  await sql`insert into cb.events (actor, project, task_id, kind, summary, at) values ('B1@mac', 'demo', 1, 'note', 'working', now() - interval '5 minutes')`;
  let lines: string[] = (await sql`select cb.digest('demo') as d`)[0].d;
  assert.ok(lines.includes(`B1@mac's relay is down, but the session last wrote to the board 5m ago; it holds #1: have it run cb relay --restart (a cb tell to it waits for its relay)`), lines.join('\n'));
  assert.ok(!lines.some((l) => /B1@mac is down/.test(l)), lines.join('\n'));
  // nothing from it for 30 minutes: down, as before
  await sql`update cb.events set at = now() - interval '31 minutes' where actor = 'B1@mac'`;
  lines = (await sql`select cb.digest('demo') as d`)[0].d;
  assert.ok(lines.some((l) => /^B1@mac is down and holds #1: restore it, or cb edit 1 --assignee <session>$/.test(l)), lines.join('\n'));
  // a follow-up opening when someone else answers its parent is written as the asker: not its own write
  await sql`select cb.ask(project => 'demo', body => 'Which one?', actor => 'B1@mac', options => '["a","b"]'::jsonb)`;
  await sql`select cb.ask(project => 'demo', body => 'And then?', actor => 'B1@mac', options => '["c","d"]'::jsonb, parent => 'Q1')`;
  await sql`update cb.events set at = now() - interval '31 minutes' where actor = 'B1@mac'`;
  await sql`select cb.answer('1', 'a')`;
  assert.equal((await sql`select status from cb.questions where id = 2`)[0].status, 'open', 'the follow-up opened');
  lines = (await sql`select cb.digest('demo') as d`)[0].d;
  assert.ok(lines.some((l) => /^B1@mac is down and holds #1: restore it, or cb edit 1 --assignee <session>$/.test(l)), lines.join('\n'));
});

test('a re-bound name stays down, whatever it wrote before the pane was taken over (#4341)', async () => {
  const { sql } = await setup();
  await sql`update cb.sessions set actor = 'B3@mac' where actor = 'B1@mac'`; // the pane is someone else now
  await sql`insert into cb.events (actor, project, task_id, kind, summary, at) values ('B1@mac', 'demo', 1, 'note', 'working', now() - interval '3 minutes')`;
  const lines: string[] = (await sql`select cb.digest('demo') as d`)[0].d;
  assert.ok(lines.some((l) => /^B1@mac is down and holds #1: restore it, or cb edit 1 --assignee <session>$/.test(l)), lines.join('\n'));
});

test('cb digest --all shows what the digest caps', async () => {
  const { sql } = await setup();
  for (let i = 0; i < 8; i++) await github()`select cb.task_add(project => 'demo', title => ${'plain ' + i}, status => 'next', actor => 'github')`;
  for (let i = 0; i < 7; i++) await sql`select cb.task_add(project => 'demo', title => 'm', actor => 'orch@pc')`;
  await sql`update cb.tasks set stage = 'merge', status = 'next' where title = 'm'`;
  for (let i = 0; i < 5; i++) await sql`select cb.task_add(project => 'demo', title => 'd', actor => 'orch@pc')`;
  await sql`update cb.tasks set labels = array['billing'] where title = 'd'`;
  for (let i = 0; i < 5; i++) await github()`select cb.task_add(project => 'demo', title => 'x', priority => 'P0', actor => 'github')`;
  const capped: string[] = (await sql`select cb.digest('demo') as d`)[0].d;
  assert.ok(capped.some((l) => /\+2 more \(cb digest demo --all\)/.test(l)));
  assert.match(capped.at(-1)!, /^\+\d+ more: cb digest demo --all$/);
  const all: string[] = (await sql`select cb.digest('demo', cap => false) as d`)[0].d;
  assert.equal(all.filter((l) => /is not staged/.test(l)).length, 8);
  assert.ok(all.length > capped.length && all.length > 20);
  assert.ok(!all.some((l) => /more/.test(l)));
  // the closing count includes the items hidden behind a cut group's own "+K more"
  const n = Number(capped.at(-1)!.match(/^\+(\d+) more/)![1]);
  const unstagedShown = capped.map((l, i) => [l, i] as const).filter(([l]) => /is not staged/.test(l));
  assert.ok(unstagedShown.length < 5, 'the total cap cut the not-staged group before its own +3 more line (which is its 5th row, past position 18)');
  const inLines = capped.reduce((t, l) => t + Number(l.match(/ \+(\d+) more \(/)?.[1] ?? 0), 0);
  assert.equal(capped.length - 1 + inLines + n, all.length, 'shown + hidden in lines + hidden in the closing count = everything');
  const r = runCb(['digest', 'demo', '--all'], { CB_ACTOR: 'orch@pc', CB_MACHINE: 'pc', CLAUDE_CODE_MESSAGING_SOCKET: '' });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^Stages: /);
});

test('cb digest with no project and no bound session says which project', () => {
  const r = runCb(['digest'], { CB_ACTOR: '', CB_MACHINE: 'pc', CLAUDE_CODE_MESSAGING_SOCKET: '' });
  assert.notEqual(r.code, 0);
  assert.ok((r.err + r.out).includes("no project: say which (cb digest iris)"));
});

// #4002: the model a session should run is its squad seat's, else its role's, else the role default; the seat key is the
// one wantList names it by (lead 1, owner its area, B2 2, with repos <repo>:2)
test('digest group 10 uses cb._expected_model and matches wantList seat keys (#4002)', async () => {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo'), cb.ensure_project('plain')`;
  await sql`select cb.project_pipeline('demo', true, 'ahmed'), cb.project_pipeline('plain', true, 'ahmed')`;
  const wrong = async (p: string) => ((await sql`select cb.digest(${p}) as d`)[0].d as string[]).filter((l) => / the role runs /.test(l)).sort();
  const expected = (p: string, actor: string, role: string, area: string | null, repo: string | null, agent = 'claude') =>
    sql`select cb._expected_model(${p}, ${actor}, ${role}, ${area}, ${repo}, ${agent}) as m`.then((r: any) => r[0].m);
  // every session below is one the squad would start: same name, role, area and repo as wantList
  const named = (squad: any, rows: [string, string, string | null, string | null][]) => {
    const want = wantList('demo', squad);
    for (const [actor, role, area, repo] of rows)
      assert.ok(want.some((w) => w.name === actor && w.role === role && (w.area ?? null) === area && (repo === null || w.repo === repo)), `${actor} is not in wantList`);
  };
  const live = (rows: [string, string, string | null, string | null, string][]) => sql`insert into cb.sessions ${sql(
    rows.map(([actor, role, area, repo, model], i) => ({ machine: 'macbook', pane: `p${i}`, actor, project: 'demo', role, area, repo, model })))}`;

  // one repo: the builder role runs opus (not the default sonnet); the claims owner's seat runs sonnet
  const one = (await sql`select cb.squad_set('demo', ${sql.json({
    machines: { macbook: { herdr: 'macbook', repo: '/Users/me/Work/x', board: '/Users/me/Work/claude-board' } },
    areas: ['claims'],
    roles: { lead: { count: 1, machine: 'macbook' }, owner: { machine: 'macbook', seats: { claims: { model: 'sonnet' } } },
             builder: { count: 2, model: 'opus', machine: 'macbook' } },
  })}, 'ahmed') as s`)[0].s;
  named(one, [['demo-B1@macbook', 'builder', null, null], ['demo-B2@macbook', 'builder', null, null], ['demo-O-claims@macbook', 'owner', 'claims', null], ['orch@macbook', 'lead', null, null]]);
  await live([['demo-B1@macbook', 'builder', null, null, 'opus'], ['demo-B2@macbook', 'builder', null, null, 'claude-sonnet-4-6'],
              ['demo-O-claims@macbook', 'owner', 'claims', null, 'sonnet'], ['orch@macbook', 'lead', null, null, 'opus']]);
  assert.deepEqual(await wrong('demo'), ['demo-B2@macbook is a builder on claude-sonnet-4-6; the role runs opus: restart it with --model opus']);
  assert.equal(await expected('demo', 'demo-O-claims@macbook', 'owner', 'claims', null), 'sonnet');
  assert.equal(await expected('demo', 'demo-O-other@macbook', 'owner', 'other', null), 'opus', 'an area with no seat: the role model');
  // a session bound as codex in a claude seat (cb iam --agent codex) runs another agent's model: not judged; a claude
  // session on the wrong model still is (demo-B2 above)
  assert.equal(await expected('demo', 'demo-B1@macbook', 'builder', null, null, 'codex'), null);
  assert.equal(await expected('demo', 'orch@macbook', 'lead', null, null, 'opencode'), null);
  await sql`update cb.sessions set agent = 'codex', model = 'gpt-6.1-sol' where actor = 'demo-B1@macbook'`;
  assert.deepEqual(await wrong('demo'), ['demo-B2@macbook is a builder on claude-sonnet-4-6; the role runs opus: restart it with --model opus']);

  // several repos, web home: api's second builder's seat (api:2) runs opus; the home repo's seat web:1 too, found when
  // the session names no repo
  await sql`delete from cb.sessions`;
  const multi = (await sql`select cb.squad_set('demo', ${sql.json({
    machines: { macbook: { herdr: 'macbook', board: '/Users/me/Work/claude-board' } },
    repos: { web: { home: true, paths: { macbook: '/Users/me/Work/web' } }, api: { paths: { macbook: '/Users/me/Work/api' } } },
    areas: [],
    roles: { lead: { count: 1, machine: 'macbook' },
             builder: { count: { web: 1, api: 2 }, machine: 'macbook', seats: { 'api:2': { model: 'opus' }, 'web:1': { model: 'opus' } } },
             reviewer: { count: { web: 1, api: 1 }, machine: 'macbook' } },
  })}, 'ahmed') as s`)[0].s;
  named(multi, [['demo-api-B2@macbook', 'builder', null, 'api'], ['demo-api-B1@macbook', 'builder', null, 'api'], ['demo-B1@macbook', 'builder', null, 'web']]);
  await live([['demo-api-B2@macbook', 'builder', null, 'api', 'opus'], ['demo-api-B1@macbook', 'builder', null, 'api', 'opus'],
              ['demo-B1@macbook', 'builder', null, null, 'opus']]);
  assert.deepEqual(await wrong('demo'), ['demo-api-B1@macbook is a builder on opus; the role runs sonnet: restart it with --model sonnet']);
  assert.equal(await expected('demo', 'demo-api-B2@macbook', 'builder', null, 'api'), 'opus');
  assert.equal(await expected('demo', 'demo-B1@macbook', 'builder', null, null), 'opus', 'no repo named: the home repo, web:1');
  assert.equal(await expected('demo', 'demo-B1@macbook', 'builder', null, 'web'), 'opus');
  assert.equal(await expected('demo', 'demo-R1@macbook', 'reviewer', null, 'api'), 'opus', 'no seat: the role model');

  // no squad: the role default (as the digest test above, B1@mac on opus); an agent with no default model is not judged
  assert.equal(await expected('plain', 'B1@mac', 'builder', null, null), 'sonnet');
  assert.equal(await expected('plain', 'B1@mac', 'builder', null, null, 'codex'), null);
  await sql`insert into cb.sessions (machine, pane, actor, project, role, model, agent) values
    ('mac','q1','W1@mac','plain','builder','gpt-6.1-sol','codex'), ('mac','q2','W2@mac','plain','builder','opus','claude')`;
  assert.deepEqual(await wrong('plain'), ['W2@mac is a builder on opus; the role runs sonnet: restart it with --model sonnet']);
});

// #6857 slice 1b: the nudge, the release and the PR grace follow the project's rules (defaults: 30, 90, 24 h)
test('#6857: Ahmed\'s nudge and release minutes move the timers; the nudge says when it goes back', async () => {
  const { sql, age, nudges, due } = await setup();
  const rule = (k: string, v: number) => sql`select cb.supervisor_rule_set('demo', ${k}, ${String(v)}::text::jsonb, 'ahmed')`;
  await rule('nudge_after_min', 60); await rule('release_after_min', 180);
  await age(45);
  assert.equal(await due(), 0, 'not yet: nudge at 60');
  await age(61);
  assert.equal(await due(), 1);
  assert.match((await nudges())[0].summary, /no update for 1h 1m at Building\. .* or it goes back to the queue in 2 hours\./);
  await age(150);
  await sql`update cb.stage_nudges set nudged_at = now() - interval '119 minutes'`;
  assert.equal(await due(), 0, 'the nudge waits release - nudge = 120 minutes');
  await sql`update cb.stage_nudges set nudged_at = now() - interval '121 minutes'`;
  assert.equal(await due(), 0, 'and the card is quiet only 150 of 180');
  await age(181);
  await sql`update cb.stage_nudges set nudged_at = now() - interval '121 minutes'`;
  assert.equal(await due(), 2);
  assert.equal((await sql`select assignee from cb.tasks where id = 1`)[0].assignee, null);
});

test('#6857: a shorter PR grace lets a build with a PR be nudged and freed sooner', async () => {
  const { sql, age, nudges, due } = await setup();
  await sql`update cb.tasks set links = links || '{"pr": "https://github.com/o/r/pull/7"}' where id = 1`;
  await sql`select cb.supervisor_rule_set('demo', 'pr_grace_min', '120'::jsonb, 'ahmed')`;
  await age(100);
  assert.equal(await due(), 1, 'the mild PR nudge, inside the grace');
  assert.match((await nudges())[0].summary, /has PR #7 linked/);
  await age(130);
  await sql`update cb.stage_nudges set nudged_at = now() - interval '30 minutes'`; // the PR nudge was sent at 100
  assert.equal(await due(), 1, 'past the 2 h grace: the real nudge');
  assert.match((await nudges())[1].summary, /goes back to the queue in an hour/);
});
