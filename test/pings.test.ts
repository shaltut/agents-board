import { test, after } from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { postgres } from './helpers.ts';
import { freshDb, TEST_URL } from './helpers.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));

test('reapplying the schema repairs silent ticks from the current opt-in period', async () => {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  for (const title of ['Previously reminded', 'Never reminded', 'Opted back in']) {
    await sql`select cb.task_add(project => 'demo', title => ${title}, actor => 'orch@pc')`;
  }
  await sql`select cb.task_ping_bulk(null, 'demo', true, 'ahmed')`;
  await sql`update cb.task_pings set since = now() - interval '3 days', last_ping_at = now() - interval '1 hour' where task_id in (1, 2, 3)`;
  await sql`insert into cb.events (at, actor, project, task_id, kind, data)
            values (now() - interval '2 days', 'board', 'demo', 1, 'message', '{"nudge":true}'),
                   (now() - interval '4 days', 'board', 'demo', 3, 'message', '{"nudge":true}')`;
  // Stage reminders share the nudge flag, including one sent in the very same tick.
  await sql`insert into cb.events (at, actor, project, task_id, kind, data)
            select last_ping_at - case when task_id = 1 then interval '1 minute' else interval '0' end,
                   'board', 'demo', task_id, 'message', '{"nudge":true,"stall":true}'
            from cb.task_pings where task_id in (1, 2)`;
  await sql.unsafe(readFileSync('db/schema.sql', 'utf8'));
  const stamps = await sql`select p.task_id, p.last_ping_at is null as cleared, p.last_ping_at = e.at as restored
    from cb.task_pings p left join cb.events e on e.task_id = p.task_id and e.data = '{"nudge":true}' order by p.task_id`;
  assert.deepEqual(stamps.map(r => [r.cleared, r.restored]), [[false, true], [true, null], [true, null]]);
});

