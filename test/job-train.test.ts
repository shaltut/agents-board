// #6647: cb run <recipe> --train <pr,pr,...> queues ONE job whose runner merges each PR head onto main in order and runs the recipe
// once. The board refuses two PRs that change the same file (naming the pair and the file), stores the PR list on the job, gives it
// only to a runner that says it runs trains, keeps it on a retry, and links the result from the card of every PR in the train.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { postgres, freshDb, TEST_URL } from './helpers.ts';
import { runCb } from './cb-run.ts';
import { help } from '../cli/help.ts';
import { ghPrFileArgs, jobsCmd, runCmd } from '../cli/jobs.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
const conn = (app: string) => { const c = postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: app } }); clients.push(c); return c; };
const hello = (r: any, name: string, caps: string[]) => r`select cb.runner_hello(${name}, 'http://127.0.0.1:1', ${r.json([{ project: 'demo', recipe: 'test', params: {}, db: false }] as any)}, caps => ${r.json(caps)})`;

async function setup(caps = ['pr', 'train']) {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`update cb.projects set squad = '{"roles": {"builder": {}}}'::jsonb where slug = 'demo'`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values ('mac','p2','B1@mac','demo','builder')`;
  const runner = conn('cb-runner/pc');
  await hello(runner, 'pc', caps);
  return { sql, runner };
}
const env = { HERDR_PANE_ID: 'p2', CB_MACHINE: 'mac', CB_ACTOR: '' };
const add = (sql: any, train: number[] | null, files: unknown, extra: { pr?: number; sha?: string; pin?: string } = {}) =>
  sql`select cb.job_add('demo', 'test', ${extra.sha ?? null}, '{}'::jsonb, null, 'B1@mac', null, ${extra.pin ?? null}, ${extra.pr ?? null},
                        train => ${train === null ? null : sql.json(train)}::jsonb, train_files => ${files === null ? null : sql.json(files)}::jsonb) as r`.then((x: any) => x[0].r);
const files = { 12: ['cli/a.ts', 'test/a.test.ts'], 13: ['cli/b.ts'], 14: ['docs/c.md'] };

test('a train is one job holding its PR list: no sha (all zeros), no pr, and the reply names the train', async () => {
  const { sql } = await setup();
  const r = await add(sql, [12, 13, 14], files);
  assert.deepEqual(r.train, [12, 13, 14]);
  const [j] = await sql`select train, sha, pr from cb.jobs where id = ${r.id}`;
  assert.deepEqual(j.train, [12, 13, 14]);
  assert.equal(j.sha, '0'.repeat(40));
  assert.equal(j.pr, null);
});

test('two PRs that change the same file are refused, naming the pair and the file', async () => {
  const { sql } = await setup();
  await assert.rejects(add(sql, [12, 13, 15], { ...files, 15: ['docs/x.md', 'cli/b.ts'] }), /PR #13 and PR #15 both change cli\/b\.ts/);
  assert.equal((await sql`select count(*)::int as n from cb.jobs`)[0].n, 0);
});

test('a train needs 2 to 10 distinct PR numbers, a file list for each, and no --sha or --pr beside it', async () => {
  const { sql } = await setup();
  await assert.rejects(add(sql, [12], files), /a train takes 2 to 10 pull requests/);
  await assert.rejects(add(sql, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], {}), /a train takes 2 to 10 pull requests/);
  await assert.rejects(add(sql, [12, 12], files), /PR #12 is in the train twice/);
  await assert.rejects(add(sql, [12, 0], files), /pull request numbers \(1 or more\)/);
  await assert.rejects(add(sql, [12, 13], { 12: ['a'] }), /no file list for PR #13/);
  await assert.rejects(add(sql, [12, 13], null), /no file list for PR #12/);
  await assert.rejects(add(sql, [12, 13], { 12: ['a'], 13: 'b' }), /no file list for PR #13/);
  await assert.rejects(add(sql, [12, 13], files, { pr: 12 }), /--train and --pr do not go together/);
  await assert.rejects(add(sql, [12, 13], files, { sha: 'abcdef1' }), /a train runs PR heads merged onto main, not a commit: leave --sha out/);
});

test('only a runner that says it runs trains gets one: refused at queue time (anywhere and pinned), never claimed by an older one', async () => {
  const { sql, runner } = await setup(['pr']);
  await assert.rejects(add(sql, [12, 13], files), /no live runner of demo runs trains yet/);
  await assert.rejects(add(sql, [12, 13], files, { pin: 'pc' }), /pc does not run trains yet/);
  await hello(runner, 'pc', ['pr', 'train']);
  const r = await add(sql, [12, 13], files);
  await hello(runner, 'pc', ['pr']); // the runner went back to an older version with the train queued
  assert.equal((await runner`select cb.job_claim('pc', true) as j`)[0].j, null, 'the older runner does not take the train');
  await hello(runner, 'pc', ['pr', 'train']);
  const claimed = (await runner`select cb.job_claim('pc', true) as j`)[0].j;
  assert.equal(claimed.id, r.id);
  assert.deepEqual(claimed.train, [12, 13], 'the runner reads the PR list from the claim');
});

test('a retry keeps the train; the result message and every card linked to a train PR name the job', async () => {
  const { sql, runner } = await setup();
  const [{ a }] = await sql`insert into cb.tasks (project, title, links) values ('demo', 'pr 12', '{"pr": "https://github.com/o/r/pull/12"}') returning id as a`;
  const [{ b }] = await sql`insert into cb.tasks (project, title, links) values ('demo', 'pr 13', '{"pr": "#13"}') returning id as b`;
  const [{ c }] = await sql`insert into cb.tasks (project, title, links) values ('demo', 'pr 130', '{"pr": "https://github.com/o/r/pull/130"}') returning id as c`;
  await sql`select cb.ensure_project('other')`;
  const [{ d }] = await sql`insert into cb.tasks (project, title, links) values ('other', 'pr 12 elsewhere', '{"pr": "https://github.com/o/x/pull/12"}') returning id as d`;
  const r = await add(sql, [12, 13], files);
  await runner`select cb.job_claim('pc', true)`;
  await runner`select cb.job_finish(${r.id}, 'pc', 'passed', 0, 'train PR #12, #13 on main abc: 3 passed, 0 failed')`;
  const notes = async (t: number) => (await sql`select summary, actor from cb.events where task_id = ${t} and kind = 'note'`).map((e: any) => `${e.actor}: ${e.summary}`);
  assert.deepEqual(await notes(a), [`runner: train job #${r.id} (train 12,13) passed: cb job show ${r.id}`]);
  assert.deepEqual(await notes(b), [`runner: train job #${r.id} (train 12,13) passed: cb job show ${r.id}`]);
  assert.deepEqual(await notes(c), [], 'PR 130 is not PR 13');
  assert.deepEqual(await notes(d), [], 'a card of another project');
  const told = await sql`select summary from cb.events where kind = 'message' and data ->> 'to' = 'B1@mac' order by id desc limit 1`;
  assert.match(told[0]?.summary ?? '', new RegExp(`job #${r.id} test at train 12,13: passed`));
  const again = (await sql`select cb.job_retry(${r.id}, 'B1@mac') as r`)[0].r;
  assert.deepEqual((await sql`select train from cb.jobs where id = ${again.id}`)[0].train, [12, 13]);
});

