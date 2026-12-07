// #6745: a runner whose Docker engine is down tells the board once (cb.runner_docker), and the Runners page (cb.runner_queue) says
// why its DB jobs wait. A restart starts clean. Real database.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { postgres, freshDb, TEST_URL } from './helpers.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
const conn = (app: string) => { const c = postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: app } }); clients.push(c); return c; };
const RECIPES = [
  { project: 'demo', recipe: 'test', params: {}, db: false },
  { project: 'demo', recipe: 'itest', params: {}, db: true },
];

async function setup() {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`update cb.projects set squad = '{"roles": {"builder": {}}}'::jsonb where slug = 'demo'`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values ('mac','p2','B1@mac','demo','builder')`;
  const runner = conn('cb-runner/test');
  const hello = () => runner`select cb.runner_hello('pc', 'http://127.0.0.1:1', ${runner.json(RECIPES as any)}, 4, 2)`;
  await hello();
  const session = conn('claude-session');
  const add = (recipe: string) => session`select cb.job_add('demo', ${recipe}, 'abcdef1234', '{}'::jsonb, null, 'B1@mac') as r`.then((r: any) => Number(r[0].r.id));
  const docker = (up: boolean) => runner`select cb.runner_docker('pc', ${up})`;
  const queue = async () => (await sql`select cb.runner_queue() as q`)[0].q;
  const down = async () => (await sql`select docker_down_at from cb.runners where name = 'pc'`)[0].docker_down_at;
  return { sql, session, runner, hello, add, docker, queue, down };
}

test('runner_docker(false) marks since when; a second false keeps the first time; true clears it', async () => {
  const { docker, down } = await setup();
  assert.equal(await down(), null);
  await docker(false);
  const since = await down();
  assert.ok(since instanceof Date);
  await new Promise((r) => setTimeout(r, 20));
  await docker(false);
  assert.equal((await down()).getTime(), since.getTime());
  await docker(true);
  assert.equal(await down(), null);
});

test('the Runners page shows it on the runner, and a waiting DB job says it waits for Docker; a plain job does not', async () => {
  const { add, docker, queue } = await setup();
  const db = await add('itest'), plain = await add('test');
  await docker(false);
  const q = await queue();
  assert.ok(q.runners[0].docker_down_at, 'the runner row carries it');
  const why = (id: number) => q.waiting.find((w: any) => w.id === id).why;
  assert.equal(why(db).reason, 'docker');
  assert.ok(why(db).since);
  assert.equal(why(plain).reason, 'next');
  await docker(true);
  assert.notEqual((await queue()).waiting.find((w: any) => w.id === db).why.reason, 'docker');
});

test('a restart (runner_hello) starts with Docker not marked down', async () => {
  const { hello, docker, down } = await setup();
  await docker(false);
  await hello();
  assert.equal(await down(), null);
});

test('only the runner calls runner_docker', async () => {
  const { session, sql } = await setup();
  await assert.rejects(session`select cb.runner_docker('pc', false)`, /only the runner/);
  await assert.rejects(sql`select cb.runner_docker('pc', false)`, /only the runner/);
});

test('the page hears of it: the runners notice fires on a change', async () => {
  const { sql, docker } = await setup();
  const heard: string[] = [];
  const l = await sql.listen('cb_queue', (p: string) => heard.push(p));
  await docker(false);
  await new Promise((r) => setTimeout(r, 300));
  await l.unlisten();
  assert.ok(heard.length >= 1, 'a cb_queue notice, the Runners page channel');
});
