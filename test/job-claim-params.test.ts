// #6179: two runners may offer a recipe of the same name with different parameters (one takes app + files, the other files
// only). A runner claims only a job its own recipe can run, and a new job is queued only when a live runner's recipe takes
// its parameters; before, either runner claimed it and the wrong one ended it "bad parameter app: unknown".
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { postgres, freshDb, TEST_URL } from './helpers.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
const conn = (app: string) => { const c = postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: app } }); clients.push(c); return c; };

const PC = [{ project: 'demo', recipe: 'itest', params: { files: { min: 1, max: 20 } }, db: false }];
const VPS = [{ project: 'demo', recipe: 'itest', params: { app: { min: 1, max: 1 }, files: { min: 1, max: 20 } }, db: false },
  { project: 'demo', recipe: 'check', params: {}, db: false }];

async function setup() {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`update cb.projects set squad = '{"roles": {"builder": {}}}'::jsonb where slug = 'demo'`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values ('mac','p2','B1@mac','demo','builder')`;
  const runner = conn('cb-runner/test');
  await runner`select cb.runner_hello('pc', 'http://127.0.0.1:1', ${runner.json(PC as any)})`;
  await runner`select cb.runner_hello('vps', 'http://127.0.0.1:1', ${runner.json(VPS as any)})`;
  const session = conn('claude-session');
  const add = (params: any, recipe = 'itest') =>
    session`select cb.job_add('demo', ${recipe}, 'abcdef1234', ${session.json(params)}, null, 'B1@mac') as r`.then((r: any) => r[0].r);
  const claim = (who: string) => runner`select cb.job_claim(${who}, true) as j`.then((r: any) => r[0].j);
  return { sql, add, claim };
}

test('a job with a parameter only one runner\'s recipe takes goes to that runner, never the other', async () => {
  const { add, claim } = await setup();
  const { id } = await add({ app: ['claims-api'], files: ['a.test.ts'] });
  assert.equal(await claim('pc'), null, 'the runner whose itest has no app parameter leaves it');
  const j = await claim('vps');
  assert.equal(j?.id, id);
  assert.equal(j.runner, 'vps');
});

test('a files-only job is not claimed by the runner whose recipe needs an app, and does not hold up the jobs behind it', async () => {
  const { add, claim } = await setup();
  const first = await add({ app: ['claims-api'], files: ['a.test.ts'] });
  const second = await add({ files: ['b.test.ts'] });
  assert.equal((await claim('pc'))?.id, second.id, 'pc skips the app job ahead of it and takes the one it can run');
  assert.equal((await claim('pc')), null);
  assert.equal((await claim('vps'))?.id, first.id);
  assert.equal(await claim('vps'), null, 'the files-only job needs an app on vps');
});

test('a new job needs a live runner whose recipe takes its parameters', async () => {
  const { sql, add } = await setup();
  await sql`update cb.runners set last_seen = now() - interval '5 minutes' where name = 'vps'`;
  // a live runner offers the recipe but none of its recipes takes the parameters: said so, not "no runner is live"
  await assert.rejects(add({ app: ['claims-api'], files: ['a.test.ts'] }), /no live runner for demo has a recipe itest that takes these parameters/, 'only pc is live, and its itest has no app');
  const ok = await add({ files: ['a.test.ts'] });
  assert.ok(ok.id, 'pc takes a files-only job');
  // no live runner offers the recipe at all: the old words
  await sql`update cb.runners set last_seen = now() - interval '5 minutes'`;
  await assert.rejects(add({ files: ['a.test.ts'] }), /no runner is live for demo/);
});

test('a job only a down runner takes is claimed by a live one and ended with its reason, not left waiting silently', async () => {
  const { sql, add, claim } = await setup();
  const { id } = await add({ app: ['claims-api'], files: ['a.test.ts'] });
  await sql`update cb.runners set last_seen = now() - interval '5 minutes' where name = 'vps'`; // vps goes down with the job queued
  assert.equal((await claim('pc'))?.id, id, 'only a runner that stopped beating takes it: pc claims it, and its own check says bad parameter app');
});

// "down" is a runner that stopped beating, not one that is paused or draining: those still own their queue (the dashboard says so)
test('a job only a paused or draining runner takes stays for it while it beats; once it stops beating, a live runner claims it', async () => {
  const { sql, add, claim } = await setup();
  const { id } = await add({ app: ['claims-api'], files: ['a.test.ts'] });
  for (const mode of ['paused', 'draining']) {
    await sql`update cb.runners set mode = ${mode}, last_seen = now() where name = 'vps'`;
    assert.equal(await claim('pc'), null, `vps is ${mode} but beating: pc leaves its app job`);
  }
  await sql`update cb.runners set last_seen = now() - interval '5 minutes' where name = 'vps'`;
  assert.equal((await claim('pc'))?.id, id, 'vps stopped beating: pc claims it');
});

test('parameters no runner offers are still refused with the old words, and a plain recipe is unchanged', async () => {
  const { add, claim } = await setup();
  await assert.rejects(add({ zzz: ['a'], files: ['a'] }), /unknown parameter zzz for recipe itest/);
  await assert.rejects(add({ app: ['x'] }), /unknown parameter app for recipe itest/, 'neither takes it: the first runner\'s words, as before');
  const { id } = await add({}, 'check');
  assert.equal(await claim('pc'), null, 'pc has no check recipe');
  assert.equal((await claim('vps'))?.id, id);
});

test('a row no runner\'s recipe takes (written around job_add) is still claimed, so the runner\'s own check ends it', async () => {
  const { sql, claim } = await setup();
  const [{ id }] = await sql`insert into cb.jobs (project, repo, recipe, params, sha, requester) values ('demo', 'main', 'itest', '{}', 'abcdef1', 'forged') returning id`;
  assert.equal((await claim('pc'))?.id, Number(id), 'neither runner takes it: the first to ask gets it and its own fence says bad job row');
});

// params that are no object (an array, null, a string, a number) make jsonb_object_keys throw: that claim failed every tick and
// claimed nothing, good jobs included. They count as taken, so the runner claims the row and its own check ends it.
test('a forged row whose params are no JSON object does not stop a runner claiming (and is claimed itself)', async () => {
  const { sql, add, claim } = await setup();
  const ids: number[] = [];
  for (const forged of ['[]', 'null', '"x"', '7'])
    ids.push(Number((await sql`insert into cb.jobs (project, repo, recipe, params, sha, requester) values ('demo', 'main', 'itest', ${forged}::text::jsonb, 'abcdef1', 'forged') returning id`)[0]!.id));
  const good = await add({ files: ['a.test.ts'] });
  const got: number[] = [];
  for (let i = 0; i < 6; i++) { const j = await claim('pc'); if (!j) break; got.push(j.id); }
  assert.deepEqual(got.sort((a, b) => a - b), [...ids, good.id].sort((a, b) => a - b), 'every row is claimed, none throws');
});
