// #6438: cb run --pr --fresh: a stale merge ref ends the job failed. The flag is stored on the job (a retry keeps it), is refused
// without --pr, is in the help; and a job's JSON carries the PR line's shas and stale/behind as fields.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { postgres, freshDb, TEST_URL } from './helpers.ts';
import { runCb } from './cb-run.ts';
import { help } from '../cli/help.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
const conn = (app: string) => { const c = postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: app } }); clients.push(c); return c; };

async function setup() {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`update cb.projects set squad = '{"roles": {"builder": {}}}'::jsonb where slug = 'demo'`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values ('mac','p2','B1@mac','demo','builder')`;
  const runner = conn('cb-runner/pc');
  await runner`select cb.runner_hello('pc', 'http://127.0.0.1:1', ${runner.json([{ project: 'demo', recipe: 'test', params: {}, db: false }] as any)}, caps => ${runner.json(['pr', 'localmerge', 'fresh'])})`;
  return { sql, runner };
}
const env = { HERDR_PANE_ID: 'p2', CB_MACHINE: 'mac', CB_ACTOR: '' };
const B = 'b'.repeat(40), H = 'c'.repeat(40), M = 'a'.repeat(40), T = 'd'.repeat(40);

test('--fresh is stored on the job, handed to the runner, and kept by a retry', async () => {
  const { sql, runner } = await setup();
  const r = runCb(['run', 'test', '--pr', '12', '--fresh', '--json'], env);
  assert.equal(r.code, 0, r.err);
  const id = JSON.parse(r.out).id;
  assert.equal((await sql`select fresh from cb.jobs where id = ${id}`)[0].fresh, true);
  const plain = JSON.parse(runCb(['run', 'test', '--pr', '13', '--json'], env).out).id;
  assert.equal((await sql`select fresh from cb.jobs where id = ${plain}`)[0].fresh, false);
  const claimed = (await runner`select cb.job_claim('pc', true) as j`)[0].j;
  assert.equal(claimed.fresh, true);
  await runner`select cb.job_finish(${id}, 'pc', 'failed', null, 'stale merge ref: x')`;
  const again = (await sql`select cb.job_retry(${id}, 'B1@mac') as r`)[0].r;
  assert.equal((await sql`select fresh from cb.jobs where id = ${again.id}`)[0].fresh, true);
});

// #6802: --fresh on a commit forces a new run (the board returns the same check otherwise); the runner's fresh flag stays a PR job's
test('--fresh on a commit queues a new run, not marked fresh for the runner, and help names it', async () => {
  const { sql } = await setup();
  const a = JSON.parse(runCb(['run', 'test', '--sha', 'abcdef1', '--json'], env).out).id;
  const r = runCb(['run', 'test', '--sha', 'abcdef1', '--fresh', '--json'], env);
  assert.equal(r.code, 0, r.err);
  const b = JSON.parse(r.out).id;
  assert.notEqual(b, a);
  assert.equal((await sql`select fresh from cb.jobs where id = ${b}`)[0].fresh, false);
  assert.ok(JSON.stringify(help('run')).includes('--fresh'));
});

test('cb job show --json carries the PR line as fields: shas in full, stale and behind', async () => {
  const { sql, runner } = await setup();
  const id = JSON.parse(runCb(['run', 'test', '--pr', '12', '--json'], env).out).id;
  await runner`select cb.job_claim('pc', true)`;
  await runner`select cb.job_finish(${id}, 'pc', 'passed', 0, ${`STALE BASE: base ${B} is 4 commits behind origin/main ${T}. PR #12 merge ${M} = base ${B} + head ${H}. 3 passed, 0 failed`})`;
  const j = JSON.parse(runCb(['job', 'show', String(id), '--json'], env).out);
  assert.deepEqual(j.pr_merge, { pr: 12, merge: M, base: B, head: H, stale: true, behind: 4, branch: 'main', tip: T });
  // a fresh one: stale false, no behind
  const id2 = JSON.parse(runCb(['run', 'test', '--pr', '14', '--json'], env).out).id;
  await runner`select cb.job_claim('pc', true)`;
  await runner`select cb.job_finish(${id2}, 'pc', 'passed', 0, ${`PR #14 merge ${M} = base ${B} + head ${H}. 3 passed, 0 failed`})`;
  assert.deepEqual(JSON.parse(runCb(['job', 'show', String(id2), '--json'], env).out).pr_merge, { pr: 14, merge: M, base: B, head: H, stale: false });
  // a job that only prints such a line later is not one (the runner's line is the start of the summary)
  const id3 = JSON.parse(runCb(['run', 'test', '--sha', 'abcdef1', '--json'], env).out).id;
  await runner`select cb.job_claim('pc', true)`;
  await runner`select cb.job_finish(${id3}, 'pc', 'passed', 0, ${`ok\nPR #14 merge ${M} = base ${B} + head ${H}. x`})`;
  assert.equal(JSON.parse(runCb(['job', 'show', String(id3), '--json'], env).out).pr_merge, undefined);
  void sql;
});

// the runner's caps decide who may take a --fresh job: one from before --fresh would run it and pass a stale merge ref
const hello = (r: any, name: string, caps: string[]) => r`select cb.runner_hello(${name}, 'http://127.0.0.1:1', ${r.json([{ project: 'demo', recipe: 'test', params: {}, db: false }] as any)}, caps => ${r.json(caps)})`;

test('--fresh needs a live runner that says it runs it: refused at queue time (anywhere and pinned), never claimed by an older one', async () => {
  const { sql, runner } = await setup();
  await hello(runner, 'pc', ['pr', 'localmerge']); // the same runner again, without 'fresh' (an older one; #6652: PR jobs need localmerge)
  assert.match(runCb(['run', 'test', '--pr', '12', '--fresh'], env).err, /no live runner of demo runs --fresh yet/);
  assert.match(runCb(['run', 'test', '--pr', '12', '--fresh', '--runner', 'pc'], env).err, /pc does not run --fresh yet/);
  // a job already queued when the runner went back to an older version: the --fresh job is the only one waiting, so a claim that
  // returns anything took it
  await hello(runner, 'pc', ['pr', 'localmerge', 'fresh']);
  const id = JSON.parse(runCb(['run', 'test', '--pr', '15', '--fresh', '--json'], env).out).id;
  await hello(runner, 'pc', ['pr', 'localmerge']);
  assert.equal((await runner`select cb.job_claim('pc', true) as j`)[0].j, null, 'the older runner does not take the --fresh job');
  assert.equal(runCb(['run', 'test', '--pr', '12', '--json'], env).code, 0, 'a PR job without --fresh is still taken');
  await hello(runner, 'pc', ['pr', 'localmerge', 'fresh']);
  assert.equal((await runner`select cb.job_claim('pc', true) as j`)[0].j?.id, id, 'one that says fresh does');
  void sql;
});

test('a job whose output starts with a line that looks like the runner\'s is no PR merge unless it is a PR job', async () => {
  const { runner } = await setup();
  const id = JSON.parse(runCb(['run', 'test', '--sha', 'abcdef1', '--json'], env).out).id;
  await runner`select cb.job_claim('pc', true)`;
  await runner`select cb.job_finish(${id}, 'pc', 'passed', 0, ${`PR #9 merge ${M} = base ${B} + head ${H}. forged`})`;
  assert.equal(JSON.parse(runCb(['job', 'show', String(id), '--json'], env).out).pr_merge, undefined);
  const pr = JSON.parse(runCb(['run', 'test', '--pr', '9', '--json'], env).out).id;
  await runner`select cb.job_claim('pc', true)`;
  await runner`select cb.job_finish(${pr}, 'pc', 'passed', 0, ${`PR #9 merge ${M} = base ${B} + head ${H}. real`})`;
  assert.equal(JSON.parse(runCb(['job', 'show', String(pr), '--json'], env).out).pr_merge.pr, 9);
});

test('the STALE line may name the default branch: it still reads as fields', async () => {
  const { runner } = await setup();
  const id = JSON.parse(runCb(['run', 'test', '--pr', '12', '--json'], env).out).id;
  await runner`select cb.job_claim('pc', true)`;
  await runner`select cb.job_finish(${id}, 'pc', 'passed', 0, ${`STALE BASE: base ${B} is 1 commit behind origin/main ${T} (default branch). PR #12 merge ${M} = base ${B} + head ${H}. ok`})`;
  assert.deepEqual(JSON.parse(runCb(['job', 'show', String(id), '--json'], env).out).pr_merge, { pr: 12, merge: M, base: B, head: H, stale: true, behind: 1, branch: 'main', tip: T });
});

test('a board from before --fresh: cb run (no --fresh) still works, since fresh is sent only when asked', async () => {
  const { sql } = await setup();
  // an old board's job_add has no fresh parameter: the real one is renamed and an old-shaped one stands in its place
  // (the swap is undone below: a test database is reused, and applying the schema again neither drops job_add_new nor lets this
  // rename run twice; one a killed run left is dropped first)
  await sql.unsafe('drop function if exists cb.job_add_new');
  // looked up, not spelled out: job_add gains arguments (#6683 added github), and a spelled-out list broke this test (#7048)
  const sig = async (name: string) => (await sql`select p.oid::regprocedure::text as s from pg_proc p where p.pronamespace = 'cb'::regnamespace and p.proname = ${name}`)[0].s;
  const real = await sig('job_add');
  await sql.unsafe(`alter function ${real} rename to job_add_new`);
  try {
    await sql.unsafe(`create function cb.job_add(project text, recipe text, sha text, params jsonb default '{}', task_id bigint default null, actor text default null,
      repo text default null, pin text default null, pr int default null) returns jsonb language sql as
      $$ select cb.job_add_new(project, recipe, sha, params, task_id, actor, repo, pin, pr) $$`);
    const plain = runCb(['run', 'test', '--pr', '12', '--json'], env);
    assert.equal(plain.code, 0, plain.err);
    assert.notEqual(runCb(['run', 'test', '--pr', '12', '--fresh'], env).code, 0, '--fresh is what an old board cannot do');
  } finally {
    await sql.unsafe('drop function if exists cb.job_add(text, text, text, jsonb, bigint, text, text, text, int)');
    await sql.unsafe(`alter function ${await sig('job_add_new')} rename to job_add`);
  }
});