test('#6683: listing a PR\'s files names the project\'s GitHub repo when one is given', () => {
  assert.deepEqual(ghPrFileArgs(12), ['pr', 'view', '12', '--json', 'files', '--jq', '.files[].path']);
  assert.deepEqual(ghPrFileArgs(12, 'acme/api'), ['pr', 'view', '12', '--repo', 'acme/api', '--json', 'files', '--jq', '.files[].path']);
});

test('#6683: a train in one repo notes that repo\'s cards, and a part\'s pr, not the same number in another repo', async () => {
  const { sql, runner } = await setup();
  await sql`insert into cb.runner_recipes (runner, project, repo, recipe, params, db) values ('pc', 'demo', 'api', 'test', '{}', false)`;
  const [{ a }] = await sql`insert into cb.tasks (project, title, links) values ('demo', 'api 12', '{"pr": "https://github.com/acme/api/pull/12"}') returning id as a`;
  const [{ b }] = await sql`insert into cb.tasks (project, title, links) values ('demo', 'web 12', '{"pr": "https://github.com/acme/web/pull/12"}') returning id as b`;
  const [{ c }] = await sql`insert into cb.tasks (project, title) values ('demo', 'api part 13') returning id as c`;
  await sql`insert into cb.task_parts (task_id, repo, stage, pr) values (${c}, 'api', 'build', 'https://github.com/acme/api/pull/13')`;
  const [{ d }] = await sql`insert into cb.tasks (project, title) values ('demo', 'web part 13') returning id as d`;
  await sql`insert into cb.task_parts (task_id, repo, stage, pr) values (${d}, 'web', 'build', 'https://github.com/acme/web/pull/13')`;
  const [{ e }] = await sql`insert into cb.tasks (project, title, links) values ('demo', 'bare 12', '{"pr": "#12"}') returning id as e`;
  const [{ f }] = await sql`insert into cb.tasks (project, title) values ('demo', 'api part bare 12') returning id as f`;
  await sql`insert into cb.task_parts (task_id, repo, stage, pr) values (${f}, 'api', 'build', '#12')`;
  const [{ g }] = await sql`insert into cb.tasks (project, title, links) values ('demo', 'too many digits', '{"pr": "#9999999999"}') returning id as g`;
  const [{ h }] = await sql`insert into cb.tasks (project, title, links) values ('demo', 'other owner api 12', '{"pr": "https://github.com/other/api/pull/12"}') returning id as h`;
  await sql`insert into cb.settings (key, value) values ('github:acme/api', '{"project":"demo"}')`;
  const r = (await sql`select cb.job_add('demo', 'test', null, '{}'::jsonb, null, 'B1@mac', 'api', null, null,
                        train => '[12,13]'::jsonb, train_files => ${sql.json(files)}::jsonb) as r`)[0].r;
  await runner`select cb.job_claim('pc', true)`;
  await runner`select cb.job_finish(${r.id}, 'pc', 'passed', 0, 'train PR #12, #13 on main abc: 3 passed, 0 failed')`;
  const notes = async (t: number) => (await sql`select summary from cb.events where task_id = ${t} and kind = 'note'`).map((e: any) => e.summary);
  const want = `train job #${r.id} (train 12,13) passed: cb job show ${r.id}`;
  assert.deepEqual(await notes(a), [want], 'the api card');
  assert.deepEqual(await notes(b), [], 'the same number in web');
  assert.deepEqual(await notes(c), [want], 'a part pr of this repo');
  assert.deepEqual(await notes(d), [], 'a part pr of the other repo');
  assert.deepEqual(await notes(e), [], 'a bare #12 on the card is the default repo, not api');
  assert.deepEqual(await notes(f), [want], 'a bare number on a part of this repo');
  assert.deepEqual(await notes(g), [], 'too many digits is not a PR, and it must not wipe the other notes');
  assert.deepEqual(await notes(h), [], 'other/api is not the watched acme/api');
});

