// #4913 (#3222 S3): with a board address and this machine's key, cb works over the board's worker API and never reaches
// a database. cb runs from a copy of the code whose own database address is a trap (fixtures/hook-install.ts): the
// current cb, or a broken one, can reach no real board from here. The board is this process's, on the test database;
// every key here is made by that database and thrown away with it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { freshDb } from './helpers.ts'; // sets CB_DATABASE_URL before the server's db client loads
import { hookInstall } from './fixtures/hook-install.ts';

const { app } = await import('../server/main.ts');
const { sql: serverSql } = await import('../server/db.ts');
const { closeWorker } = await import('../server/worker.ts');
const { serve } = await import('@hono/node-server');

let server: any;
const url = await new Promise<string>((ok) => {
  server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (at: AddressInfo) => ok(`http://127.0.0.1:${at.port}`));
});
const clients: any[] = [];
const install = await hookInstall(after);
after(async () => {
  server.closeAllConnections?.();
  server.close();
  await closeWorker();
  await Promise.all([...clients.map((c) => c.end()), serverSql.end()]);
});

const ME = 'W1@testbox';
/** A wiped board with a teammate on project demo, and this machine's key installed in the copy. */
async function board() {
  await closeWorker();
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.user_add('cai', 'Cai'), cb.ensure_project('demo'), cb.user_project_add('cai', 'demo', 'ahmed')`;
  const [{ key }] = await sql`select cb.key_issue('testbox', 'machine', null) as key`;
  install.writeKey(url, key);
  const secret = (key as string).slice(-43);
  async function cb(args: string[], env: Record<string, string> = {}) {
    const r = await install.cb(args, { CB_BOARD_URL: url, CB_MACHINE: 'testbox', CB_ACTOR: ME, ...env });
    assert.ok(!`${r.out}${r.err}`.includes(secret), `cb ${args[0]} printed the key`);
    return r;
  }
  return { sql, cb, keyId: (key as string).split('_')[1]! };
}

test('cb files, reads and lists cards over the worker API, each write on the machine\'s key', { timeout: 120_000 }, async () => {
  const { sql, cb, keyId } = await board(), before = install.fallbacks();
  const added = await cb(['add', 'demo', 'synthetic card']);
  assert.equal(added.status, 0, added.err);
  const [{ id }] = await sql`select max(id) as id from cb.tasks`;
  const shown = await cb(['show', String(id)]);
  assert.equal(shown.status, 0, shown.err);
  assert.match(shown.out, /synthetic card/);
  for (const args of [['mine'], ['sessions', 'demo'], ['search', 'synthetic']]) {
    const r = await cb(args);
    assert.equal(r.status, 0, `cb ${args[0]}: ${r.err}`);
  }
  const [{ n }] = await sql`select count(*)::int as n from cb.events where client = ${keyId}`;
  assert.ok(n >= 1, 'the write did not come through the key');
  assert.equal(install.fallbacks(), before, 'cb in API mode went to a database');
});

// the key writes only as name@<its machine>, and the board's name for a machine (CB_MACHINE) need not be its hostname
test('with no name given and no pane bound, cb writes as session@<its board machine name>, on its key', { timeout: 120_000 }, async () => {
  const { sql, cb, keyId } = await board(), before = install.fallbacks();
  const r = await cb(['add', 'demo', 'synthetic card'], { CB_ACTOR: '' });
  assert.equal(r.status, 0, r.err);
  const [event] = await sql`select actor, client from cb.events order by id desc limit 1`;
  assert.deepEqual([event.actor, event.client], ['session@testbox', keyId]);
  assert.equal(install.fallbacks(), before);
});

test('cb ask --to a teammate works over the API, and an unknown name is still refused by name', { timeout: 120_000 }, async () => {
  const { sql, cb } = await board(), before = install.fallbacks();
  const ask = (to: string) => cb(['ask', 'demo', 'Which environment?', '-o', 'One (Recommended)=first', '-o', 'Two=second', '--to', to]);
  const ok = await ask('cai');
  assert.equal(ok.status, 0, ok.err);
  assert.equal((await sql`select assigned_to from cb.questions`)[0].assigned_to, 'cai');
  const wrong = await ask('nobody');
  assert.equal(wrong.status, 1, wrong.out);
  assert.match(wrong.err, /unknown user nobody/);
  assert.equal((await sql`select count(*)::int as n from cb.questions`)[0].n, 1);
  assert.equal(install.fallbacks(), before);
});

test('cb assign hands a card to a teammate over the API, and refuses an unknown name', { timeout: 120_000 }, async () => {
  const { sql, cb } = await board(), before = install.fallbacks();
  await sql`select cb.task_add(project => 'demo', title => 'synthetic card')`;
  const [{ id }] = await sql`select max(id) as id from cb.tasks`;
  const ok = await cb(['assign', `#${id}`, 'cai']);
  assert.equal(ok.status, 0, ok.err);
  const wrong = await cb(['assign', `#${id}`, 'nobody']);
  assert.equal(wrong.status, 1, wrong.out);
  assert.match(wrong.err, /unknown user nobody/);
  assert.equal((await sql`select assignee from cb.tasks where id = ${id}`)[0].assignee, 'cai');
  assert.equal(install.fallbacks(), before);
});

