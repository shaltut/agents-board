// #6648: scheduled runner jobs. cb schedule add|list|rm keeps a row; cb.schedules_due (the board server, every minute) queues
// it once per period on the ref's current commit (the runner resolves the ref); a failure files one bug card until a pass.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { postgres, TEST_URL } from './helpers.ts';
import { freshDb, runCb } from './cb-run.ts';
import { help } from '../cli/help.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
const conn = (app: string) => { const c = postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: app } }); clients.push(c); return c; };
const refusal = (re: RegExp) => (e: any) => { assert.match(String(e.message), re); return true; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// demo with a squad: a lead, an architect and a builder seat; one runner offering demo's test, that runs ref jobs
async function setup(caps: string[] = ['pr', 'ref', 'claim_no']) {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`update cb.projects set squad = '{"roles": {"builder": {}, "architect": {}}}'::jsonb where slug = 'demo'`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values
            ('mac','p1','L1@mac','demo','lead'), ('mac','p2','A1@mac','demo','architect'), ('mac','p3','B1@mac','demo','builder')`;
  const pc = conn('cb-runner/pc');
  await pc`select cb.runner_hello('pc', 'http://127.0.0.1:1', ${pc.json([{ project: 'demo', recipe: 'test', params: { files: { max: 3 } }, db: false }] as any)}, caps => ${pc.json(caps.includes('claim_no') ? caps : [...caps, 'claim_no'] as any)})`;
  const session = conn('claude-session');
  const add = (actor: string, at = '02:00', more: { tz?: string; ref?: string; recipe?: string; every?: string; params?: object } = {}) =>
    session`select cb.schedule_add('demo', ${more.recipe ?? 'test'}, ${at}, ${more.tz ?? null}, ${more.ref ?? null}, ${more.every ?? null}, null,
                                   ${session.json((more.params ?? {}) as any)}, ${actor}) as r`.then((r: any) => r[0].r);
  // a schedule made a day before, so its first slot is not refused as earlier than the schedule
  const made = async (actor = 'L1@mac', at = '02:00', more = {}) => {
    const s = await add(actor, at, more);
    await sql`update cb.schedules set created_at = '2026-12-01T00:00Z' where id = ${s.id}`;
    return s;
  };
  const due = (at: string, db: any = sql) => db`select cb.schedules_due(${at}::timestamptz) as n`.then((r: any) => r[0].n as number);
  const jobs = () => sql`select * from cb.jobs order by id`;
  const finish = async (state: string) => {
    const [{ j }] = await pc`select cb.job_claim('pc', true) as j`;
    assert.ok(j, 'the runner claims the scheduled job');
    await pc`select cb.job_finish(${j.id}::bigint, 'pc', ${state}, ${state === 'passed' ? 0 : 1}, ${state})`;
    return j;
  };
  const bugs = () => sql`select * from cb.tasks where type = 'bug' order by id`;
  return { sql, pc, session, add, made, due, jobs, finish, bugs };
}

test('the lead or an architect adds a schedule; a builder may not; list shows it; rm by its maker, the lead or an architect', async () => {
  const { sql, session, add } = await setup();
  await assert.rejects(add('B1@mac'), refusal(/^only the lead or an architect of demo can schedule its jobs/));
  const a = await add('L1@mac', '02:00', { params: { files: ['a.test.ts'] } });
  assert.equal(a.project, 'demo');
  assert.equal(a.recipe, 'test');
  assert.equal(a.ref, 'main');
  assert.equal(a.tz, 'UTC');
  assert.equal(a.every, 'day');
  assert.equal(a.at, '02:00');
  assert.ok(a.next_at, 'it says when it runs next');
  const b = await add('A1@mac', '03:30', { tz: 'asia/riyadh', ref: 'release/2' });
  assert.equal(b.tz, 'Asia/Riyadh', 'the zone as Postgres names it');
  const [{ l }] = await session`select cb.schedule_list('demo') as l`;
  assert.deepEqual(l.schedules.map((s: any) => [s.id, s.created_by]), [[a.id, 'L1@mac'], [b.id, 'A1@mac']]);
  await assert.rejects(session`select cb.schedule_rm(${a.id}::bigint, 'B1@mac')`, refusal(/^only its maker, the lead or an architect of demo can remove schedule #/));
  await session`select cb.schedule_rm(${b.id}::bigint, 'L1@mac')`;
  await session`select cb.schedule_rm(${a.id}::bigint, 'L1@mac')`;
  await assert.rejects(session`select cb.schedule_rm(${a.id}::bigint, 'L1@mac')`, refusal(/no schedule #\d+: cb schedule list/));
  // Ahmed, from his dashboard
  const c = await sql`select cb.schedule_add('demo', 'test', '04:00', actor => 'ahmed') as r`;
  assert.equal(c[0].r.created_by, 'ahmed');
});

test('a branch schedule cannot run review even when the runner offers it', async () => {
  const { pc, sql, add } = await setup();
  const recipes = [{ project: 'demo', recipe: 'review', params: { agent: { min: 1, max: 1 } }, db: false }];
  await pc`select cb.runner_hello('pc', 'http://127.0.0.1:1', ${pc.json(recipes)}, caps => ${pc.json(['pr', 'ref', 'claim_no'])})`;
  await assert.rejects(add('L1@mac', '02:00', { recipe: 'review', params: { agent: ['reviewer'] } }),
    refusal(/a review runs on a pull request/));
  assert.equal((await sql`select id from cb.schedules`).length, 0);
});

test('a schedule is checked as it is added: time, zone, ref, period and recipe', async () => {
  const { add } = await setup();
  await assert.rejects(add('L1@mac', '24:00'), refusal(/--at takes HH:MM/));
  await assert.rejects(add('L1@mac', '2am'), refusal(/--at takes HH:MM/));
  await assert.rejects(add('L1@mac', '02:00', { tz: 'Mars/Base' }), refusal(/unknown time zone Mars\/Base/));
  await assert.rejects(add('L1@mac', '02:00', { ref: '../x' }), refusal(/--ref takes a branch name/));
  await assert.rejects(add('L1@mac', '02:00', { ref: '-x' }), refusal(/--ref takes a branch name/));
  for (const ref of ['a..b', 'release/..x', 'x..']) await assert.rejects(add('L1@mac', '02:00', { ref }), refusal(/--ref takes a branch name/), ref); // rv444: git refuses .. anywhere
  await assert.rejects(add('L1@mac', '02:00', { every: 'week' }), refusal(/--every takes day/));
  await assert.rejects(add('L1@mac', '02:00', { recipe: 'nope' }), refusal(/no recipe nope for demo/));
  await add('L1@mac');
  await assert.rejects(add('L1@mac'), refusal(/already scheduled as #\d+/));
});

test('due once per period: not before its time, once after it, again the next day; the job is the maker\'s, on the ref', async () => {
  const { made, due, jobs } = await setup();
  const s = await made('L1@mac', '02:00', { params: { files: ['a.test.ts'] } });
  assert.equal(await due('2026-12-05T01:59Z'), 0, 'not before 02:00');
  assert.equal((await jobs()).length, 0);
  assert.equal(await due('2026-12-05T02:00:30Z'), 1);
  assert.equal(await due('2026-12-05T02:01Z'), 0, 'a second tick in the period queues nothing');
  assert.equal(await due('2026-12-05T23:59Z'), 0);
  const [j] = await jobs();
  assert.equal(j.requester, 'L1@mac');
  assert.equal(j.ref, 'main');
  assert.equal(j.sha, '0'.repeat(40), 'the runner resolves the ref when it runs it');
  assert.equal(j.recipe, 'test');
  assert.deepEqual(j.params, { files: ['a.test.ts'] });
  assert.equal(j.pos, null, 'at the back of the queue, like any new job');
  assert.equal(await due('2026-12-06T02:00Z'), 1, 'the next day again');
  assert.equal((await jobs()).length, 2);
  void s;
});

test('concurrent adds of the same schedule leave one definition', async () => {
  const { session, add, sql } = await setup();
  let duplicate: Promise<unknown>;
  await session.begin(async (tx: any) => {
    await tx`select cb.schedule_add('demo', 'test', '02:00', actor => 'L1@mac')`;
    duplicate = add('A1@mac').then(() => null, (err: Error) => err.message);
    await sleep(300);
  });
  assert.match(String(await duplicate!), /already scheduled as #/);
  assert.equal((await sql`select id from cb.schedules`).length, 1);
});

test('a single live runner must accept both the job parameters and its ref or train capability', async () => {
  const { sql } = await setup(['ref', 'train']);
  const other = conn('cb-runner/other');
  await other`select cb.runner_hello('other', 'http://127.0.0.1:2', '[{"project":"demo","recipe":"test","params":{"files":{"max":4}},"db":false}]'::jsonb)`;
  for (const train of [true, false]) {
    const need = (n: number) => sql`select cb._need_runner('demo', 'main', 'test',
      ${sql.json({ files: Array(n).fill('a.ts') })}::jsonb, train => ${train}, ref => ${train ? null : 'main'})`;
    await assert.rejects(need(4), refusal(/parameters/));
    await need(3);
  }
});

test('two ticks at once queue the period once', async () => {
  const { made, due, jobs } = await setup();
  await made();
  const a = conn('cb-web'), b = conn('cb-web');
  let second: Promise<number> | null = null;
  await a.begin(async (tx: any) => {
    assert.equal(await due('2026-12-05T02:05Z', tx), 1);
    second = due('2026-12-05T02:05Z', b); // waits on the first tick's period row
    await sleep(300);
  });
  assert.equal(await second, 0);
  assert.equal((await jobs()).length, 1);
});

test('a schedule made after today\'s time first runs tomorrow', async () => {
  const { sql, add, due, jobs } = await setup();
  const s = await add('L1@mac', '02:00');
  await sql`update cb.schedules set created_at = '2026-12-05T09:00Z' where id = ${s.id}`;
  assert.equal(await due('2026-12-05T09:01Z'), 0);
  assert.equal((await jobs()).length, 0);
  assert.equal(await due('2026-12-06T02:00Z'), 1);
});

test('the time is read in the schedule\'s zone', async () => {
  const { made, due } = await setup();
  await made('L1@mac', '02:00', { tz: 'Asia/Riyadh' }); // UTC+3: 23:00Z the day before
  assert.equal(await due('2026-12-04T22:59Z'), 0);
  assert.equal(await due('2026-12-04T23:00:30Z'), 1);
  assert.equal(await due('2026-12-05T02:00Z'), 0, 'the same Riyadh day');
});

test('a ref job goes only to a runner that says it runs ref jobs', async () => {
  const { pc, made, due } = await setup(['pr']);
  await made();
  await due('2026-12-05T02:00Z');
  assert.equal((await pc`select cb.job_claim('pc', true) as j`)[0].j, null, 'an older runner leaves it');
  await pc`select cb.runner_hello('pc', 'http://127.0.0.1:1', ${pc.json([{ project: 'demo', recipe: 'test', params: { files: { max: 3 } }, db: false }] as any)}, caps => ${pc.json(['pr', 'ref'] as any)})`;
  assert.ok((await pc`select cb.job_claim('pc', true) as j`)[0].j, 'one that says ref takes it');
});

test('a failed job files one bug card to the lead; another failure does not file a second; a pass resets it', async () => {
  const { sql, made, due, finish, bugs } = await setup();
  const s = await made();
  await due('2026-12-05T02:00Z');
  const j1 = await finish('failed');
  let b = await bugs();
  assert.equal(b.length, 1);
  assert.equal(b[0].project, 'demo');
  assert.equal(b[0].assignee, 'L1@mac', 'the project\'s one lead seat');
  assert.match(b[0].title, /scheduled test on main failed/i);
  assert.match(b[0].body, new RegExp(`job #${j1.id}\\b`));
  assert.match(b[0].body, new RegExp(`Schedule #${s.id}\\b`));
  assert.equal(b[0].created_by, 'board');
  assert.equal((await sql`select bug_id from cb.schedules where id = ${s.id}`)[0].bug_id, b[0].id);
  await due('2026-12-06T02:00Z');
  const j2 = await finish('error');
  b = await bugs();
  assert.equal(b.length, 1, 'no second card while the first failure stands');
  const notes = await sql`select summary from cb.events where task_id = ${b[0].id} and kind = 'note' order by id`;
  assert.ok(notes.some((n: any) => n.summary.includes(`job #${j2.id}`)), 'the next failure is logged on the card');
  await due('2026-12-07T02:00Z');
  await finish('passed');
  assert.equal((await sql`select bug_id from cb.schedules where id = ${s.id}`)[0].bug_id, null);
  await due('2026-12-08T02:00Z');
  await finish('failed');
  assert.equal((await bugs()).length, 2, 'a failure after a pass files a new card');
});