// "Why is this card not moving?": opt-in per card; an hour of silence, then every 30 minutes, to the worker and its orchestrator.
test('pings_due: stale pinged cards ask their worker and orchestrator every 30 minutes until something happens', async () => {
  const sql = await freshDb(); clients.push(sql); // the dashboard connection (cb-web)
  await sql`select cb.ensure_project('demo')`; // cb.iam refuses a project that does not exist
  await sql`select cb.iam('pc', 'p1', 'W1@pc', 'demo', 'builder')`;
  await sql`select cb.iam('pc', 'p2', 'orch@pc', 'demo')`;
  await sql`select cb.task_add(project => 'demo', title => 'Fix the thing', status => 'in_progress', assignee => 'W1@pc', actor => 'W1@pc')`;
  const age = (mins: number) => sql`update cb.tasks set updated_at = now() - ${mins + ' minutes'}::interval where id = 1`
    .then(() => sql`update cb.events set at = now() - ${mins + ' minutes'}::interval where task_id = 1 and not (data ? 'nudge')`);
  const sent = async () => (await sql`select data ->> 'to' as to_, summary from cb.events where data ? 'nudge' order by id`) as any[];

  // not opted in: silence is not pinged
  await age(120);
  assert.equal((await sql`select cb.pings_due() as n`)[0].n, 0);

  // only the dashboard opts a card in
  const session = postgres(TEST_URL, { onnotice: () => {} }); clients.push(session);
  await assert.rejects(() => session`select cb.task_ping_set('1', true, 'W1@pc')`, /only Ahmed/);
  await sql`select cb.task_ping_set('1', true, 'ahmed')`;

  // 30 minutes idle: under the hour, nothing yet
  await age(30);
  assert.equal((await sql`select cb.pings_due() as n`)[0].n, 0);

  // 2 hours idle: the worker and the orchestrator, once
  await age(120);
  assert.equal((await sql`select cb.pings_due() as n`)[0].n, 2);
  let m = await sent();
  assert.deepEqual(m.map((x) => x.to_).sort(), ['W1@pc', 'orch@pc']);
  assert.match(m.find((x) => x.to_ === 'W1@pc').summary, /#1 "Fix the thing" \(in_progress\) has had no update for 2h 0m\. Why is it not moving\?.*cb log 1/);
  assert.match(m.find((x) => x.to_ === 'orch@pc').summary, /assigned to W1@pc/);

  // not again within 30 minutes; the board's own asks do not count as an update
  assert.equal((await sql`select cb.pings_due() as n`)[0].n, 0);
  await sql`update cb.task_pings set last_ping_at = now() - interval '31 minutes'`;
  assert.equal((await sql`select cb.pings_due() as n`)[0].n, 2);

  // a note on the card is an update: the pings stop until another quiet hour
  await sql`update cb.task_pings set last_ping_at = now() - interval '31 minutes'`;
  await sql`select cb.log('demo', 'on it, waiting for CI', '1', '{}', 'W1@pc')`;
  assert.equal((await sql`select cb.pings_due() as n`)[0].n, 0);

  // #4665: a card in review waits on Ahmed by definition: never asked about; back in progress it is again. Turning the
  // option off stops it
  await age(120);
  await sql`update cb.task_pings set last_ping_at = null`;
  await sql`select cb.task_move('1', 'review', null, 'W1@pc')`;
  await age(120);
  assert.equal((await sql`select cb.pings_due() as n`)[0].n, 0, 'review: waiting on Ahmed');
  await sql`select cb.task_move('1', 'in_progress', null, 'W1@pc')`;
  await age(120);
  assert.equal((await sql`select cb.pings_due() as n`)[0].n, 2);
  await sql`update cb.task_pings set last_ping_at = null`;
  await sql`select cb.task_move('1', 'done', null, 'W1@pc')`;
  await age(120);
  assert.equal((await sql`select cb.pings_due() as n`)[0].n, 0, 'a done card is never asked about');
  await sql`select cb.task_move('1', 'next', null, 'W1@pc')`;
  await age(120);
  await sql`select cb.task_ping_set('1', false, 'ahmed')`;
  assert.equal((await sql`select cb.pings_due() as n`)[0].n, 0);
});

test('task_ping_bulk: many cards at once, by ids or a whole project; unassigned cards ask the orchestrator only', async () => {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`; // cb.iam refuses a project that does not exist
  await sql`select cb.iam('pc', 'p2', 'orch@pc', 'demo')`;
  for (const [t, st] of [['A', 'backlog'], ['B', 'next'], ['C', 'blocked'], ['D', 'done']])
    await sql`select cb.task_add(project => 'demo', title => ${t}, status => ${st}, actor => 'orch@pc')`;
  await sql`update cb.tasks set updated_at = now() - interval '3 hours', assignee = '' where id = 1`; // cards made unassigned hold ''
  await sql`update cb.tasks set updated_at = now() - interval '3 hours'`;
  await sql`update cb.events set at = now() - interval '3 hours'`;
  const session = postgres(TEST_URL, { onnotice: () => {} }); clients.push(session);
  await assert.rejects(() => session`select cb.task_ping_bulk(null, 'demo', true, 'orch@pc')`, /only Ahmed/);
  await assert.rejects(() => sql`select cb.task_ping_bulk(null, null, true, 'ahmed')`, /say which cards/);
  assert.equal((await sql`select cb.task_ping_bulk(${sql.json([1, 2])}, null, true, 'ahmed') as n`)[0].n, 2);
  assert.equal((await sql`select cb.task_ping_bulk(null, 'demo', true, 'ahmed') as n`)[0].n, 1, 'C only: A and B were on, D is done');
  assert.equal((await sql`select cb.pings_due() as n`)[0].n, 2, 'one line per card to the orchestrator; nobody is assigned; #4665: A, unassigned backlog, is parked');
  const m = await sql`select summary from cb.events where data ? 'nudge' order by id`;
  assert.match(m.find((x) => x.summary.includes('"B"'))?.summary ?? '', /"B" \(unassigned, next\) has had no update for 3h 0m\./, 'no "assigned to ," and no session-gone note for a card nobody holds');
  assert.ok(!m.some((x) => x.summary.includes('"A"')), '#4665: an unassigned backlog card is parked, not asked about');
  assert.equal((await sql`select cb.task_ping_bulk(null, 'demo', false, 'ahmed') as n`)[0].n, 3);
  assert.equal((await sql`select count(*)::int as n from cb.task_pings`)[0].n, 0);
});

// #4924: nobody can advance an unowned card while its task dependencies are still open.
for (const assignee of [null, '', '   ']) {
  test(`pings_due: an unassigned blocked card waits quietly for all task blockers (${JSON.stringify(assignee)})`, async () => {
    const sql = await freshDb(); clients.push(sql);
    await sql`select cb.ensure_project('demo'), cb.iam('pc', 'p2', 'orch@pc', 'demo')`;
    const add = async (title: string) => String((await sql`select cb.task_add(project => 'demo', title => ${title}, actor => 'orch@pc') as id`)[0].id);
    const first = await add('First dependency'), second = await add('Second dependency'), waiting = await add('Waiting');
    await sql`select cb.task_block(${waiting}, ${first}, 'orch@pc'), cb.task_block(${waiting}, ${second}, 'orch@pc')`;
    await sql`update cb.tasks set assignee = ${assignee} where id = ${waiting}`;
    await sql`select cb.task_ping_set(${waiting}, true, 'ahmed')`;
    const age = async () => {
      await sql`update cb.tasks set updated_at = now() - interval '3 hours' where id = ${waiting}`;
      await sql`update cb.events set at = now() - interval '3 hours' where task_id = ${waiting} and not (data ? 'nudge')`;
    };
    await age();
    assert.equal((await sql`select cb.pings_due() as n`)[0].n, 0, 'open dependencies are not silence');
    assert.equal((await sql`select last_ping_at from cb.task_pings where task_id = ${waiting}`)[0].last_ping_at, null, 'a skipped card does not use its ping');
    assert.equal((await sql`select cb.pings_due() as n`)[0].n, 0, 'no repeated nudge while waiting');

    await sql`select cb.task_done(${first}, 'finished', '{}', 'orch@pc')`;
    await age();
    assert.equal((await sql`select status from cb.tasks where id = ${waiting}`)[0].status, 'blocked');
    assert.equal((await sql`select cb.pings_due() as n`)[0].n, 0, 'one remaining open blocker still holds the nudge');

    await sql`select cb.task_move(${second}, 'cancelled', null, 'orch@pc')`;
    assert.equal((await sql`select status from cb.tasks where id = ${waiting}`)[0].status, 'next');
    await age();
    assert.equal((await sql`select cb.pings_due() as n`)[0].n, 1, 'after release, an idle card is nudged again');
    const nudges = await sql`select data ->> 'to' as recipient from cb.events where task_id = ${waiting} and data ? 'nudge'`;
    assert.deepEqual(nudges.map((m) => m.recipient), ['orch@pc']);
  });
}

test('pings_due: assigned blocked cards and blocked cards without open task blockers still get nudged', async () => {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo'), cb.iam('pc', 'p1', 'W1@pc', 'demo'), cb.iam('pc', 'p2', 'orch@pc', 'demo')`;
  const add = async (title: string, status: string, assignee: string | null = null) => String((await sql`
    select cb.task_add(project => 'demo', title => ${title}, status => ${status}, assignee => ${assignee}, actor => 'orch@pc') as id`)[0].id);
  const open = await add('Open dependency', 'next'), closed = await add('Closed dependency', 'done');
  const assigned = await add('Held blocked card', 'next', 'W1@pc');
  const manual = await add('Blocked without dependencies', 'blocked'), historical = await add('Only closed dependencies', 'blocked');
  await sql`select cb.task_block(${assigned}, ${open}, 'orch@pc'), cb.task_block(${historical}, ${closed}, 'orch@pc')`;
  const ids = [assigned, manual, historical];
  for (const id of ids) await sql`select cb.task_ping_set(${id}, true, 'ahmed')`;
  await sql`update cb.tasks set updated_at = now() - interval '3 hours' where id in ${sql(ids)}`;
  await sql`update cb.events set at = now() - interval '3 hours' where task_id in ${sql(ids)} and not (data ? 'nudge')`;
  assert.equal((await sql`select cb.pings_due() as n`)[0].n, 4);
  const nudges = await sql`select task_id::text as task, data ->> 'to' as recipient from cb.events where task_id in ${sql(ids)} and data ? 'nudge'`;
  assert.deepEqual(nudges.filter((m) => m.task === assigned).map((m) => m.recipient).sort(), ['W1@pc', 'orch@pc']);
  for (const id of [manual, historical]) assert.deepEqual(nudges.filter((m) => m.task === id).map((m) => m.recipient), ['orch@pc']);
});

// #7030: an unassigned blocked card is quiet only while its current block reason starts with "Waits on Ahmed:"
// (#4961, #4963). Naming a question, even one that is still open, does not hold it. Restating that reason as
// "No longer blocked on Q<n>; waiting for CI." brings the reminder back whether Q<n> is open or delivered.
test('#7030: an unassigned blocked card waiting on the owner is not nudged hourly', async () => {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo'), cb.iam('pc', 'p1', 'W1@pc', 'demo'), cb.iam('pc', 'p2', 'orch@pc', 'demo')`;
  const add = async (title: string, assignee: string | null = null) => String((await sql`
    select cb.task_add(project => 'demo', title => ${title}, status => 'next', assignee => ${assignee}, actor => 'orch@pc') as id`)[0].id);
  const owner = await add('Failover try');
  const stillOpen = await add('Restated while the question is open');
  const delivered = await add('Restated after the question was delivered');
  const namedOpen = await add('Names an open question');
  const negated = await add('Not waiting on the owner');
  const near = await add('Waiting on Ahmed, other words');
  const design = await add('Needs a design');
  const held = await add('Held, waits on the owner', 'W1@pc');
  // no task_id, so an open question does not hold the card by itself. The block reason would have to.
  const [{ q: openId }] = await sql`select cb.ask(project => 'demo', body => 'Which way?', actor => 'orch@pc') as q`;
  const [{ q: closedId }] = await sql`select cb.ask(project => 'demo', body => 'Later?', actor => 'orch@pc') as q`;
  await sql`update cb.questions set status = 'delivered' where id = ${closedId}`;
  const ownerWait = 'Waits on Ahmed: the failover try needs the owner present';
  await sql`select cb.task_move(${owner}, 'blocked', ${ownerWait}, 'orch@pc')`;
  await sql`select cb.task_move(${stillOpen}, 'blocked', ${ownerWait}, 'orch@pc')`;
  await sql`select cb.task_move(${delivered}, 'blocked', ${ownerWait}, 'orch@pc')`;
  await sql`select cb.task_move(${namedOpen}, 'blocked', ${'blocked on Q' + openId}, 'orch@pc')`;
  await sql`select cb.task_move(${negated}, 'blocked', 'not waiting on Ahmed; a seat should take it', 'orch@pc')`;
  await sql`select cb.task_move(${near}, 'blocked', 'Waiting on Ahmed: a seat can take this', 'orch@pc')`;
  await sql`select cb.task_move(${design}, 'blocked', 'Needs a design page first', 'orch@pc')`;
  await sql`select cb.task_move(${held}, 'blocked', 'Waits on Ahmed: the owner tries it once', 'orch@pc')`;
  const quiet = [owner, stillOpen, delivered];
  const asked = [namedOpen, negated, near, design];
  const ids = [...quiet, ...asked, held];
  for (const id of ids) await sql`select cb.task_ping_set(${id}, true, 'ahmed')`;
  const age = async (id: string) => {
    await sql`update cb.tasks set updated_at = now() - interval '3 hours' where id = ${id}`;
    await sql`update cb.events set at = now() - interval '3 hours' where task_id = ${id} and not (data ? 'nudge')`;
  };
  for (const id of ids) await age(id);
  assert.equal((await sql`select cb.pings_due() as n`)[0].n, 6, 'four ordinary blockers, plus the held card to its seat and the lead');
  const nudges = await sql`select task_id::text as task, data ->> 'to' as recipient from cb.events where task_id in ${sql(ids)} and data ? 'nudge'`;
  for (const id of quiet) assert.deepEqual(nudges.filter((m) => m.task === id), [], `#${id}`);
  for (const id of asked) assert.deepEqual(nudges.filter((m) => m.task === id).map((m) => m.recipient), ['orch@pc'], `#${id}`);
  assert.deepEqual(nudges.filter((m) => m.task === held).map((m) => m.recipient).sort(), ['W1@pc', 'orch@pc']);
  for (const id of quiet) assert.equal((await sql`select last_ping_at from cb.task_pings where task_id = ${id}`)[0].last_ping_at, null);

  await sql`select cb.log('demo', 'Lead: still waits on the postponed question', ${owner}, '{}', 'orch@pc')`;
  await age(owner);
  assert.equal((await sql`select cb.pings_due() as n`)[0].n, 0, 'the still-waits note does not start another hourly nudge');
  assert.equal((await sql`select count(*)::int n from cb.events where task_id = ${owner} and data ? 'nudge'`)[0].n, 0);

  // the question is still open. Naming it in a CI restatement does not keep the card quiet.
  await sql`select cb.task_move(${stillOpen}, 'blocked', ${'No longer blocked on Q' + openId + '; waiting for CI.'}, 'orch@pc')`;
  await age(stillOpen);
  assert.equal((await sql`select status from cb.questions where id = ${openId}`)[0].status, 'open');
  assert.equal((await sql`select cb.pings_due() as n`)[0].n, 1, 'a CI restatement names an open question and is still asked');
  assert.deepEqual((await sql`select data ->> 'to' as recipient from cb.events where task_id = ${stillOpen} and data ? 'nudge'`).map((m) => m.recipient), ['orch@pc']);

  await sql`select cb.task_move(${delivered}, 'blocked', ${'No longer blocked on Q' + closedId + '; waiting for CI.'}, 'orch@pc')`;
  await age(delivered);
  assert.equal((await sql`select cb.pings_due() as n`)[0].n, 1, 'the same restatement of a delivered question is asked');
  assert.deepEqual((await sql`select data ->> 'to' as recipient from cb.events where task_id = ${delivered} and data ? 'nudge'`).map((m) => m.recipient), ['orch@pc']);
});

test('pings_due: a worker whose session is gone is not pinged, its orchestrator is told so', async () => {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`; // cb.iam refuses a project that does not exist
  await sql`select cb.iam('pc', 'p1', 'W1@pc', 'demo')`;
  await sql`select cb.iam('pc', 'p2', 'orch@pc', 'demo')`;
  await sql`select cb.task_add(project => 'demo', title => 'Stuck', status => 'in_progress', assignee => 'W1@pc', actor => 'W1@pc')`;
  await sql`update cb.sessions set last_seen = now() - interval '1 hour' where actor = 'W1@pc'`;
  await sql`update cb.tasks set updated_at = now() - interval '3 hours' where id = 1`;
  await sql`update cb.events set at = now() - interval '3 hours' where task_id = 1`;
  await sql`select cb.task_ping_set('1', true, 'ahmed')`;
  assert.equal((await sql`select cb.pings_due() as n`)[0].n, 1);
  const [m] = await sql`select data ->> 'to' as to_, summary from cb.events where data ? 'nudge'`;
  assert.equal(m.to_, 'orch@pc');
  assert.match(m.summary, /its session has not checked in for 10 minutes/);
});

// #3746: the lead's copy goes to the project's lead-role session, whatever its name; bound elsewhere, it leads elsewhere
for (const [who, role, bound, leads] of [['QO@pc', 'lead', 'p', true], ['QO@pc', 'lead', 'q', false], ['orch@pc', null, 'p', true]] as [string, string | null, string, boolean][]) {
  test(`pings_due: ${who} (role ${role ?? 'unset'}) bound to ${bound} ${leads ? 'gets' : 'does not get'} the lead's copy for a card in p`, async () => {
    const sql = await freshDb(); clients.push(sql);
    await sql`select cb.ensure_project('p'), cb.ensure_project('q')`;
    await sql`select cb.iam('pc', 'p1', 'W1@pc', 'p')`;
    await sql`select cb.iam('pc', 'p2', ${who}, 'p', ${role})`;
    if (bound !== 'p') await sql`select cb.iam('pc', 'p2', ${who}, ${bound})`;
    await sql`select cb.task_add(project => 'p', title => 'Stuck', status => 'in_progress', assignee => 'W1@pc', actor => 'W1@pc')`;
    await sql`update cb.tasks set updated_at = now() - interval '3 hours' where id = 1`;
    await sql`update cb.events set at = now() - interval '3 hours' where task_id = 1`;
    await sql`select cb.task_ping_set('1', true, 'ahmed')`;
    await sql`select cb.pings_due()`;
    const to = (await sql`select data ->> 'to' as to_ from cb.events where data ? 'nudge' order by id`).map((x: any) => x.to_);
    assert.deepEqual(to.sort(), leads ? ['W1@pc', who].sort() : ['W1@pc']);
  });
}

