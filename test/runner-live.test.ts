// #4943 (Ahmed, M170): cb run only from a squad seat, and only while a runner is live. A job queued for a runner that is
// not running sat or failed without anyone knowing, so the board refuses it and says to run the check yourself.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { postgres } from './helpers.ts';
import { freshDb, TEST_URL } from './helpers.ts';
import { runCb } from './cb-run.ts';
import { help } from '../cli/help.ts';
import { liveLine } from '../cli/jobs.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));

const RECIPES = [{ project: 'demo', recipe: 'test', params: {}, db: false }];
const conn = (app: string) => { const c = postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: app } }); clients.push(c); return c; };
const NOT_LIVE = /^no runner is live for demo: run the check yourself in your own worktree \(own CB_TEST_DB, --test-concurrency=1\)$/;
const NOT_SEAT = /is not a squad seat of demo.*run the check yourself in your own worktree \(own CB_TEST_DB, --test-concurrency=1\)/;
const refusal = (re: RegExp) => (e: any) => { assert.match(String(e.message), re); return true; };

async function setup() {
  const sql = await freshDb(); clients.push(sql); // cb-web: Ahmed's dashboard
  await sql`select cb.ensure_project('demo')`;
  await sql`update cb.projects set squad = '{"roles": {"builder": {}}}'::jsonb where slug = 'demo'`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values ('mac','p2','B1@mac','demo','builder')`;
  const runner = conn('cb-runner/test');
  await runner`select cb.runner_hello('pc', 'http://127.0.0.1:1', ${runner.json(RECIPES as any)})`;
  const session = conn('claude-session');
  const add = (actor = 'B1@mac') => session`select cb.job_add('demo', 'test', 'abcdef1', '{}'::jsonb, null, ${actor}) as r`.then((r: any) => r[0].r);
  const beatAgo = (seconds: number, name = 'pc') => sql`update cb.runners set last_seen = now() - make_interval(secs => ${seconds}) where name = ${name}`;
  const jobs = async () => (await sql`select count(*)::int as n from cb.jobs`)[0]!.n;
  return { sql, runner, session, add, beatAgo, jobs };
}

test('a squad seat queues while the runner is live', async () => {
  const { add, beatAgo, jobs } = await setup();
  await beatAgo(60);
  assert.equal((await add()).ahead, 0);
  assert.equal(await jobs(), 1);
});

test('refused with no beat, and with a beat older than 90 s: the dashboard too', async () => {
  const { sql, add, beatAgo, jobs } = await setup();
  await sql`update cb.runners set last_seen = null`;
  await assert.rejects(add(), refusal(NOT_LIVE));
  await beatAgo(91);
  await assert.rejects(add(), refusal(NOT_LIVE));
  await assert.rejects(sql`select cb.job_add('demo', 'test', 'abcdef1', '{}'::jsonb, null, 'ahmed')`, refusal(NOT_LIVE));
  assert.equal(await jobs(), 0);
});

test('refused while the runner is paused or draining', async () => {
  const { sql, add, jobs } = await setup();
  for (const mode of ['paused', 'draining']) {
    await sql`select cb.runner_set('pc', ${mode}, 'ahmed')`;
    await assert.rejects(add(), refusal(NOT_LIVE), mode);
  }
  assert.equal(await jobs(), 0);
});

test('only a live runner that offers the recipe counts', async () => {
  const { add, beatAgo } = await setup();
  const other = conn('cb-runner/test');
  await other`select cb.runner_hello('box', 'http://127.0.0.1:2', ${other.json([{ project: 'demo', recipe: 'check', params: {}, db: false }] as any)})`;
  await beatAgo(120);
  // #6568: box is live and offers check, not test. pc offers test and is down. Not "no runner is live".
  await assert.rejects(add(), refusal(/^no live runner offers test \(live: box; offered by: pc, not live\): run the check yourself in your own worktree \(own CB_TEST_DB, --test-concurrency=1\)$/));
  await other`select cb.runner_hello('box', 'http://127.0.0.1:2', ${other.json(RECIPES as any)})`;
  assert.ok((await add()).id);
});

test('#6568: live runners that lack the recipe are named, and so is each down runner that offers it', async () => {
  const { sql, add, beatAgo } = await setup();
  const other = conn('cb-runner/test');
  const vps = conn('cb-runner/vps');
  const check = [{ project: 'demo', recipe: 'check', params: {}, db: false }];
  await other`select cb.runner_hello('box', 'http://127.0.0.1:2', ${other.json(check as any)})`;
  await vps`select cb.runner_hello('vps', 'http://127.0.0.1:3', ${vps.json(check as any)})`;
  await beatAgo(120, 'pc');
  await assert.rejects(add(), refusal(/^no live runner offers test \(live: box, vps; offered by: pc, not live\): run the check yourself in your own worktree \(own CB_TEST_DB, --test-concurrency=1\)$/));
  // a second down runner that also offers it is listed with the first, by name
  await sql`update cb.runners set last_seen = now() - interval '2 minutes' where name = 'vps'`;
  await vps`select cb.runner_hello('vps', 'http://127.0.0.1:3', ${vps.json([...check, ...RECIPES] as any)})`;
  await sql`update cb.runners set last_seen = now() - interval '2 minutes' where name = 'vps'`;
  await assert.rejects(add(), refusal(/no live runner offers test \(live: box; offered by: pc, vps, not live\)/));
});

test('refused for a session that is not a squad seat of the project: no role, or no squad', async () => {
  const { sql, add, jobs } = await setup();
  await sql`insert into cb.sessions (machine, pane, actor, project) values ('mac','p3','loose@mac','demo')`;
  await assert.rejects(add('loose@mac'), refusal(NOT_SEAT));
  await assert.rejects(add('stranger@mac'), refusal(NOT_SEAT));
  await sql`update cb.projects set squad = null where slug = 'demo'`;
  await assert.rejects(add(), refusal(NOT_SEAT));
  assert.equal(await jobs(), 0);
});

test('a role-less orch session bound to the project is its lead, so a seat', async () => {
  const { sql, add } = await setup();
  await sql`insert into cb.sessions (machine, pane, actor, project) values ('pc','p4','orch@pc','demo')`;
  assert.ok((await add('orch@pc')).id);
});

// lead review of PR 241: the role is what the session's own cb iam said, so it counts only when the squad lists it
test('a role the squad does not list is no seat; the lead always is', async () => {
  const { sql, add, jobs } = await setup();
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values ('mac','p5','W9@mac','demo','qa'), ('pc','p6','L1@pc','demo','lead')`;
  await assert.rejects(add('W9@mac'), refusal(NOT_SEAT));
  assert.equal(await jobs(), 0);
  assert.ok((await add('L1@pc')).id, 'the squad lists no lead role here');
});