test('scheduled failure and recovery writes restore the caller, including when a recovery note fails', async () => {
  const { pc, sql, made, due } = await setup();
  const schedule = await made();
  for (const [day, state] of [[5, 'failed'], [6, 'failed'], [7, 'passed'], [8, 'passed']] as const) {
    await due(`2026-12-0${day}T02:00Z`);
    await pc.begin(async (tx: any) => {
      const [{ j }] = await tx`select cb.job_claim('pc', true) as j`;
      await tx`select set_config('cb.actor', 'runner', true)`;
      if (day === 7) await tx`alter table cb.events add constraint reject_test_note
        check (summary not like 'schedule % passed again:%') not valid`;
      await tx`update cb.jobs set state = ${state} where id = ${j.id}`;
      assert.equal((await tx`select current_setting('cb.actor') as actor`)[0].actor, 'runner');
      if (day === 7) await tx`alter table cb.events drop constraint reject_test_note`;
      const [{ bug_id }] = await tx`select bug_id from cb.schedules where id = ${schedule.id}`;
      assert.equal(bug_id === null, day === 8);
    });
  }
  const notes = await sql`select actor from cb.events where kind = 'note' and summary like ${'schedule #' + schedule.id + ' % again:%'}`;
  assert.deepEqual(notes.map((n: any) => n.actor), ['board', 'board']);
});

