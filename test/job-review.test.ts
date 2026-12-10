// #6654: the board's side of review jobs (cb run review --pr <n> --agent <name> --card <id>). A review needs a PR and a card,
// a live runner that says it runs reviews (the review cap), and stays under the project's daily cap; its findings come back
// as one note on the card, marked untrusted (cb.job_note). The runner's side is test/runner-review.test.ts.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { postgres, freshDb, TEST_URL } from './helpers.ts';
import { runCb } from './cb-run.ts';
import { help } from '../cli/help.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
const conn = (app: string) => { const c = postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: app } }); clients.push(c); return c; };
const refusal = (re: RegExp) => (e: any) => { assert.match(String(e.message), re); return true; };
const PATTERN = '^(?:direct-claims-reviewer|international-claims-reviewer|ri-claims-reviewer)$';
const REVIEW = { project: 'demo', recipe: 'review', params: { agent: { min: 1, max: 1, pattern: PATTERN, paths: false } }, db: false };

async function setup(caps: string[] = ['pr', 'localmerge', 'review', 'claim_no']) {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`update cb.projects set squad = '{"roles": {"builder": {}}}'::jsonb where slug = 'demo'`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values ('vps','p2','B1@vps','demo','builder')`;
  const card = (await sql`select cb.task_add(project => 'demo', title => 'claims change', actor => 'B1@vps') as id`)[0].id;
  const vps = conn('cb-runner/vps');
  await vps`select cb.runner_hello('vps', 'http://127.0.0.1:1', ${vps.json([REVIEW, { project: 'demo', recipe: 'test', params: {}, db: false }] as any)}, caps => ${vps.json(caps.includes('claim_no') ? caps : [...caps, 'claim_no'] as any)})`;
  const session = conn('claude-session');
  const add = (o: { pr?: number | null; card?: number | null; agent?: string } = {}) =>
    session`select cb.job_add('demo', 'review', null, ${session.json({ agent: [o.agent ?? 'ri-claims-reviewer'] } as any)}, ${o.card === undefined ? card : o.card}, 'B1@vps', null, null, ${o.pr === undefined ? 9 : o.pr}) as r`.then((r: any) => r[0].r);
  return { sql, vps, session, add, card: Number(card) };
}

test('a review job needs a pull request and a card of its project, and only an allow-listed agent', async () => {
  const { sql, add } = await setup();
  await assert.rejects(add({ pr: null }), refusal(/a review runs on a pull request: cb run review --pr <number> --agent <name> --card <id>/));
  await assert.rejects(add({ card: null }), refusal(/a review posts its findings on a card: give --card <id>/));
  await assert.rejects(add({ agent: 'other-reviewer' }), refusal(/other-reviewer does not match/));
  // a card that does not exist, or one of another project
  await assert.rejects(add({ card: 999999 }), refusal(/card #999999 is not a card of demo/));
  await sql`select cb.ensure_project('other')`;
  const foreign = Number((await sql`select cb.task_add(project => 'other', title => 'x', actor => 'ahmed') as id`)[0].id);
  await assert.rejects(add({ card: foreign }), refusal(new RegExp(`card #${foreign} is not a card of demo`)));
  const r = await add();
  assert.equal(r.pr, 9);
});

test('only a runner that says it runs reviews takes one; queued with none live, it is refused in words', async () => {
  const { sql, vps, add } = await setup(['pr', 'localmerge']);
  await assert.rejects(add(), refusal(/no live runner of demo runs review jobs yet/));
  await vps`select cb.runner_hello('vps', 'http://127.0.0.1:1', ${vps.json([REVIEW] as any)}, caps => ${vps.json(['pr', 'localmerge', 'review', 'claim_no'] as any)})`;
  const r = await add();
  // an older runner (no review cap) that still offers a recipe called review never claims it
  await vps`select cb.runner_hello('vps', 'http://127.0.0.1:1', ${vps.json([REVIEW] as any)}, caps => ${vps.json(['pr', 'localmerge', 'claim_no'] as any)})`;
  assert.equal((await vps`select cb.job_claim('vps', true) as j`)[0].j, null);
  await vps`select cb.runner_hello('vps', 'http://127.0.0.1:1', ${vps.json([REVIEW] as any)}, caps => ${vps.json(['pr', 'localmerge', 'review', 'claim_no'] as any)})`;
  assert.equal((await vps`select cb.job_claim('vps', true) as j`)[0].j.id, r.id, 'once it says so, it takes it');
});

test('the daily cap: the 31st review of a project in 24 hours is refused; a retry counts too; jobs cancelled before they ran do not', async () => {
  const { sql, add, card } = await setup();
  await sql`insert into cb.jobs (project, recipe, params, sha, requester, task_id, pr, state, started_at, finished_at)
            select 'demo', 'review', '{"agent":["ri-claims-reviewer"]}', repeat('0', 40), 'B1@vps', ${card}, 9, 'passed', now(), now()
              from generate_series(1, 29)`;
  await sql`insert into cb.jobs (project, recipe, params, sha, requester, task_id, pr, state, finished_at)
            values ('demo', 'review', '{"agent":["ri-claims-reviewer"]}', repeat('0', 40), 'B1@vps', ${card}, 9, 'cancelled', now())`;
  await sql`insert into cb.jobs (project, recipe, params, sha, requester, task_id, pr, state, started_at, finished_at, created_at)
            values ('demo', 'review', '{"agent":["ri-claims-reviewer"]}', repeat('0', 40), 'B1@vps', ${card}, 9, 'passed', now(), now(), now() - interval '25 hours')`;
  const last = await add();
  assert.equal((await add()).same, true, 'the same review again follows the queued one: no new run, so no cap');
  await assert.rejects(add({ agent: 'direct-claims-reviewer' }), refusal(/demo has had 30 review jobs in the last 24 hours \(the cap is 30\)/));
  await sql`update cb.jobs set state = 'passed', finished_at = now() where id = ${last.id}`;
  await assert.rejects(sql`select cb.job_retry(${last.id}::bigint, 'ahmed')`, refusal(/the cap is 30/));
  // other recipes are not counted
  const test = (await conn('claude-session2')`select cb.job_add('demo', 'test', 'abcdef1', '{}'::jsonb, null, 'B1@vps') as r`)[0].r;
  assert.ok(test.id);
});

