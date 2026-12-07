// #6756: one main failure was filed three times in five minutes. cb add and cb bug refuse a card whose title or body names a test
// file or a runner job that an open card of the same project already names, and say which; --new files it anyway
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, runCb } from './cb-run.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
async function db() {
  const s = await freshDb(); clients.push(s);
  await s`select cb.ensure_project('demo')`;
  await s`select cb.ensure_project('other')`;
  return s;
}
const cb = (args: string[]) => {
  const r = runCb(args, { CB_ACTOR: 'B1@pc' });
  return { status: r.code, stdout: r.out, stderr: r.err };
};
const add = async (sql: any, title: string, body = '', project = 'demo', status = 'next') =>
  Number((await sql`select cb.task_add(project => ${project}, title => ${title}, body => ${body}, status => ${status})`)[0].task_add);
const count = async (sql: any) => Number((await sql`select count(*)::int n from cb.tasks`)[0].n);

test('cb bug and cb add refuse a card naming a test file an open card names, and point at it', async () => {
  const sql = await db();
  const first = await add(sql, 'main fails test/guard-fence.test.ts', 'the fence row');
  const n = await count(sql);
  const bug = cb(['bug', 'demo', 'fence test red on main', '-b', 'test/guard-fence.test.ts fails at line 40']);
  assert.notEqual(bug.status, 0, bug.stdout);
  assert.match(bug.stderr, new RegExp(`looks like #${first} \\(main fails test/guard-fence\\.test\\.ts\\): add a note there \\(cb log ${first} `));
  assert.match(bug.stderr, /--new/);
  const added = cb(['add', 'demo', 'fix guard-fence.test.ts', '-s', 'next']);
  assert.notEqual(added.status, 0, added.stdout);
  assert.match(added.stderr, new RegExp(`looks like #${first}`));
  assert.equal(await count(sql), n, 'nothing filed');
  // --new files it anyway
  const forced = cb(['bug', 'demo', 'another fence failure', '-b', 'test/guard-fence.test.ts, a different row', '--new']);
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(await count(sql), n + 1);
});

test('a runner job an open card names is a duplicate too', async () => {
  const sql = await db();
  const first = await add(sql, 'suite red', 'job #40100 failed on main');
  const r = cb(['bug', 'demo', 'main red', '-b', 'see job #40100']);
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, new RegExp(`looks like #${first}`));
  assert.equal(cb(['bug', 'demo', 'main red', '-b', 'see job #401000']).status, 0, 'another job number');
});

test('two filings of the same failure at once: the second waits for the first and names its card', async () => {
  const sql = await db();
  const file = (q: any, title: string) => q`select cb.task_add(project => 'demo', title => ${title}, status => 'next', dup_check => true)`;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let firstId = 0, filed!: () => void;
  const inserted = new Promise<void>((r) => { filed = r; });
  const a = sql.begin(async (tx: any) => { firstId = Number((await file(tx, 'red: test/race.test.ts'))[0].task_add); filed(); await gate; });
  await Promise.race([inserted, a]); // a failed first filing rejects here instead of waiting forever
  let settled = false;
  const b = file(sql, 'again test/race.test.ts').then(() => 'filed', (e: any) => String(e.message)).finally(() => { settled = true; });
  await new Promise((r) => setTimeout(r, 500));
  const waited = !settled;
  release(); // before any assert: an open transaction would hold the pool's end forever
  await a;
  assert.ok(waited, 'the second filing waits while the first is not committed');
  assert.match(await b, new RegExp(`looks like #${firstId} `));
  assert.equal(Number((await sql`select count(*)::int n from cb.tasks where title like '%race.test.ts'`)[0].n), 1);
});

test('a done or cancelled card, another project, another file and an internal add do not count', async () => {
  const sql = await db();
  await add(sql, 'old test/a.test.ts failure', '', 'demo', 'done');
  await add(sql, 'cancelled test/b.test.ts', '', 'demo', 'cancelled');
  await add(sql, 'other test/c.test.ts', '', 'other');
  await add(sql, 'open test/agents.test.ts');
  for (const body of ['test/a.test.ts fails', 'test/b.test.ts fails', 'test/c.test.ts fails', 'test/guard-agents.test.ts fails']) {
    const r = cb(['bug', 'demo', 'x', '-b', body]);
    assert.equal(r.status, 0, `${body}: ${r.stderr}`);
  }
  // SQL callers that do not ask for the check (the pollers, seeds) file as before
  await add(sql, 'again test/agents.test.ts');
});
