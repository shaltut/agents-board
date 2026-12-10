// #6388 part 1: cb run --runner <machine> pins a job to one runner. Refused at queue time when that runner is not live or
// does not offer the recipe; no other runner claims it; a retry keeps the pin.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { postgres, freshDb, TEST_URL } from './helpers.ts';
import { runCb } from './cb-run.ts';
import { help } from '../cli/help.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
const conn = (app: string) => { const c = postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: app } }); clients.push(c); return c; };
const refusal = (re: RegExp) => (e: any) => { assert.match(String(e.message), re); return true; };

// two runners offering demo's test; the Mac one also offers a recipe the PC one does not
// prRunners: the runners that say in their hello that they run PR jobs (#6388 part 2); the others are old-style
async function setup(prRunners: string[] = ['pc', 'mac'], t?: { after: (fn: () => Promise<unknown>) => void }) {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`update cb.projects set squad = '{"roles": {"builder": {}}}'::jsonb where slug = 'demo'`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values ('mac','p2','B1@mac','demo','builder')`;
  const pc = conn('cb-runner/pc'), mac = conn('cb-runner/mac');
  const test = { project: 'demo', recipe: 'test', params: {}, db: false };
  // #6652: a runner runs PR jobs when it builds the merge itself (localmerge)
  const caps = (c: any, name: string) => (prRunners.includes(name) ? c.json(['pr', 'localmerge']) : null);
  await pc`select cb.runner_hello('pc', 'http://127.0.0.1:1', ${pc.json([test] as any)}, caps => ${caps(pc, 'pc')})`;
  await mac`select cb.runner_hello('mac', 'http://127.0.0.1:1', ${mac.json([test, { project: 'demo', recipe: 'itest', params: {}, db: true }] as any)}, caps => ${caps(mac, 'mac')})`;
  const session = conn('claude-session');
  // #6802: each call a check of its own (its own sha): the board returns the job already queued for the same check, whatever the pin
  let n = 0;
  const add = (pin: string | null, recipe = 'test') =>
    session`select cb.job_add('demo', ${recipe}, ${'abcdef' + (++n).toString(16).padStart(2, '0')}, '{}'::jsonb, null, 'B1@mac', null, ${pin}) as r`.then((r: any) => r[0].r);
  // R4 (PR 746): a test that is done lets its four connections go, as the private Postgres of a Windows run allows few at once
  t?.after(() => Promise.all([sql, pc, mac, session].map((c) => c.end())));
  return { sql, pc, mac, session, add };
}

test('a pinned job is taken only by its runner; an unpinned one by either', async () => {
  const { sql, pc, mac, add } = await setup();
  const r = await add('mac');
  assert.equal(r.pin, 'mac');
  assert.equal((await pc`select cb.job_claim('pc', true) as j`)[0].j, null, 'the PC runner leaves it');
  const [{ j }] = await mac`select cb.job_claim('mac', true) as j`;
  assert.equal(j.id, r.id);
  assert.equal(j.runner, 'mac');
  assert.equal((await sql`select pin from cb.jobs where id = ${r.id}`)[0].pin, 'mac');
  const free = await add(null);
  assert.equal(free.pin ?? null, null);
  assert.equal((await pc`select cb.job_claim('pc', true) as j`)[0].j.id, free.id);
});

test('a pinned job waits behind nothing it should not: the other runner takes the next unpinned job past it', async () => {
  const { pc, add } = await setup();
  const pinned = await add('mac');
  const free = await add(null);
  assert.equal((await pc`select cb.job_claim('pc', true) as j`)[0].j.id, free.id, 'the pinned job ahead of it is not taken');
  assert.ok(pinned.id < free.id);
});

test('#7147: a runner takes its pinned work before work another live runner can take', async () => {
  const { mac, pc, add } = await setup();
  const shareable = await add(null);
  const macOnly = await add(null, 'itest');
  const pinned = await add('mac');
  assert.equal(pinned.ahead, 1, 'only the mac-exclusive recipe is ahead on mac');
  assert.equal((await mac`select cb.job_claim('mac', true) as j`)[0].j.id, macOnly.id, 'the earlier exclusive recipe keeps its place');
  assert.equal((await mac`select cb.job_claim('mac', true) as j`)[0].j.id, pinned.id);
  assert.equal((await pc`select cb.job_claim('pc', true) as j`)[0].j.id, shareable.id);
});

test('#7147: an unpinned PR keeps its place when the other runner lacks merge support', async () => {
  const { mac, add, session } = await setup(['mac']);
  const [{ j }] = await session`select cb.job_add('demo', 'test', null, '{}'::jsonb, null, 'B1@mac', null, null, 12) as j`;
  await add('mac');
  assert.equal((await mac`select cb.job_claim('mac', true) as j`)[0].j.id, j.id);
});

test('a pin is refused at queue time: unknown runner, not live, paused, or no such recipe', async () => {
  const { sql, add } = await setup();
  await assert.rejects(add('nowhere'), refusal(/no runner named nowhere: cb jobs lists the runners/));
  await assert.rejects(add('pc', 'itest'), refusal(/pc does not offer itest for demo/));
  await sql`update cb.runners set last_seen = now() - interval '2 minutes' where name = 'mac'`;
  await assert.rejects(add('mac'), refusal(/mac is not live \(no beat in 90 s, paused or draining\)/));
  await sql`update cb.runners set last_seen = now() where name = 'mac'`;
  await sql`select cb.runner_set('mac', 'paused', 'ahmed')`;
  await assert.rejects(add('mac'), refusal(/mac is not live/));
  assert.equal((await sql`select count(*)::int n from cb.jobs`)[0].n, 0);
});

test('a retry of a pinned job is pinned to the same runner', async () => {
  const { sql, mac, add } = await setup();
  const r = await add('mac');
  await mac`select cb.job_claim('mac', true)`;
  await sql`update cb.jobs set state = 'failed', finished_at = now() where id = ${r.id}`;
  const [{ n }] = await sql`select cb.job_retry(${r.id}::bigint, 'ahmed') as n`;
  assert.equal(n.pin, 'mac');
  assert.equal((await sql`select pin from cb.jobs where id = ${n.id}`)[0].pin, 'mac');
});

test('cb run --runner pins the job and says so; cb jobs shows the pin; help names the flag', async () => {
  const { sql } = await setup();
  const env = { HERDR_PANE_ID: 'p2', CB_MACHINE: 'mac', CB_ACTOR: '' };
  const r = runCb(['run', 'test', '--sha', 'abcdef1', '--runner', 'mac'], env);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /job #\d+ queued \(\d+ ahead\), pinned to mac/);
  assert.match(runCb(['jobs', 'demo'], env).out, /queued demo test at abcdef1 by B1@mac, pinned to mac/);
  const bad = runCb(['run', 'test', '--sha', 'abcdef1', '--runner', 'nowhere'], env);
  assert.notEqual(bad.code, 0);
  assert.match(bad.err, /no runner named nowhere/);
  assert.equal((await sql`select count(*)::int n from cb.jobs`)[0].n, 1);
  assert.match(JSON.stringify(help('run')), /--runner <machine>/);
});

// #6388 part 2 (the board's and the CLI's side; the runner's fetch and trust gate are in test/runner.test.ts)
test('a PR job needs no sha, shows as the PR, and a retry keeps its number', async () => {
  const { sql, mac, session } = await setup();
  const r = (await session`select cb.job_add('demo', 'test', null, '{}'::jsonb, null, 'B1@mac', null, null, 12) as r`)[0].r;
  assert.equal(r.pr, 12);
  const row = (await sql`select sha, pr from cb.jobs where id = ${r.id}`)[0];
  assert.equal(row.pr, 12);
  assert.match(row.sha, /^0{40}$/);
  await assert.rejects(session`select cb.job_add('demo', 'test', null, '{}'::jsonb, null, 'B1@mac', null, null, 0)`, refusal(/pr must be a pull request number/));
  await assert.rejects(session`select cb.job_add('demo', 'test', null, '{}'::jsonb, null, 'B1@mac')`, refusal(/sha must be 7 to 40 hex characters/));
  await mac`select cb.job_claim('mac', true)`;
  await sql`update cb.jobs set state = 'failed', finished_at = now() where id = ${r.id}`;
  const [{ n }] = await sql`select cb.job_retry(${r.id}::bigint, 'ahmed') as n`;
  assert.equal(n.pr, 12);
});

test('cb run --pr and --ref queue a PR job; a bad ref or no commit at all is refused in words', async () => {
  const { sql } = await setup();
  const env = { HERDR_PANE_ID: 'p2', CB_MACHINE: 'mac', CB_ACTOR: '' };
  const a = runCb(['run', 'test', '--pr', '12'], env);
  assert.equal(a.code, 0, a.err);
  assert.match(a.out, /^job #\d+ queued \(\d+ ahead\)/);
  const b = runCb(['run', 'test', '--ref', 'refs/pull/13/merge'], env);
  assert.equal(b.code, 0, b.err);
  assert.deepEqual((await sql`select pr from cb.jobs order by id`).map((x: any) => x.pr), [12, 13]);
  assert.match(runCb(['jobs', 'demo'], env).out, /queued demo test at PR #12 by B1@mac/);
  assert.match(runCb(['run', 'test', '--ref', 'refs/heads/main'], env).err, /--ref takes a pull request merge ref, refs\/pull\/<number>\/merge/);
  assert.match(runCb(['run', 'test', '--pr', '12', '--ref', 'refs/pull/13/merge'], env).err, /name different pull requests/);
  assert.match(runCb(['run', 'test', '--pr', 'abc'], env).err, /--pr needs a pull request number/);
  assert.match(runCb(['run', 'test'], env).err, /give the commit: --sha <sha>.*or a pull request: --pr <number>/);
  assert.match(JSON.stringify(help('run')), /--pr <number>/);
});

// round 2 (PR 427 review): a pinned job whose runner stops, or stops offering the recipe, must not wait for it unseen
test('cb run --wait on a pinned job ends with words when the runner stops beating mid-wait', { timeout: 20_000 }, async () => {
  const { sql, session } = await setup();
  const { runCmd } = await import('../cli/jobs.ts');
  const waiting = runCmd(session, { recipe: 'test', sha: 'abcdef1', project: 'demo', pin: 'mac', params: {}, wait: true, actor: 'B1@mac', pollMs: 40 });
  // wait until the job is queued, not a fixed delay (#6627): under load the queueing took longer than 250 ms, so the
  // runner was marked stale first and job_add refused it as not live
  for (const until = Date.now() + 15_000; (await sql`select 1 from cb.jobs where project = 'demo' and pin = 'mac' and state = 'queued'`).length === 0;) {
    assert.ok(Date.now() < until, 'the job was never queued');
    await new Promise((r) => setTimeout(r, 25));
  }
  await sql`update cb.runners set last_seen = now() - interval '2 minutes' where name = 'mac'`;
  const r = await waiting;
  assert.equal(r.code, 1);
  assert.match(r.out, /job #\d+ is pinned to mac, which is not live: cb job move \d+ --unpin \(any runner that offers it takes it\) or cb job move \d+ --runner <a live runner from cb jobs>/);
});

test('cb run --wait on a pinned job ends with words when the runner no longer offers the recipe', { timeout: 20_000 }, async () => {
  const { sql, session } = await setup();
  const { runCmd } = await import('../cli/jobs.ts');
  const waiting = runCmd(session, { recipe: 'test', sha: 'abcdef1', project: 'demo', pin: 'mac', params: {}, wait: true, actor: 'B1@mac', pollMs: 40 });
  // wait for the job to be queued, not a fixed delay (#6434): on a loaded PC the queueing took longer than that, and the recipe went
  // before the job did, so job_add refused it
  for (const until = Date.now() + 15_000; (await sql`select 1 from cb.jobs where project = 'demo' and pin = 'mac' and state = 'queued'`).length === 0;) {
    assert.ok(Date.now() < until, 'the job was never queued');
    await new Promise((r) => setTimeout(r, 25));
  }
  await sql`delete from cb.runner_recipes where runner = 'mac' and recipe = 'test'`;
  const r = await waiting;
  assert.equal(r.code, 1);
  assert.match(r.out, /job #\d+ is pinned to mac, which no longer offers test: cb job move \d+ --unpin \(any runner that offers it takes it\) or cb job move \d+ --runner <a live runner from cb jobs>/);
});

test('cb jobs says on a queued pinned job that its runner is not live, or lacks the recipe; a live pin is as before', async () => {
  const { sql, add, session } = await setup();
  const { jobsCmd } = await import('../cli/jobs.ts');
  await add('mac');
  assert.match((await jobsCmd(session, 'demo')).out, /queued demo test at abcdef0 by B1@mac, pinned to mac(?!:)/); // the helper's sha abcdef01
  await sql`update cb.runners set last_seen = now() - interval '2 minutes' where name = 'mac'`;
  const down = (await jobsCmd(session, 'demo')).out;
  assert.match(down, /pinned to mac: not live/);
  await sql`update cb.runners set last_seen = now() where name = 'mac'`;
  await sql`delete from cb.runner_recipes where runner = 'mac' and recipe = 'test'`;
  assert.match((await jobsCmd(session, 'demo')).out, /pinned to mac: no longer offers test/);
});

test('a retry of a pinned job whose runner is down says what the seat can do', async () => {
  const { sql, mac, add } = await setup();
  const r = await add('mac');
  await mac`select cb.job_claim('mac', true)`;
  await sql`update cb.jobs set state = 'failed', finished_at = now() where id = ${r.id}`;
  await sql`update cb.runners set last_seen = now() - interval '2 minutes' where name = 'mac'`;
  await assert.rejects(sql`select cb.job_retry(${r.id}::bigint, 'ahmed')`,
    refusal(new RegExp(`job #${r.id} was pinned to mac, which cannot take it now .*mac is not live.*: cb run it again without --runner, or on a live runner`)));
});