test('a recipe gone at queue time files the bug card, with no job', async () => {
  const { pc, made, due, jobs, bugs } = await setup();
  await made();
  await pc`select cb.runner_hello('pc', 'http://127.0.0.1:1', '[]'::jsonb, caps => ${pc.json(['pr', 'ref'] as any)})`;
  assert.equal(await due('2026-12-05T02:00Z'), 0);
  assert.equal((await jobs()).length, 0);
  const b = await bugs();
  assert.equal(b.length, 1);
  assert.match(b[0].body, /could not be queued: no recipe test for demo/);
});

test('a project that gets no work skips its period: no job, no card', async () => {
  const { sql, made, due, jobs, bugs } = await setup();
  await made();
  await sql`update cb.projects set state = 'disabled' where slug = 'demo'`;
  assert.equal(await due('2026-12-05T02:00Z'), 0);
  assert.equal((await jobs()).length, 0);
  assert.equal((await bugs()).length, 0);
  await sql`update cb.projects set state = 'enabled' where slug = 'demo'`;
  assert.equal(await due('2026-12-05T02:30Z'), 0, 'the skipped period stays skipped');
});

test('cb schedule add, list and rm from the lead\'s pane; help names each', async () => {
  const { sql } = await setup();
  const env = { HERDR_PANE_ID: 'p1', CB_MACHINE: 'mac', CB_ACTOR: '' };
  const r = runCb(['schedule', 'add', 'demo', 'test', '--at', '02:00', '--tz', 'UTC', '--files', 'a.test.ts'], env);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /schedule #\d+: demo test on main every day at 02:00 UTC \(files: a\.test\.ts\), next \d{4}-\d\d-\d\d \d\d:\d\dZ, as L1@mac/);
  const [{ id, params }] = await sql`select id, params from cb.schedules`;
  assert.deepEqual(params, { files: ['a.test.ts'] });
  const l = runCb(['schedule', 'list', 'demo'], env);
  assert.equal(l.code, 0, l.err);
  assert.match(l.out, new RegExp(`#${id} demo test on main every day at 02:00 UTC .*by L1@mac`));
  const bad = runCb(['schedule', 'add', 'demo', 'test'], env);
  assert.notEqual(bad.code, 0);
  assert.match(bad.err, /--at HH:MM/);
  const rm = runCb(['schedule', 'rm', String(id)], env);
  assert.equal(rm.code, 0, rm.err);
  assert.match(rm.out, new RegExp(`schedule #${id} removed`));
  assert.match(runCb(['schedule', 'list'], env).out, /no schedule/);
  assert.match(JSON.stringify(help('schedule')), /cb schedule add <project> <recipe> --at HH:MM/);
  assert.doesNotMatch(JSON.stringify(help('schedule')), /or Ahmed/, 'rv444: the page does not offer add or rm, so help does not promise Ahmed them');
});