// #4665: an in_progress card nobody holds is asked about once per quiet stretch, with the fix (move it back or assign it),
// not every 30 minutes; an assigned backlog card is still asked about
test('pings_due: an unowned in_progress card is asked about once, with the fix; an assigned backlog card still is', async () => {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.iam('pc', 'p1', 'W1@pc', 'demo')`;
  await sql`select cb.iam('pc', 'p2', 'orch@pc', 'demo')`;
  await sql`select cb.task_add(project => 'demo', title => 'Orphan', status => 'in_progress', actor => 'orch@pc')`;
  await sql`select cb.task_add(project => 'demo', title => 'Mine later', status => 'backlog', assignee => 'W1@pc', actor => 'orch@pc')`;
  await sql`update cb.tasks set updated_at = now() - interval '3 hours', assignee = case when id = 1 then '' else assignee end`; // task_add gives an in_progress card to its maker; unassigned holds ''
  await sql`update cb.events set at = now() - interval '3 hours'`;
  await sql`select cb.task_ping_bulk(null, 'demo', true, 'ahmed')`;
  const orphans = async () => (await sql`select count(*)::int as n from cb.events where data ? 'nudge' and summary like '%Orphan%'`)[0].n;
  assert.equal((await sql`select cb.pings_due() as n`)[0].n, 3, 'orphan: the lead; assigned backlog: the worker and the lead');
  const [o] = await sql`select summary from cb.events where data ? 'nudge' and summary like '%Orphan%'`;
  assert.match(o.summary, /nobody holds it: move it back \(cb move 1 next\) or assign it/);
  await sql`update cb.task_pings set last_ping_at = now() - interval '31 minutes'`;
  assert.equal((await sql`select cb.pings_due() as n`)[0].n, 2, 'the orphan once only; the assigned backlog card again');
  assert.equal(await orphans(), 1);
  // #7229: even if the previous reminder is overdue, a later log starts a fresh 24-hour wait.
  await sql`select cb.log('demo', 'looked at it', '1', '{}', 'orch@pc')`;
  await sql`update cb.tasks set updated_at = now() - interval '2 hours' where id = 1`;
  await sql`update cb.events set at = now() - interval '2 hours' where task_id = 1 and not (data ? 'nudge')`;
  await sql`update cb.task_pings set last_ping_at = now() - interval '26 hours' where task_id = 1`;
  await sql`select cb.pings_due()`;
  assert.equal(await orphans(), 1, 'a two-hour-old log defers the next daily reminder');
  await sql`update cb.tasks set updated_at = now() - interval '25 hours' where id = 1`;
  await sql`update cb.events set at = now() - interval '25 hours' where task_id = 1 and not (data ? 'nudge')`;
  await sql`select cb.pings_due()`;
  assert.equal(await orphans(), 2, 'a day after the log the lead is reminded');
});

// #4679 (PR 112 N1, N3): an orphan asked once was forgotten for good, and a staged one used its ask without a message
for (const pipeline of [false, true]) {
  test(`pings_due: an unowned in_progress card is asked about again after a day (${pipeline ? 'staged, pipeline on' : 'unstaged'})`, async () => {
    const sql = await freshDb(); clients.push(sql);
    await sql`select cb.ensure_project('demo')`;
    await sql`select cb.iam('pc', 'p2', 'orch@pc', 'demo')`;
    await sql`select cb.task_add(project => 'demo', title => 'Orphan', status => 'in_progress', actor => 'orch@pc')`;
    if (pipeline) await sql`select cb.project_pipeline('demo', true, 'ahmed')`;
    await sql.begin(async (tx) => {
      await tx`select set_config('cb.stage_ok', 'on', true)`;
      await tx`update cb.tasks set assignee = '', stage = ${pipeline ? 'build' : null}, updated_at = now() - interval '30 hours'`;
    });
    await sql`update cb.events set at = now() - interval '30 hours'`;
    await sql`select cb.task_ping_bulk(null, 'demo', true, 'ahmed')`;
    const asks = async () => (await sql`select data ->> 'to' as to_, summary from cb.events where data ? 'nudge'`) as any[];
    if (pipeline) {
      await sql`insert into cb.task_parts (task_id, repo, stage, status, assignee) values (1, 'api', 'build', 'in_progress', 'W1@pc')`;
      assert.equal((await sql`select cb.pings_due() as n`)[0].n, 0, 'a held part suppresses the lead reminder');
      await sql`update cb.task_parts set assignee = null, status = 'next' where task_id = 1 and repo = 'api'`;
      await sql`select cb.log('demo', 'Released the last part', '1', '{}', 'orch@pc')`;
      // Advance two hours, including any timestamp the silent tick may have written.
      await sql`update cb.task_pings set last_ping_at = last_ping_at - interval '2 hours' where task_id = 1`;
      await sql`update cb.tasks set updated_at = now() - interval '2 hours' where id = 1`;
      await sql`update cb.events set at = now() - interval '2 hours' where task_id = 1 and kind = 'note'`;
    }
    await sql`select cb.pings_due()`;
    let a = await asks();
    assert.deepEqual(a.map((x) => x.to_), ['orch@pc'], 'the lead is told, staged or not');
    assert.match(a[0].summary, /nobody holds it: move it back \(cb move 1 next\) or assign it\. Asked again in a day/);
    await sql`update cb.task_pings set last_ping_at = now() - interval '23 hours'`;
    await sql`select cb.pings_due()`;
    assert.equal((await asks()).length, 1, 'not within a day');
    await sql`update cb.tasks set updated_at = now() - interval '30 hours' where id = 1`;
    await sql`update cb.events set at = now() - interval '30 hours' where task_id = 1 and kind = 'note'`;
    await sql`update cb.task_pings set last_ping_at = now() - interval '25 hours'`;
    await sql`select cb.pings_due()`;
    assert.equal((await asks()).length, 2, 'again after a day');
    // the fix the line names works on a staged card too
    await sql`select cb.task_move('1', 'next', null, 'orch@pc')`;
  });
}