test('the ahead count of a pinned job leaves out jobs pinned to another runner', async () => {
  const { add } = await setup();
  await add('pc');
  await add('pc');
  const m = await add('mac');
  assert.equal(m.ahead, 0, 'two jobs pinned to pc are not ahead of a job pinned to mac');
  const u = await add(null);
  assert.equal(u.ahead, 3, 'an unpinned job counts every job before it');
});

// round 2 (PR 428 review): the schema is ahead of the runners for a while, and an old runner reads the sha and ignores the PR
test('a PR job refuses a sha, in the board and in the CLI, saying it runs its head merged on the current main', async () => {
  const { session } = await setup();
  await assert.rejects(session`select cb.job_add('demo', 'test', 'abcdef1', '{}'::jsonb, null, 'B1@mac', null, null, 12)`,
    refusal(/a PR job runs its head merged on the current main, not a commit: leave --sha out/));
  const env = { HERDR_PANE_ID: 'p2', CB_MACHINE: 'mac', CB_ACTOR: '' };
  for (const args of [['--pr', '12'], ['--ref', 'refs/pull/12/merge']]) {
    const r = runCb(['run', 'test', '--sha', 'abcdef1', ...args], env);
    assert.notEqual(r.code, 0);
    assert.match(r.err, /a PR job runs its head merged on the current main, not a commit: leave --sha out/);
  }
});