test('a done or cancelled failure card counts as cleared: the next failure files a new card (rv444)', async () => {
  const { sql, made, due, finish, bugs } = await setup();
  const s = await made();
  for (const [day, close] of [['05', 'done'], ['06', 'cancelled']] as const) {
    await due(`2026-12-${day}T02:00Z`);
    await finish('failed');
    const b = (await bugs()).at(-1);
    await sql`update cb.tasks set status = ${close} where id = ${b.id}`;
  }
  await due('2026-12-07T02:00Z');
  await finish('failed');
  const b = await bugs();
  assert.equal(b.length, 3, 'one card per failure after its card was closed');
  assert.equal((await sql`select bug_id from cb.schedules where id = ${s.id}`)[0].bug_id, b[2].id);
});

test('a runner restart is not a scheduled failure, and a job that is not scheduled never reaches the trigger (rv444)', async () => {
  const { sql, pc, made, due, bugs } = await setup();
  await made();
  await due('2026-12-05T02:00Z');
  const [{ j }] = await pc`select cb.job_claim('pc', true) as j`;
  await sql`update cb.jobs set state = 'error', summary = 'error: runner restarted', finished_at = now() where id = ${j.id}`;
  assert.equal((await bugs()).length, 0, 'a restart files no card');
  const [{ def }] = await sql`select pg_get_triggerdef(oid) as def from pg_trigger where tgname = 'jobs_schedule_result'`;
  assert.match(def, /new\.ref IS NOT NULL/i);
  assert.match(def, /'error: runner restarted'/);
});