// #6674: an architect of the project queues like its lead (as Q4027 lets it move queued jobs), though the squad lists no
// architect role; no other unlisted role is widened
test('an architect session of the project queues though its squad lists no architect; an unlisted builder does not', async () => {
  const { sql, add, jobs } = await setup();
  await sql`update cb.projects set squad = '{"roles": {"qa": {}}}'::jsonb where slug = 'demo'`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values ('vps','p7','QLEAD@vps','demo','architect')`;
  await assert.rejects(add('B1@mac'), refusal(NOT_SEAT), 'builder is not listed');
  assert.equal(await jobs(), 0);
  assert.ok((await add('QLEAD@vps')).id);
  await sql`select cb.ensure_project('other')`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role, last_seen) values ('vps','p8','A2@vps','other','architect', now()), ('vps','p9','A2@vps','demo','architect', now() - interval '2 days')`;
  await assert.rejects(add('A2@vps'), refusal(NOT_SEAT), 'an architect of another project, its demo session older than a day');
  assert.equal(await jobs(), 1);
});

test('Run again takes the seat check too: not for a caller who is no seat; Ahmed\'s from the dashboard is allowed', async () => {
  const { sql, session, add, jobs } = await setup();
  const { id } = await add();
  await sql`select cb.job_cancel(${id}, 'ahmed')`;
  // its requester queued it as a seat, and has since lost the role (or queued it before this rule)
  await sql`update cb.sessions set role = null where actor = 'B1@mac'`;
  await assert.rejects(session`select cb.job_retry(${id}, 'B1@mac')`, refusal(NOT_SEAT));
  assert.equal(await jobs(), 1);
  await sql`select cb.job_retry(${id}, 'ahmed')`;
  assert.equal(await jobs(), 2);
});

test('Run again is a new job: refused too when no runner is live', async () => {
  const { sql, session, add, beatAgo, jobs } = await setup();
  const { id } = await add();
  await sql`select cb.job_cancel(${id}, 'ahmed')`;
  await beatAgo(120);
  await assert.rejects(session`select cb.job_retry(${id}, 'B1@mac')`, refusal(NOT_LIVE));
  await assert.rejects(sql`select cb.job_retry(${id}, 'ahmed')`, refusal(NOT_LIVE));
  assert.equal(await jobs(), 1);
});