test('an old-style runner (no capability in its hello) never claims a PR job, and still claims an ordinary one', async () => {
  const { sql, pc, mac, add, session } = await setup(['pc']);
  const pr = (await session`select cb.job_add('demo', 'test', null, '{}'::jsonb, null, 'B1@mac', null, null, 12) as r`)[0].r;
  assert.equal((await mac`select cb.job_claim('mac', true) as c`)[0].c, null, 'mac is old: the PR job is not its');
  const o = await add(null);
  assert.equal((await mac`select cb.job_claim('mac', true) as c`)[0].c?.id, o.id, 'an ordinary job is still its');
  assert.equal((await pc`select cb.job_claim('pc', true) as c`)[0].c?.id, pr.id, 'the capable runner takes the PR job');
  assert.equal((await sql`select count(*)::int n from cb.jobs where state = 'running'`)[0].n, 2);
});

test('a PR job with no live runner that runs PR jobs is refused at queue time; a pinned one needs that runner capable', async () => {
  const none = await setup([]);
  await assert.rejects(none.session`select cb.job_add('demo', 'test', null, '{}'::jsonb, null, 'B1@mac', null, null, 12)`,
    refusal(/no live runner of demo runs PR jobs yet .*queue it with --sha/));
  assert.equal((await none.sql`select count(*)::int n from cb.jobs`)[0].n, 0);
  const some = await setup(['pc']);
  await assert.rejects(some.session`select cb.job_add('demo', 'test', null, '{}'::jsonb, null, 'B1@mac', null, 'mac', 12)`,
    refusal(/mac does not run PR jobs yet/));
  const ok = (await some.session`select cb.job_add('demo', 'test', null, '{}'::jsonb, null, 'B1@mac', null, 'pc', 12) as r`)[0].r;
  assert.equal(ok.pin, 'pc');
  // a capable runner that stopped beating does not count
  await some.sql`update cb.runners set last_seen = now() - interval '2 minutes' where name = 'pc'`;
  await assert.rejects(some.session`select cb.job_add('demo', 'test', null, '{}'::jsonb, null, 'B1@mac', null, null, 13)`, refusal(/no runner is live|runs PR jobs yet/));
});