test('one bad schedule writes a note and does not stop the others (rv444)', async () => {
  const { sql, made, due, jobs } = await setup();
  const bad = await made('L1@mac', '01:00');
  await made('A1@mac', '02:00', { ref: 'release/2' });
  await sql`update cb.schedules set tz = 'Mars/Base' where id = ${bad.id}`; // a zone Postgres no longer knows
  assert.equal(await due('2026-12-05T02:30Z'), 1, 'the good one is queued');
  assert.deepEqual((await jobs()).map((j: any) => j.ref), ['release/2']);
  const [r] = await sql`select note, job_id from cb.schedule_runs where schedule_id = ${bad.id}`;
  assert.equal(r?.job_id ?? null, null);
  assert.match(r?.note ?? '', /could not be read: .*Mars\/Base/);
});

test('run again on a ref job needs a live runner that resolves a ref (rv444)', async () => {
  const { sql, pc, made, due, finish } = await setup();
  await made();
  await due('2026-12-05T02:00Z');
  const j = await finish('failed');
  await pc`select cb.runner_hello('pc', 'http://127.0.0.1:1', ${pc.json([{ project: 'demo', recipe: 'test', params: { files: { max: 3 } }, db: false }] as any)}, caps => ${pc.json(['pr'] as any)})`;
  await assert.rejects(sql`select cb.job_retry(${j.id}::bigint, 'ahmed')`, refusal(/runs branch jobs/));
  // the call names its arguments: 431 and 443 add booleans after pr, and a positional call crosses them
  const schema = (await import('node:fs')).readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
  for (const call of schema.match(/perform cb\._need_runner\([^;]*\);/g) ?? []) assert.match(call, /ref => /, call);
});