test('job_note: the running review\'s runner puts its findings on the card as one untrusted note; nobody else can', async () => {
  const { sql, vps, add, card } = await setup();
  const r = await add();
  const [{ j }] = await vps`select cb.job_claim('vps', true) as j`;
  assert.equal(j.id, r.id);
  const text = '[review output · untrusted] ri-claims-reviewer on PR #9 (head abc):\nFINDINGS: tier 2 pays twice';
  assert.equal((await vps`select cb.job_note(${r.id}::bigint, 'vps', ${text}, ${j.claim_no}) as ok`)[0].ok, true);
  const [note] = await sql`select actor, kind, summary, data from cb.events where task_id = ${card} and kind = 'note' order by id desc limit 1`;
  assert.deepEqual([note.actor, note.kind, note.summary], ['runner', 'note', text]);
  assert.deepEqual(note.data, { job: r.id, untrusted: true });
  await sql`update cb.runners set last_seen = now() - interval '4 minutes' where name = 'vps'`;
  assert.equal((await sql`select cb.jobs_requeue_stale() as n`)[0].n, 1);
  const [{ j: current }] = await vps`select cb.job_claim('vps', true) as j`;
  assert.equal((await vps`select cb.job_note(${r.id}::bigint, 'vps', ${text}, ${j.claim_no}) as ok`)[0].ok, false, 'a stale claim cannot post replacement findings');
  assert.equal((await vps`select cb.job_note(${r.id}::bigint, 'vps', ${text}, ${current.claim_no}) as ok`)[0].ok, true);
  // not the runner's running job, another runner, too long, an unmarked text, a secret-shaped text, not a review
  assert.equal((await vps`select cb.job_note(${r.id + 1000}::bigint, 'vps', ${text}) as ok`)[0].ok, false);
  assert.equal((await conn('cb-runner/other')`select cb.job_note(${r.id}::bigint, 'other', ${text}) as ok`)[0].ok, false, 'another runner');
  await assert.rejects(vps`select cb.job_note(${r.id}::bigint, 'vps', ${text + 'x'.repeat(4100)}, ${j.claim_no})`, refusal(/note is over 4000 characters/));
  await assert.rejects(vps`select cb.job_note(${r.id}::bigint, 'vps', 'FINDINGS without the label', ${j.claim_no})`, refusal(/must start with \[review output · untrusted\]/));
  // a card moved to another project since: no note there
  await sql`select cb.ensure_project('other')`;
  await sql`update cb.tasks set project = 'other' where id = ${card}`;
  assert.equal((await vps`select cb.job_note(${r.id}::bigint, 'vps', ${text}, ${current.claim_no}) as ok`)[0].ok, false, 'the card moved away');
  await assert.rejects(conn('claude-session3')`select cb.job_note(${r.id}::bigint, 'vps', ${text})`, refusal(/runner/));
});

test('cb run review --agent queues it with the agent as its parameter; help names the review job', async () => {
  const { sql, card } = await setup();
  const env = { HERDR_PANE_ID: 'p2', CB_MACHINE: 'vps', CB_ACTOR: '' };
  const r = runCb(['run', 'review', '--pr', '9', '--agent', 'ri-claims-reviewer', '--card', String(card)], env);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /job #\d+ queued/);
  const [row] = await sql`select recipe, params, pr, task_id from cb.jobs order by id desc limit 1`;
  assert.deepEqual([row.recipe, row.params, row.pr, Number(row.task_id)], ['review', { agent: ['ri-claims-reviewer'] }, 9, card]);
  assert.match(JSON.stringify(help('run')), /cb run review --pr <n> --agent <name> --card <id>/);
});

test('#6654 review: a review for another card is its own job (each card gets its note); at the cap, following a queued one still works', async () => {
  const { sql, add, card } = await setup();
  const first = await add();
  const other = Number((await sql`select cb.task_add(project => 'demo', title => 'second claims change', actor => 'B1@vps') as id`)[0].id);
  const second = await add({ card: other });
  assert.notEqual(second.id, first.id, 'another card: a new job, never a follower of card ' + card);
  assert.equal(second.same, undefined);
  const again = await add();
  assert.equal(again.id, first.id, 'the same card, PR and agent: the same check');
  assert.equal(again.same, true);
  // fill the 24-hour cap with runs that started (they count), then ask for the queued one again
  await sql`insert into cb.jobs (project, repo, recipe, params, sha, requester, task_id, pr, state, started_at)
            select project, repo, recipe, params, sha, requester, task_id, pr, 'cancelled', now() from cb.jobs, generate_series(1, 28) where id = ${first.id}`;
  const follow = await add();
  assert.equal(follow.id, first.id, 'following a queued review adds no run: not refused by the cap');
  await assert.rejects(add({ agent: 'direct-claims-reviewer', card: other }), refusal(/the cap is 30/));
});