test('#6683: a named repo lists its own GitHub repo, not the project default of a different name', async () => {
  const { sql } = await setup();
  await sql`insert into cb.runner_recipes (runner, project, repo, recipe, params, db) values ('pc', 'demo', 'api', 'test', '{}', false)`;
  const had = process.env.GITHUB_REPO_DEMO;
  process.env.GITHUB_REPO_DEMO = 'acme/web';
  const seen: string[] = [];
  const prFiles = async (n: number, repo?: string) => { seen.push(`${repo ?? ''}#${n}`); return [`f${n}.ts`]; };
  try {
    await assert.rejects(
      runCmd(sql, { recipe: 'test', train: '12,13', project: 'demo', repo: 'api', params: {}, wait: false, actor: 'B1@mac', prFiles }),
      /train in api/, 'the project default acme/web is not api');
    assert.deepEqual(seen, [], 'the wrong repo is not listed');
    await sql`insert into cb.settings (key, value) values ('github:acme/api', '{"project":"demo"}')`;
    const r = await runCmd(sql, { recipe: 'test', train: '12,13', project: 'demo', repo: 'api', params: {}, wait: false, actor: 'B1@mac', prFiles });
    assert.equal(r.code, 0);
    assert.deepEqual(seen, ['acme/api#12', 'acme/api#13']);
    await sql`delete from cb.settings where key = 'github:acme/api'`;
    process.env.GITHUB_REPO_DEMO = 'acme/api';
    seen.length = 0;
    const same = await runCmd(sql, { recipe: 'test', train: '12,13', project: 'demo', repo: 'api', params: {}, wait: false, actor: 'B1@mac', prFiles });
    assert.equal(same.code, 0);
    assert.deepEqual(seen, ['acme/api#12', 'acme/api#13'], 'the project default counts when its name is the repo');
  } finally {
    if (had === undefined) delete process.env.GITHUB_REPO_DEMO; else process.env.GITHUB_REPO_DEMO = had;
  }
});