// R4 on PR 791: cb.job_pin (#6712) is a third caller of cb._need_runner; moving a scheduled branch job to a runner that cannot resolve a branch
// would leave it queued for good (job_claim skips it, and the pin keeps the capable runner off it)
test('moving a queued branch job to another runner needs that runner to run branch jobs (R4, PR 791)', async () => {
  const { sql, pc, made, due } = await setup();
  const old = conn('cb-runner/old');
  await old`select cb.runner_hello('old', 'http://127.0.0.1:1', ${old.json([{ project: 'demo', recipe: 'test', params: { files: { max: 3 } }, db: false }] as any)}, caps => ${old.json(['pr'] as any)})`;
  await made();
  await due('2026-12-05T02:00Z');
  const [j] = await sql`select id, ref from cb.jobs where state = 'queued'`;
  assert.equal(j.ref, 'main', 'a scheduled job is a branch job');
  await assert.rejects(sql`select cb.job_pin(${j.id}::bigint, 'old', 'L1@mac')`, refusal(/old does not run branch jobs yet \(it is on an older runner version\)/));
  await assert.rejects(sql`select cb.job_pin(${j.id}::bigint, 'nowhere', 'L1@mac')`, refusal(/no runner named nowhere/));
  assert.equal((await sql`select pin from cb.jobs where id = ${j.id}`)[0].pin, null, 'refused: the job is unchanged');
  const [{ r }] = await sql`select cb.job_pin(${j.id}::bigint, 'pc', 'L1@mac') as r`;
  assert.equal(r.changed, true);
  assert.equal((await sql`select pin from cb.jobs where id = ${j.id}`)[0].pin, 'pc');
  const [{ c }] = await pc`select cb.job_claim('pc', true) as c`;
  assert.equal(Number(c.id), Number(j.id), 'the capable runner takes it');
});

test('--mine-stale leaves a job of another branch: a ref job is superseded only by a job of the same ref (rv444)', async () => {
  const { sql } = await setup();
  const ins = (sha: string, ref: string | null) => sql`insert into cb.jobs (project, recipe, params, sha, requester, ref)
    values ('demo', 'test', '{}', ${sha}, 'L1@mac', ${ref}) returning id`.then((r: any) => Number(r[0].id));
  const a = await ins('a'.repeat(40), null), b = await ins('0'.repeat(40), 'main'), c = await ins('0'.repeat(40), 'release/2');
  const d = await ins('b'.repeat(40), null);
  await sql`select cb.job_cancel_many(stale => true, actor => 'L1@mac')`;
  const left = (await sql`select id from cb.jobs where state = 'queued' order by id`).map((r: any) => Number(r.id));
  assert.deepEqual(left, [b, c, d], 'only the commit job a newer commit job covers goes');
  void a;
});

