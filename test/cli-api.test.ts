// #4913 (#3222 S3): with a board address and this machine's key, cb works over the board's worker API and never reaches
// a database. cb runs from a copy of the code whose own database address is a trap (fixtures/hook-install.ts): the
// current cb, or a broken one, can reach no real board from here. The board is this process's, on the test database;
// every key here is made by that database and thrown away with it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { freshDb } from './helpers.ts'; // sets CB_DATABASE_URL before the server's db client loads
import { hookInstall } from './fixtures/hook-install.ts';
import { bridgeFiles, openBridge, seatKey } from '../cli/bridge.ts';
import { claudeEndpointPath } from '../cli/agents/claude.ts';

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

// R2 on #4934: every other case runs cb with no relay. Here a relay on the API serves its pane's cb. The two hold
// different keys, so the key on an event says which way a write went; the second run, with the relay gone, shows it does.
test('cb in a bound pane goes through its relay on the worker API, as the pane\'s seat', { timeout: 120_000 }, async () => {
  const { sql, cb, keyId } = await board(), before = install.fallbacks();
  const pane = `p-cli-relay-${process.pid}`, key = seatKey('testbox', pane);
  const seatFiles = [...['pid', 'log', 'held'].map((x) => join(tmpdir(), `cb-relay-${key}.${x}`)), bridgeFiles(key).info, claudeEndpointPath('testbox', pane)];
  const clear = () => { for (const f of seatFiles) rmSync(f, { force: true }); };
  const relayLog = () => { try { return readFileSync(seatFiles[1]!, 'utf8'); } catch { return 'the relay wrote no log'; } };

  const [{ text }] = await sql`select cb.key_issue('testbox', 'machine', null) as text`;
  const relayKeyId = (text as string).split('_')[1], relayKeys = join(install.root, 'relay-keys');
  mkdirSync(relayKeys, { recursive: true });
  writeFileSync(join(relayKeys, 'machine.key'), `${text}\n${new URL(url).origin}\n`); // as cb key install writes it
  await sql`select cb.iam('testbox', ${pane}, 'W7@testbox', 'demo')`;
  const paneEnv = { HERDR_PANE_ID: pane, CB_ACTOR: '' };
  const wrote = async (summary: string) => ({ ...(await sql`select actor, project, client from cb.events where kind = 'note' and summary = ${summary}`)[0] });

  // the seat's inbox: the relay stays while it listens
  const inboxPath = process.platform === 'win32' ? String.raw`\\.\pipe\cb-cli-relay-` + process.pid : join(tmpdir(), `cb-cli-relay-${process.pid}.sock`);
  const inbox = net.createServer((c) => { c.on('data', () => {}); c.on('error', () => {}); });
  clear();
  await new Promise<void>((ok) => inbox.listen(inboxPath, ok));
  const relay = install.start('cli/relay.ts', ['--child'], { CB_BOARD_URL: url, CB_MACHINE: 'testbox', CB_KEY_DIR: relayKeys, HERDR_PANE_ID: pane,
    CB_AGENT: '', CLAUDE_CODE_MESSAGING_SOCKET: inboxPath, CLAUDE_CODE_MESSAGING_TOKEN: 'tok' });
  const gone = new Promise((ok) => relay.once('exit', ok));
  const stop = async () => {
    if (inbox.listening) await new Promise((ok) => inbox.close(ok)); // its agent is gone: the relay leaves
    await Promise.race([gone, wait(8000)]);
    if (relay.exitCode === null && relay.signalCode === null) { relay.kill(); await Promise.race([gone, wait(5000)]); }
  };
  try {
    let serving = false;
    for (let i = 0; i < 200 && !serving; i++) {
      const bridge = await openBridge(key, url, { machine: 'testbox', pane });
      serving = !!bridge?.binding;
      await bridge?.end();
      if (!serving) await wait(100);
    }
    assert.ok(serving, relayLog());

    const through = await cb(['log', 'demo', 'synthetic note through the relay'], paneEnv);
    assert.equal(through.status, 0, `${through.err}\n${relayLog()}`);
    assert.deepEqual(await wrote('synthetic note through the relay'), { actor: 'W7@testbox', project: 'demo', client: relayKeyId });
    const search = await cb(['search', 'nothing-like-this'], paneEnv);
    assert.match(search.out, /^no card in demo /, search.err); // the project is the pane's binding

    await stop();
    rmSync(bridgeFiles(key).info, { force: true }); // a killed relay leaves it behind
    const direct = await cb(['log', 'demo', 'synthetic note with no relay'], paneEnv);
    assert.equal(direct.status, 0, direct.err);
    assert.deepEqual(await wrote('synthetic note with no relay'), { actor: 'W7@testbox', project: 'demo', client: keyId });
    assert.equal(install.fallbacks(), before, 'the relay or cb went to a database');
  } finally {
    await stop();
    clear();
  }
});

// #4934, found by test/help.test.ts in API mode: cb start is advice and exits 0, but a call the board refused read as
// "board unreachable ... (CB_REFUSED)": not what happened, and the reason and what to do about it were gone
test('cb start says why the board refused it, and does not call that unreachable', { timeout: 120_000 }, async () => {
  const { sql, cb } = await board(), before = install.fallbacks();
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.iam('testbox', 'p-start', 'W1@elsewhere', 'demo')`; // a name of another machine: this key refuses it
  const name = await cb(['start'], { HERDR_PANE_ID: 'p-start', CB_ACTOR: '' });
  assert.equal(name.status, 0, name.err);
  assert.match(name.out, /names an actor of its machine, like name@testbox/);
  assert.doesNotMatch(name.out, /board unreachable/);
  install.writeKey(url); // a key this board never issued
  const key = await cb(['start']);
  assert.equal(key.status, 0, key.err);
  assert.match(key.out, /refused this machine's key \(401\): run cb key check/);
  assert.doesNotMatch(key.out, /board unreachable/);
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