test('#6683: with no watch, notes use the project default that was listed, not another owner of the same name', async () => {
  const { sql, runner } = await setup();
  await sql`insert into cb.runner_recipes (runner, project, repo, recipe, params, db) values ('pc', 'demo', 'api', 'test', '{}', false)`;
  const had = process.env.GITHUB_REPO_DEMO;
  process.env.GITHUB_REPO_DEMO = 'acme/api';
  const [{ own }] = await sql`insert into cb.tasks (project, title, links) values ('demo', 'acme api', '{"pr": "https://github.com/acme/api/pull/12"}') returning id as own`;
  const [{ other }] = await sql`insert into cb.tasks (project, title, links) values ('demo', 'other api', '{"pr": "https://github.com/other/api/pull/12"}') returning id as other`;
  try {
    const r = await runCmd(sql, { recipe: 'test', train: '12,13', project: 'demo', repo: 'api', params: {}, wait: false, actor: 'B1@mac', prFiles: async (n) => [`f${n}.ts`] });
    assert.equal(r.code, 0);
    const job = (await sql`select id from cb.jobs order by id desc limit 1`)[0];
    await runner`select cb.job_claim('pc', true)`;
    await runner`select cb.job_finish(${job.id}, 'pc', 'passed', 0, 'ok')`;
    const notes = async (t: number) => (await sql`select summary from cb.events where task_id = ${t} and kind = 'note'`).map((e: any) => e.summary);
    const want = `train job #${job.id} (train 12,13) passed: cb job show ${job.id}`;
    assert.deepEqual(await notes(own), [want], 'the default owner');
    assert.deepEqual(await notes(other), [], 'another owner of the same name');
    const again = (await sql`select cb.job_retry(${job.id}, 'B1@mac') as r`)[0].r;
    assert.equal((await sql`select github from cb.jobs where id = ${again.id}`)[0].github, 'acme/api', 'a retry keeps the owner');
  } finally {
    if (had === undefined) delete process.env.GITHUB_REPO_DEMO; else process.env.GITHUB_REPO_DEMO = had;
  }
});

test('#6683: a watch that only names this project in card_projects is the owner the notes use', async () => {
  const { sql, runner } = await setup();
  await sql`insert into cb.runner_recipes (runner, project, repo, recipe, params, db) values ('pc', 'demo', 'api', 'test', '{}', false)`;
  await sql`insert into cb.settings (key, value) values ('github:acme/api', '{"project":"widgets","card_projects":["demo"]}')`;
  const had = process.env.GITHUB_REPO_DEMO;
  process.env.GITHUB_REPO_DEMO = 'acme/web';
  const [{ own }] = await sql`insert into cb.tasks (project, title, links) values ('demo', 'acme api', '{"pr": "https://github.com/acme/api/pull/12"}') returning id as own`;
  const [{ other }] = await sql`insert into cb.tasks (project, title, links) values ('demo', 'other api', '{"pr": "other/api#12"}') returning id as other`;
  try {
    const r = await runCmd(sql, { recipe: 'test', train: '12,13', project: 'demo', repo: 'api', params: {}, wait: false, actor: 'B1@mac', prFiles: async (n) => [`f${n}.ts`] });
    assert.equal(r.code, 0);
    const job = (await sql`select id from cb.jobs order by id desc limit 1`)[0];
    await runner`select cb.job_claim('pc', true)`;
    await runner`select cb.job_finish(${job.id}, 'pc', 'passed', 0, 'ok')`;
    const notes = async (t: number) => (await sql`select summary from cb.events where task_id = ${t} and kind = 'note'`).map((e: any) => e.summary);
    const want = `train job #${job.id} (train 12,13) passed: cb job show ${job.id}`;
    assert.deepEqual(await notes(own), [want], 'the watched owner');
    assert.deepEqual(await notes(other), [], 'another owner of the same name');
  } finally {
    if (had === undefined) delete process.env.GITHUB_REPO_DEMO; else process.env.GITHUB_REPO_DEMO = had;
  }
});