test('the owner\'s commands say that a worker key does not open them', { timeout: 120_000 }, async () => {
  const { cb } = await board(), before = install.fallbacks();
  for (const args of [['user', 'add', 'dee', 'Dee'], ['keys']]) {
    const r = await cb(args);
    assert.equal(r.status, 1, r.out);
    assert.match(r.err, /a worker key/, `cb ${args[0]}: ${r.err}`);
    assert.doesNotMatch(r.err, /deploy the board|does not exist/, args[0]);
  }
  assert.equal(install.fallbacks(), before);
});

test('a board address with no key: cb says how to install one, and does not fall back to a database', { timeout: 120_000 }, async () => {
  const { cb } = await board(), before = install.fallbacks(), empty = join(install.root, 'no-keys');
  mkdirSync(empty, { recursive: true });
  const r = await cb(['mine'], { CB_KEY_DIR: empty });
  assert.equal(r.status, 1, r.out);
  assert.match(r.err, /cb key install machine/);
  assert.equal(install.fallbacks(), before);
});

test('a board that cannot be reached: exit 3, named by its own address', { timeout: 120_000 }, async () => {
  const { cb } = await board(), before = install.fallbacks();
  const faults = join(install.root, 'faults'); // under node:test cb logs a fault only where it is told to
  install.writeKey('https://board.invalid'); // a key is sent only to the board it was installed for (#4929)
  const r = await cb(['mine'], { CB_BOARD_URL: 'https://board.invalid', CB_FAULTS_HOME: faults }); // never resolves
  assert.equal(r.status, 3, `${r.out}${r.err}`);
  assert.match(r.err, /board unreachable at board\.invalid/);
  assert.equal(install.fallbacks(), before);
  // the fault log (it is what cb triage files cards from) is about this board, and does not keep its name
  const lines = readdirSync(faults).flatMap((f) => readFileSync(join(faults, f), 'utf8').trim().split(/\r?\n/));
  assert.equal(lines.length, 1, lines.join(' | '));
  assert.equal(JSON.parse(lines[0]!).board, 'remote');
  assert.doesNotMatch(lines[0]!, /board\.invalid/);
});

test('a board on this machine that refuses: cb says so, and starts no database of its own', { timeout: 120_000 }, async () => {
  const { cb } = await board(), before = install.fallbacks();
  const closed = net.createServer();
  await new Promise<void>((ok) => closed.listen(0, '127.0.0.1', ok));
  const { port } = closed.address() as AddressInfo;
  await new Promise((ok) => closed.close(ok));
  install.writeKey(`http://127.0.0.1:${port}`);
  const r = await cb(['mine'], { CB_BOARD_URL: `http://127.0.0.1:${port}` });
  assert.equal(r.status, 1, `${r.out}${r.err}`);
  assert.ok(r.err.includes(`board refused the connection at 127.0.0.1:${port}`), r.err);
  assert.match(r.err, /cb key check/);
  assert.equal(install.fallbacks(), before);
});