test('help and the role texts carry the rule', () => {
  const run = help('run')!, jobs = help('jobs')!;
  assert.match(run, /only from a squad seat of the project, and only while a runner is live/);
  assert.match(run, /run the check yourself in your own worktree \(own CB_TEST_DB, --test-concurrency=1\)/);
  assert.match(run, /names the recipe, who is live, and who offers it but is not live/); // #6568
  assert.match(run, /the lead, an architect and a reviewer of the project always count/); // #6674, #6907
  assert.doesNotMatch(run, /never run those on the Mac/);
  assert.match(jobs, /first line: runner: live, or runner: not live \(last seen <time>\)/);
  assert.match(help('job')!, /retry[^.]*refused[^.]*no runner is live/);
  const role = (name: string) => readFileSync(`prompts/roles/${name}.md`, 'utf8');
  assert.match(role('_common'), /`cb run` only if you are a squad seat of the project and `cb jobs` says `runner: live`/);
  assert.match(role('_common'), /else your worktree \(own `CB_TEST_DB`, `--test-concurrency=1`\)/);
  assert.doesNotMatch(role('_common'), /never in your seat/);
  for (const name of ['builder', 'reviewer']) assert.match(role(name), /runner is live/, name);
});

test('cb jobs says first whether a runner is live', async () => {
  const { sql, beatAgo } = await setup();
  const first = (...args: string[]) => {
    const r = runCb(['jobs', ...args], { CB_ACTOR: 'B1@mac', CB_MACHINE: 'mac', CLAUDE_CODE_MESSAGING_SOCKET: '' });
    assert.equal(r.code, 0, r.err);
    return r.out.split('\n')[0]!;
  };
  assert.equal(first('demo'), 'runner: live');
  await sql`select cb.runner_set('pc', 'paused', 'ahmed')`;
  assert.match(first('demo'), /^runner: not live \(last seen \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ, paused\)$/);
  await sql`select cb.runner_set('pc', 'on', 'ahmed')`;
  await beatAgo(120);
  assert.match(first('demo'), /^runner: not live \(last seen \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\)$/);
  await sql`select cb.ensure_project('zed')`;
  await beatAgo(0);
  assert.equal(first('zed'), 'runner: not live (last seen never)'); // no runner offers zed anything
  assert.equal(first('Demo'), 'runner: live'); // the board resolves a name's case: so does this line
  assert.match(runCb(['jobs', 'Demo'], { CB_ACTOR: 'B1@mac', CB_MACHINE: 'mac', CLAUDE_CODE_MESSAGING_SOCKET: '' }).out, /^recipes: test$/m);
  const ghost = runCb(['run', 'ghost', '--sha', 'abcdef1', '--project', 'Demo'], { CB_ACTOR: 'B1@mac', CB_MACHINE: 'mac', CLAUDE_CODE_MESSAGING_SOCKET: '' });
  assert.match(ghost.err, /no recipe ghost for Demo\. Recipes: test\. Run: cb help run$/m); // cb run's recipe list had the same typed-name match
});

test('a board from before the rule sends no mode: the line says no more than when it was seen', () => {
  const old = [{ name: 'pc', last_seen: '2026-11-29T14:00:00Z', recipes: [{ project: 'demo' }] }];
  assert.equal(liveLine(old, 'demo'), 'runner: not live (last seen 2026-11-29T14:00:00Z)');
});

// #6907: a reviewer seat of the project queues though its squad file lists no reviewer role (the lead starts reviewers by cb iam,
// and a guard review must run the guard suites on the runner, not one by one on the PC). qa and builder stay as the squad lists them.
test('a reviewer session of the project queues though its squad lists no reviewer; one of another project, one older than a day, or one with no squad does not', async () => {
  const { sql, add, jobs } = await setup();
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values ('pc','p10','R2@pc','demo','reviewer')`;
  assert.ok((await add('R2@pc')).id);
  await sql`select cb.ensure_project('other')`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role, last_seen) values ('pc','p11','R3@pc','other','reviewer', now()), ('pc','p12','R3@pc','demo','reviewer', now() - interval '2 days')`;
  await assert.rejects(add('R3@pc'), refusal(NOT_SEAT), 'a reviewer of another project, its demo session older than a day');
  await sql`update cb.projects set squad = null where slug = 'demo'`;
  await assert.rejects(add('R2@pc'), refusal(NOT_SEAT), 'no squad at all');
  assert.equal(await jobs(), 1);
});