test('#6683: omitting --repo uses the seat\'s repo for the file list and the job', async () => {
  const { sql } = await setup();
  await sql`insert into cb.runner_recipes (runner, project, repo, recipe, params, db) values ('pc', 'demo', 'api', 'test', '{}', false)`;
  await sql`update cb.sessions set repo = 'api' where actor = 'B1@mac'`;
  await sql`insert into cb.settings (key, value) values ('github:acme/api', '{"project":"demo"}')`;
  const had = process.env.GITHUB_REPO_DEMO;
  process.env.GITHUB_REPO_DEMO = 'acme/web';
  const seen: string[] = [];
  const prFiles = async (n: number, repo?: string) => { seen.push(`${repo ?? ''}#${n}`); return [`f${n}.ts`]; };
  try {
    const r = await runCmd(sql, { recipe: 'test', train: '12,13', project: 'demo', params: {}, wait: false, actor: 'B1@mac', prFiles });
    assert.equal(r.code, 0);
    assert.deepEqual(seen, ['acme/api#12', 'acme/api#13']);
    assert.equal((await sql`select repo from cb.jobs`)[0].repo, 'api');
  } finally {
    if (had === undefined) delete process.env.GITHUB_REPO_DEMO; else process.env.GITHUB_REPO_DEMO = had;
  }
});

test('cb run --train lists each PR\'s files, queues the train and says so; an overlap never reaches the queue', async () => {
  const { sql } = await setup();
  const asked: number[] = [];
  const prFiles = async (n: number) => { asked.push(n); return (files as any)[n] ?? ['cli/b.ts']; };
  const r = await runCmd(sql, { recipe: 'test', train: '12,13', project: 'demo', params: {}, wait: false, actor: 'B1@mac', prFiles });
  assert.equal(r.code, 0);
  assert.match(r.out, /^job #\d+ queued \(0 ahead\), train 12,13$/);
  assert.deepEqual(asked, [12, 13]);
  await assert.rejects(runCmd(sql, { recipe: 'test', train: '#13,15', project: 'demo', params: {}, wait: false, actor: 'B1@mac', prFiles }), /PR #13 and PR #15 both change cli\/b\.ts/);
  await assert.rejects(runCmd(sql, { recipe: 'test', train: '12,13', project: 'demo', params: {}, wait: false, actor: 'B1@mac', prFiles: async () => { throw new Error('gh: not signed in'); } }),
    /could not list the files of PR #12 \(gh: not signed in\)/);
  const list = await jobsCmd(sql, 'demo');
  assert.match(list.out, /#\d+ queued demo test at train 12,13 by B1@mac/);
});

test('cb run --train refuses a bad list, --sha and --pr beside it before asking GitHub; --fresh forces a new train job; help names the flag', async () => {
  const { sql } = await setup();
  assert.match(runCb(['run', 'test', '--train', '12'], env).err, /--train takes 2 to 10 pull request numbers/);
  assert.match(runCb(['run', 'test', '--train', '12,x'], env).err, /--train takes 2 to 10 pull request numbers/);
  assert.match(runCb(['run', 'test', '--train', '12,13', '--sha', 'abcdef1'], env).err, /leave --sha out/);
  assert.match(runCb(['run', 'test', '--train', '12,13', '--pr', '12'], env).err, /--train and --pr do not go together/);
  // #6802: --fresh only forces a new run now (a train makes its own merge, so the runner's fresh flag stays a PR job's): two
  // --fresh adds of the same train are two jobs, neither marked fresh
  const fresh = () => sql`select cb.job_add('demo', 'test', null, '{}'::jsonb, null, 'B1@mac', null, null, null, fresh => true, train => '[12,13]'::jsonb, train_files => '{"12":["a"],"13":["b"]}'::jsonb) as r`.then((r: any) => r[0].r.id);
  const f1 = await fresh(), f2 = await fresh();
  assert.notEqual(f1, f2);
  assert.deepEqual((await sql`select fresh from cb.jobs where id in (${f1}, ${f2})`).map((x: any) => x.fresh), [false, false]);
  const h = JSON.stringify(help('run'));
  assert.ok(h.includes('--train'));
  assert.ok(h.includes('trains merge onto main (else master)'));
});