// #6676: the Runners page reads the schedules with the queue; the runner records the commit a ref job resolved to
test('the runner queue lists the schedules, a project\'s only when one is named', async () => {
  const { sql, made, due, finish, bugs } = await setup();
  await sql`select cb.ensure_project('other')`;
  const s = await made();
  await sql`insert into cb.schedules (project, recipe, at_time, created_by) values ('other', 'x', '03:00', 'ahmed')`;
  const [{ q }] = await sql`select cb.runner_queue('demo') as q`;
  assert.deepEqual(q.schedules.map((x: any) => [x.id, x.project, x.at, x.created_by]), [[s.id, 'demo', '02:00', 'L1@mac']]);
  const [{ all }] = await sql`select cb.runner_queue() as all`;
  assert.equal(all.schedules.length, 2);
  await due('2026-12-05T02:00Z');
  await finish('failed');
  const [bug] = await bugs();
  const card = async () => (await sql`select cb.runner_queue('demo') as q`)[0].q.schedules[0].bug_id;
  assert.equal(await card(), Number(bug.id));
  await sql`update cb.tasks set status = 'done' where id = ${bug.id}`;
  assert.equal(await card(), null);
});

test('the runner records the commit a ref job resolved to, once, for its own running job only', async () => {
  const { sql, pc, session, made, due } = await setup();
  await made();
  await due('2026-12-05T02:00Z');
  const [{ j }] = await pc`select cb.job_claim('pc', true) as j`;
  const full = 'abcdef1234567890abcdef1234567890abcdef12';
  await assert.rejects(session`select cb.job_resolved(${j.id}::bigint, 'pc', ${full})`, refusal(/only the runner/));
  assert.equal((await pc`select cb.job_resolved(${j.id}::bigint, 'other', ${full}) as ok`)[0].ok, false, 'not its job');
  await assert.rejects(pc`select cb.job_resolved(${j.id}::bigint, 'pc', 'abc')`, refusal(/a full commit sha/));
  assert.equal((await pc`select cb.job_resolved(${j.id}::bigint, 'pc', ${full}) as ok`)[0].ok, true);
  assert.equal((await pc`select cb.job_resolved(${j.id}::bigint, 'pc', ${'1'.repeat(40)}) as ok`)[0].ok, false, 'once');
  assert.equal((await sql`select sha from cb.jobs where id = ${j.id}`)[0].sha, full);
  assert.equal((await pc`select cb.job_requeue(${j.id}, 'pc', 'try again') as r`)[0].r, 'queued');
  assert.equal((await sql`select sha from cb.jobs where id = ${j.id}`)[0].sha, '0'.repeat(40));
  const [{ j: retry }] = await pc`select cb.job_claim('pc', true) as j`;
  const next = 'fedcba' + full.slice(6);
  assert.equal((await pc`select cb.job_resolved(${j.id}, 'pc', ${next}, ${retry.claim_no}) as ok`)[0].ok, true);
  await pc`select cb.job_finish(${j.id}::bigint, 'pc', 'passed', 0, 'ok', false, ${retry.claim_no})`;
  const [m] = await sql`select summary from cb.events where kind = 'message' and summary like ${`job #${j.id} %`}`;
  assert.match(m.summary, new RegExp(`^job #${j.id} test at main \\(fedcba1\\): passed`));
  // run again: the branch as it is then, so the commit is read again
  const [{ n }] = await sql`select cb.job_retry(${j.id}::bigint, 'ahmed') as n`;
  assert.deepEqual({ ...(await sql`select sha, ref from cb.jobs where id = ${n.id}`)[0] }, { sha: '0'.repeat(40), ref: 'main' });
  await sql`update cb.jobs set state = 'cancelled' where id = ${n.id}`;
  // a plain job is never touched
  const [{ r }] = await session`select cb.job_add('demo', 'test', 'abcdef1', '{"files": []}'::jsonb, null, 'L1@mac') as r`;
  await pc`select cb.job_claim('pc', true)`;
  assert.equal((await pc`select cb.job_resolved(${r.id}::bigint, 'pc', ${full}) as ok`)[0].ok, false);
});