// #6411: a pinned job still queued past 90 s because its runner is gone (not live) or no longer offers the recipe: its requester
// is told once, with the cancel-and-requeue step (cb.job_pins_due, on the board's minute tick). A seat that queued without
// --wait and never looks hears it.
test('a pinned job stuck past 90 s on a gone runner, or one without the recipe, tells its requester once', async () => {
  const { sql, add } = await setup();
  const told = async (id: number) => (await sql`select data->>'to' as who, summary from cb.events
    where kind = 'message' and actor = 'runner' and summary like ${`job #${id} %`}`) as any[];
  const gone = await add('mac'), offered = await add('mac'), fresh = await add('pc'), lacks = await add('mac');
  await sql`update cb.jobs set created_at = now() - interval '2 minutes' where id in (${gone.id}, ${offered.id}, ${lacks.id})`;
  // within 90 s, or the runner live and offering it: nothing to say
  assert.equal((await sql`select cb.job_pins_due() as n`)[0].n, 0);
  // the Mac runner stops beating; the PC one is fine (and its job is young)
  await sql`update cb.runners set last_seen = now() - interval '5 minutes' where name = 'mac'`;
  await sql`update cb.runners set last_seen = now() - interval '5 minutes' where name = 'pc'`;
  assert.equal((await sql`select cb.job_pins_due() as n`)[0].n, 3);
  const m = await told(gone.id);
  assert.equal(m.length, 1);
  assert.equal(m[0].who, 'B1@mac');
  assert.match(m[0].summary, /pinned to mac, still queued: mac is not live \(no beat in 90 s, paused or draining\)/);
  assert.match(m[0].summary, new RegExp(`cb job move ${gone.id} --unpin`));
  assert.equal((await told(fresh.id)).length, 0, 'a job queued under 90 s ago is not told yet');
  // once only, also on later ticks
  assert.equal((await sql`select cb.job_pins_due() as n`)[0].n, 0);
  assert.equal((await told(gone.id)).length, 1);
  // a live runner that no longer offers the recipe: said so
  await sql`update cb.runners set last_seen = now() where name = 'mac'`;
  const later = await add('mac'), done = await add('mac');
  await sql`delete from cb.runner_recipes where runner = 'mac' and recipe = 'test'`;
  await sql`update cb.jobs set created_at = now() - interval '2 minutes' where id = ${later.id}`;
  assert.equal((await sql`select cb.job_pins_due() as n`)[0].n, 1);
  assert.match((await told(later.id))[0].summary, /mac does not offer test for demo/);
  // a job that is no longer queued, or not pinned, is never told
  await sql`update cb.jobs set state = 'cancelled', created_at = now() - interval '2 minutes' where id = ${done.id}`;
  assert.equal((await sql`select cb.job_pins_due() as n`)[0].n, 0);
});

// #6712: a queued job's pin is cleared or changed in place (cb job move <id> --unpin | --runner <machine>): it keeps its place, and the
// new pin passes the queue-time rule (a live runner that offers the recipe with these parameters)
test('#6712: job_pin clears a pin or moves it to a live runner that offers the recipe; the job keeps its place', async (t) => {
  const { sql, pc, mac, add, session } = await setup(undefined, t);
  const first = await add('mac'), second = await add('mac');
  const [{ r }] = await session`select cb.job_pin(${second.id}, null, 'B1@mac') as r`;
  assert.deepEqual({ ...r }, { id: second.id, pin: null, was: 'mac', changed: true });
  assert.equal((await sql`select pin from cb.jobs where id = ${second.id}`)[0].pin, null);
  assert.equal((await pc`select cb.job_claim('pc', true) as j`)[0].j.id, second.id, 'the PC runner takes it now, past the Mac-only one before it');
  const [{ r: again }] = await session`select cb.job_pin(${second.id}, null, 'B1@mac') as r`.catch((e: any) => [{ r: { err: String(e.message) } }]);
  assert.match(again.err, /job #\d+ is not waiting any more/);
  const [{ r: repin }] = await session`select cb.job_pin(${first.id}, 'pc', 'B1@mac') as r`;
  assert.deepEqual({ ...repin }, { id: first.id, pin: 'pc', was: 'mac', changed: true });
  assert.equal((await mac`select cb.job_claim('mac', true) as j`)[0].j, null, 'the Mac runner leaves it');
  assert.equal((await pc`select cb.job_claim('pc', true) as j`)[0].j.id, first.id);
});

test('#6712: job_pin to what the queue-time rule refuses is refused with the same words; the pin stays', async (t) => {
  const { sql, add, session } = await setup(undefined, t);
  const j = await add('mac'), x = await add('mac', 'itest');
  const pin = (id: number, to: string | null) => session`select cb.job_pin(${id}, ${to}, 'B1@mac') as r`;
  await assert.rejects(pin(j.id, 'nowhere'), refusal(/no runner named nowhere: cb jobs lists the runners/));
  await assert.rejects(pin(x.id, 'pc'), refusal(/pc does not offer itest for demo/));
  await sql`update cb.runners set last_seen = now() - interval '2 minutes' where name = 'pc'`;
  await assert.rejects(pin(j.id, 'pc'), refusal(/pc is not live \(no beat in 90 s, paused or draining\)/));
  assert.deepEqual((await sql`select id, pin from cb.jobs where id in (${j.id}, ${x.id}) order by id`).map((r: any) => r.pin), ['mac', 'mac']);
  const [{ r: same }] = await pin(j.id, 'mac');
  assert.equal(same.changed, false, 'the same pin changes nothing');
  await sql`update cb.runners set last_seen = now() - interval '2 minutes'`;
  await assert.rejects(pin(j.id, null), refusal(/no runner is live for demo/), 'unpinned, it would wait for no one either');
});

test('#6712: job_pin is for the requester, the lead, an architect and Ahmed; a stuck-pin notice fires again for the new pin', async (t) => {
  const { sql, add, session } = await setup(undefined, t);
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values ('pc','p4','L1@pc','demo','lead'), ('mac','p9','B2@mac','demo','builder')`;
  const j = await add('mac');
  await assert.rejects(session`select cb.job_pin(${j.id}, null, 'B2@mac')`, refusal(/only the requester, the project's lead or Ahmed/));
  await session`select cb.job_pin(${j.id}, 'pc', 'L1@pc')`;
  await sql`select cb.job_pin(${j.id}, 'mac', 'ahmed')`; // the dashboard acts as Ahmed
  await sql`update cb.jobs set pin_told_at = now() where id = ${j.id}`;
  await session`select cb.job_pin(${j.id}, 'pc', 'B1@mac')`;
  assert.equal((await sql`select pin_told_at from cb.jobs where id = ${j.id}`)[0].pin_told_at, null);
  await sql`update cb.jobs set state = 'running' where id = ${j.id}`;
  await assert.rejects(session`select cb.job_pin(${j.id}, null, 'B1@mac')`, refusal(/job #\d+ is not waiting any more: it started or ended/));
  await assert.rejects(session`select cb.job_pin(99999, null, 'B1@mac')`, refusal(/no job #99999: cb jobs lists queued and running jobs/));
});

test('#6712: cb job move <id> --unpin | --runner <machine>, in help, and the stuck-pin words name it', async (t) => {
  const { add, session } = await setup(undefined, t);
  const { jobCmd } = await import('../cli/jobs.ts');
  const j = await add('mac');
  let r = await jobCmd(session, 'move', String(j.id), 'B1@mac', undefined, undefined, '', {}, { runner: 'pc' });
  assert.equal(r.out, `job #${j.id} pinned to pc (was mac)`);
  assert.deepEqual({ ...r.json }, { id: j.id, pin: 'pc', was: 'mac', changed: true });
  r = await jobCmd(session, 'move', String(j.id), 'B1@mac', undefined, undefined, '', {}, { runner: 'pc' });
  assert.equal(r.out, `job #${j.id} is already pinned to pc`);
  r = await jobCmd(session, 'move', String(j.id), 'B1@mac', undefined, undefined, '', {}, { unpin: true });
  assert.equal(r.out, `job #${j.id} is no longer pinned (was pc): any runner that offers the recipe takes it`);
  r = await jobCmd(session, 'move', String(j.id), 'B1@mac', undefined, undefined, '', {}, { unpin: true });
  assert.equal(r.out, `job #${j.id} is not pinned`);
  const usage = /usage: cb job move <id> next\|up\|down\|back \| --unpin \| --runner <machine> \(one of them\)/;
  await assert.rejects(jobCmd(session, 'move', String(j.id), 'B1@mac', undefined, 'next', '', {}, { unpin: true }), usage);
  await assert.rejects(jobCmd(session, 'move', String(j.id), 'B1@mac', undefined, undefined, '', {}, { unpin: true, runner: 'pc' }), usage);
  await assert.rejects(jobCmd(session, 'move', String(j.id), 'B1@mac', undefined, undefined, '', {}, {}), usage);
  assert.match(JSON.stringify(help('job')), /cb job move <id> --unpin/);
  assert.match(JSON.stringify(help('run')), /cb job move <id> --unpin/);
});

test('#6712: the words for a job stuck on its pin name cb job move', async (t) => {
  const { sql, add } = await setup(undefined, t);
  const j = await add('mac');
  await sql`update cb.runners set last_seen = now() - interval '5 minutes' where name = 'mac'`;
  await sql`update cb.jobs set created_at = now() - interval '2 minutes' where id = ${j.id}`;
  await sql`select cb.job_pins_due()`;
  const [m] = await sql`select summary from cb.events where kind = 'message' and actor = 'runner' and summary like ${`job #${j.id} %`}`;
  assert.match(m.summary, new RegExp(`cb job move ${j.id} --unpin`));
});

// R4's NO-GO on PR 746: a seat that followed the job (asked for the same check on the same runner, #6802) is told its end on the
// runner it asked for: changing the pin would change that for it. The follow and the change take the same queue lock
test('#6712: a job another seat follows keeps its pin: job_pin refuses, naming the follower', async (t) => {
  const { sql, add, session } = await setup(undefined, t);
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values ('mac','p9','B2@mac','demo','builder')`;
  const j = await add('mac');
  const [{ r: same }] = await session`select cb.job_add('demo', 'test', ${(await sql`select sha from cb.jobs where id = ${j.id}`)[0].sha}, '{}'::jsonb, null, 'B2@mac', null, 'mac') as r`;
  assert.equal(same.id, j.id, 'B2 follows the job');
  await assert.rejects(session`select cb.job_pin(${j.id}, 'pc', 'B1@mac')`, refusal(new RegExp(`job #${j.id} is followed by B2@mac, who asked for this check on mac: cb job cancel ${j.id} and queue it again where you want it, or ask B2@mac`)));
  await assert.rejects(session`select cb.job_pin(${j.id}, null, 'B1@mac')`, refusal(/is followed by B2@mac/));
  assert.equal((await sql`select pin from cb.jobs where id = ${j.id}`)[0].pin, 'mac');
  const [{ r: same2 }] = await session`select cb.job_pin(${j.id}, 'mac', 'B1@mac') as r`;
  assert.equal(same2.changed, false, 'the same pin changes nothing, followers or not');
});

// R4's NO-GO on PR 746 at df3ab92b: --fresh on a commit only forces a new run (#6802), so a runner without the fresh capability takes it when
// queueing; job_pin applies the same rule, not one for a PR job
test('#6712: a --fresh commit job moves to a runner that lacks the fresh capability, as queueing it there was allowed', async (t) => {
  const { sql, add, session } = await setup(undefined, t);
  const [{ r: job }] = await session`select cb.job_add('demo', 'test', 'abcdef9988', '{}'::jsonb, null, 'B1@mac', null, 'mac', null, true) as r`;
  assert.equal((await sql`select fresh from cb.jobs where id = ${job.id}`)[0].fresh, false, 'stored fresh only for a PR job');
  const [{ r }] = await session`select cb.job_pin(${job.id}, 'pc', 'B1@mac') as r`;
  assert.equal(r.pin, 'pc');
  const [{ r: un }] = await session`select cb.job_pin(${job.id}, null, 'B1@mac') as r`;
  assert.equal(un.pin, null);
  // a PR job with --fresh keeps the capability rule
  const [{ r: pr }] = await session`select cb.job_add('demo', 'test', null, '{}'::jsonb, null, 'B1@mac', null, 'mac', 12, true) as r`.catch((e: any) => [{ r: { err: String(e.message) } }]);
  assert.match(pr.err ?? '', /does not run --fresh yet/);
  assert.ok(add);
  // one rule for queueing, retrying and moving: the check itself reads --fresh on a commit as nothing
  await session`select cb._need_runner('demo', 'main', 'test', '{}'::jsonb, 'mac', null, true)`;
  await assert.rejects(session`select cb._need_runner('demo', 'main', 'test', '{}'::jsonb, 'mac', 12, true)`, refusal(/does not run --fresh yet/));
});
