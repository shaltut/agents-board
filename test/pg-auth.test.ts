// #4946: the private test clusters took any local connection with no password, as superuser (so any Windows user on the
// PC could sign in and run programs as the server's user). Every cluster here is a scratch one on a free port.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { createServer, type AddressInfo } from 'node:net';
import { Worker } from 'node:worker_threads';
import postgres from 'postgres';
import { ensurePg } from '../db/pg.ts';
import { clusterPassword, localAuth, lockDown, otherTrustees } from '../db/pg-auth.ts';

const skip = process.platform !== 'win32' && 'Windows only';
const BIN = process.env.CB_PG_BIN ?? 'C:/Program Files/PostgreSQL/16/bin';
const tmp = mkdtempSync(join(tmpdir(), 'cb-pg-auth-'));
// where "which folder serves this port" is kept: never the real one in the user's profile
process.env.CB_PG_REGISTRY = join(tmp, 'registry');
delete process.env.PGPASSWORD;
const made: string[] = [];
after(() => {
  for (const dir of made) spawnSync(join(BIN, 'pg_ctl.exe'), ['-D', dir, 'stop', '-m', 'immediate', '-w'], { stdio: 'ignore' });
  rmSync(tmp, { recursive: true, force: true });
});

const freePort = () => new Promise<number>((r) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as AddressInfo).port; s.close(() => r(p)); }); });
function checkout(name: string) {
  const root = join(tmp, name), dir = join(root, '.pgdata');
  mkdirSync(root, { recursive: true });
  made.push(dir);
  return { root, dir };
}
const noPasswordEnv = () => ({ ...process.env, PGPASSWORD: '', PGPASSFILE: 'NUL' });
const psql = (port: number, sql: string, env: NodeJS.ProcessEnv = noPasswordEnv()) =>
  spawnSync(join(BIN, 'psql.exe'), ['-w', '-h', '127.0.0.1', '-p', String(port), '-U', 'cb', '-d', 'postgres', '-Atc', sql], { env, encoding: 'utf8', timeout: 30_000 });
const url = (port: number) => `postgres://cb@127.0.0.1:${port}/postgres`;

async function query(port: number, root: string, text: string) {
  const sql = postgres(url(port), { max: 1, onnotice: () => {}, ...localAuth(url(port), root) });
  try { return await sql.unsafe(text); } finally { await sql.end(); }
}

/** ensurePg in a child, so what it prints can be read: its exit code, and everything it said */
function tryEnsure(dir: string, port: number, adopt: boolean) {
  const js = `import(${JSON.stringify(new URL('../db/pg.ts', import.meta.url).href)}).then((m) => m.ensurePg(${JSON.stringify(dir)}, ${port}, ${adopt})).catch((e) => { console.log(e.message); process.exitCode = 1; })`;
  const r = spawnSync(process.execPath, ['-e', js], { encoding: 'utf8', timeout: 240_000 });
  return { status: r.status, said: r.stdout + r.stderr };
}
function ensureInChild(dir: string, port: number, adopt: boolean) {
  const r = tryEnsure(dir, port, adopt);
  assert.equal(r.status, 0, r.said);
  return r.said;
}

/** a cluster as db/pg.ts made it before #4946 */
function oldCluster(dir: string, port: number, start: boolean) {
  const run = (exe: string, args: string[]) => assert.equal(spawnSync(join(BIN, exe), args, { stdio: 'ignore', timeout: 180_000 }).status, 0, `${exe} ${args[0]}`);
  run('initdb.exe', ['-D', dir, '-U', 'cb', '--auth=trust', '-E', 'UTF8']);
  if (start) run('pg_ctl.exe', ['-D', dir, '-o', `-p ${port} -c listen_addresses=127.0.0.1`, '-l', join(dir, 'server.log'), '-w', 'start']);
}

/** the path's access list as SDDL (the same on every Windows language) */
function sddl(path: string) {
  const out = join(tmp, 'acl.txt');
  assert.equal(spawnSync('icacls', [path, '/save', out], { stdio: 'ignore' }).status, 0, `icacls ${path}`);
  return readFileSync(out, 'utf16le');
}
const EVERY_USER = /;;;(?:AU|BU|WD|IU)\)/;
/** as on this PC's data drives: every local user may change what is made under it */
function openToEveryUser(folder: string) {
  assert.equal(spawnSync('icacls', [folder, '/grant', '*S-1-5-11:(OI)(CI)M'], { stdio: 'ignore' }).status, 0);
}

/** nothing the cluster wrote, and nothing printed, holds the password */
function noLeak(dir: string, password: string, printed: string) {
  assert.ok(!printed.includes(password), 'printed');
  const log = join(dir, 'server.log');
  if (existsSync(log)) assert.ok(!readFileSync(log, 'utf8').includes(password), 'server.log');
}

test('a new cluster takes no sign-in without its password, and only this user can reach its files', { skip, timeout: 300_000 }, async () => {
  const { root, dir } = checkout('new');
  openToEveryUser(root);
  const port = await freePort();
  const printed = ensureInChild(dir, port, false);
  const bare = psql(port, 'select 1');
  assert.notEqual(bare.status, 0, 'a sign-in with no password got in');
  assert.match(bare.stderr, /no password supplied|password authentication failed/);
  assert.doesNotMatch(readFileSync(join(dir, 'pg_hba.conf'), 'utf8'), /^[^#\r\n]*\strust\s*$/m);
  const password = clusterPassword(port, root)!;
  assert.match(password ?? '', /^[A-Za-z0-9_-]{32,}$/);
  assert.equal((await query(port, root, 'select current_user as u'))[0]!.u, 'cb');
  assert.equal((await query(port, root, 'show listen_addresses'))[0]!.listen_addresses, '127.0.0.1');
  // a worktree's cluster can be the one serving 5434, which other checkouts use: its password is found from them too
  assert.equal(clusterPassword(port, join(tmp, 'elsewhere')), password);
  for (const p of [dir, join(dir, 'pg_hba.conf'), join(dir, 'cb-password')]) assert.doesNotMatch(sddl(p), EVERY_USER, p);
  noLeak(dir, password, printed);
  // run again: same password, nothing converted
  assert.equal(ensureInChild(dir, port, false).trim(), '');
  assert.equal(clusterPassword(port, root), password);
});

for (const start of [true, false]) test(`an old trust cluster (${start ? 'running' : 'stopped'}) is converted, keeps its data, and says so`, { skip, timeout: 300_000 }, async () => {
  const { root, dir } = checkout(`old-${start}`);
  openToEveryUser(root);
  const port = await freePort();
  oldCluster(dir, port, true);
  assert.equal(psql(port, 'create table kept as select 41 + 1 as n').status, 0);
  if (!start) assert.equal(spawnSync(join(BIN, 'pg_ctl.exe'), ['-D', dir, 'stop', '-w'], { stdio: 'ignore' }).status, 0);
  assert.match(sddl(join(dir, 'pg_hba.conf')), EVERY_USER, 'the fixture is open, as on the data drives');

  const printed = ensureInChild(dir, port, false);
  assert.match(printed, /now needs a password/);
  assert.ok(printed.includes(join(dir, 'cb-password')), printed);
  assert.match(printed, /older than #4946/);
  assert.notEqual(psql(port, 'select 1').status, 0, 'a sign-in with no password got in');
  assert.equal((await query(port, root, 'select n from kept'))[0]!.n, 42);
  for (const p of [dir, join(dir, 'pg_hba.conf'), join(dir, 'cb-password')]) assert.doesNotMatch(sddl(p), EVERY_USER, p);
  noLeak(dir, clusterPassword(port, root)!, printed);
});

test('a conversion cut short before pg_hba.conf changed is finished by the next run, with the same password', { skip, timeout: 300_000 }, async () => {
  const { root, dir } = checkout('half');
  const port = await freePort();
  oldCluster(dir, port, true);
  writeFileSync(join(dir, 'cb-password'), 'half-done-password-0123456789abcdef\n');
  ensureInChild(dir, port, false);
  assert.notEqual(psql(port, 'select 1').status, 0);
  assert.equal(clusterPassword(port, root), 'half-done-password-0123456789abcdef');
  assert.equal((await query(port, root, 'select 1 as ok'))[0]!.ok, 1);
});

test('the dev cluster is converted when its own checkout adopts it, and another checkout then finds its password', { skip, timeout: 300_000 }, async () => {
  const { root, dir } = checkout('dev');
  const other = checkout('another');
  const port = await freePort();
  oldCluster(dir, port, true);

  // another checkout may not use it while it takes sign-ins without a password: refused, with the checkout, the port and
  // one command; nothing of a folder that is not its own is changed
  const hba = readFileSync(join(dir, 'pg_hba.conf'), 'utf8');
  const refused = tryEnsure(other.dir, port, true);
  assert.equal(refused.status, 1, refused.said);
  const said = refused.said.replace(/\\/g, '/');
  assert.match(said, new RegExp(`127\\.0\\.0\\.1:${port} .*takes sign-ins without a password.*not used`, 's'));
  assert.ok(said.includes(root.replace(/\\/g, '/')), said);
  // this fixture's folder runs no code of ours and is no worktree, so the command is the one that works on any of them
  assert.match(said, /Run: "[^"]*pg_ctl\.exe" -D "[^"]*dev\/\.pgdata" stop$/m);
  assert.equal(psql(port, 'select 1').status, 0, 'left as it was');
  assert.equal(readFileSync(join(dir, 'pg_hba.conf'), 'utf8'), hba);
  // a checkout that has this code converts its own cluster: that is the command then
  mkdirSync(join(root, 'db'));
  writeFileSync(join(root, 'db', 'pg-auth.ts'), '');
  assert.match(tryEnsure(other.dir, port, true).said.replace(/\\/g, '/'), /Run: node "[^"]*dev\/db\/setup\.ts" --test$/m);
  assert.ok(!existsSync(other.dir), 'no cluster of its own was made');

  assert.match(ensureInChild(dir, port, true), /now needs a password/);
  assert.notEqual(psql(port, 'select 1').status, 0);
  assert.equal(clusterPassword(port, other.root), clusterPassword(port, root));
  assert.equal((await query(port, other.root, 'select 1 as ok'))[0]!.ok, 1);
  assert.equal(ensureInChild(other.dir, port, true).trim(), '', 'a secured cluster is adopted quietly');
});

test('a connection made while the cluster is down signs in once it is up (cb starts it and retries)', { skip, timeout: 300_000 }, async () => {
  const { root, dir } = checkout('late');
  const port = await freePort();
  // as server/db.ts connect() does it: the options are built before any cluster exists on the port
  const js = `process.env.CB_DATABASE_URL = ${JSON.stringify(url(port))};
    Promise.all([import(${JSON.stringify(new URL('../server/db.ts', import.meta.url).href)}), import(${JSON.stringify(new URL('../db/pg.ts', import.meta.url).href)})])
      .then(async ([db, pg]) => { pg.ensurePg(${JSON.stringify(dir)}, ${port}, true); const [r] = await db.sql\`select current_user as u\`; console.log('signed in as', r.u); await db.sql.end(); });`;
  const r = spawnSync(process.execPath, ['-e', js], { encoding: 'utf8', timeout: 240_000 });
  assert.match(r.stdout, /signed in as cb/, r.stdout + r.stderr);
  noLeak(dir, clusterPassword(port, root)!, r.stdout + r.stderr);
});

test('a password is offered only to the cluster it belongs to, on this machine, and never over one in the URL', () => {
  const { root, dir } = checkout('offer');
  mkdirSync(dir);
  writeFileSync(join(dir, 'cb-password'), 'a-password-that-must-stay-here-000000\n');
  const pidFile = (port: number) => writeFileSync(join(dir, 'postmaster.pid'), `1\n${dir}\n0\n${port}\n`);
  assert.equal(clusterPassword(5999, root), undefined, 'not running: whatever listens there is not this cluster');
  pidFile(5999);
  assert.equal(clusterPassword(5999, root), process.platform === 'win32' ? 'a-password-that-must-stay-here-000000' : undefined);
  assert.equal(clusterPassword(5998, root), undefined, 'another port');
  assert.deepEqual(localAuth('postgres://cb@db.example.invalid:5999/x', root), {}, 'another machine');
  assert.deepEqual(localAuth('postgres://cb:own@127.0.0.1:5999/x', root), {}, "the URL's own password wins");
  // postgres.js reads a list of hosts; new URL does not: connect() must not start failing on one
  assert.deepEqual(localAuth('postgres://cb@127.0.0.1:5999,127.0.0.1:5998/x', root), {}, 'a list of hosts');
  if (process.platform !== 'win32') { assert.deepEqual(localAuth('postgres://cb@127.0.0.1:5999/x', root), {}); return; }
  for (const host of ['127.0.0.1', 'localhost', '[::1]'])
    assert.equal((localAuth(`postgres://cb@${host}:5999/x`, root).password as () => string)(), 'a-password-that-must-stay-here-000000', host);
  // no cluster of ours there: PGPASSWORD still works for one started by hand
  process.env.PGPASSWORD = 'by-hand';
  try { assert.equal((localAuth('postgres://cb@127.0.0.1:5998/x', root).password as () => string)(), 'by-hand'); }
  finally { delete process.env.PGPASSWORD; }
});

// R1 on PR 248 and the lead's ruling: four ways round the first version.

/** A listener that asks every client to sign in its own way, and records what it is sent. A worker, because ensurePg
 *  blocks this thread while it runs psql. steps: the Authentication request it sends after each message it receives. */
const IMPOSTOR = `
const net = require('node:net');
const { parentPort, workerData } = require('node:worker_threads');
function ask(type, rest) {
  const head = Buffer.alloc(9);
  head[0] = 0x52; head.writeUInt32BE(8 + rest.length, 1); head.writeUInt32BE(type, 5);
  return Buffer.concat([head, rest]);
}
const none = Buffer.alloc(0);
const READY = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]);
net.createServer((c) => {
  let n = 0, nonce = '';
  c.on('error', () => {});
  c.on('data', (d) => {
    const text = d.toString('latin1');
    parentPort.postMessage(text);
    if (d.length === 8 && d.readUInt32BE(4) === 80877103) return c.write('N');
    nonce = (/r=([A-Za-z0-9+/=]+)/.exec(text) || [])[1] || nonce;
    const type = workerData.steps[n++];
    if (type === undefined) return c.destroy();
    if (type === 10) return c.write(ask(10, Buffer.from('SCRAM-SHA-256' + String.fromCharCode(0, 0))));
    if (type === 11) return c.write(ask(11, Buffer.from('r=' + nonce + 'x,s=c2FsdA==,i=1')));
    if (type === 0) return c.write(Buffer.concat([ask(0, none), READY]));
    c.write(ask(type, type === 5 ? Buffer.from('salt') : none));
  });
}).listen(workerData.port, '127.0.0.1', () => parentPort.postMessage(null));
`;

async function impostor(port: number, steps: number[]) {
  let heard = '';
  const w = new Worker(IMPOSTOR, { eval: true, workerData: { port, steps } });
  await new Promise<void>((ok, fail) => { w.once('error', fail); w.on('message', (m: string | null) => { if (m === null) ok(); else heard += m; }); });
  return { heard: () => heard, end: () => w.terminate() };
}
const settle = () => new Promise((r) => setTimeout(r, 300));

/** a cluster that crashed: its password and postmaster.pid stay, and something else may take the port */
function crashed(name: string, port: number) {
  const c = checkout(name);
  mkdirSync(c.dir);
  const password = 'crashed-cluster-password-0123456789ab';
  writeFileSync(join(c.dir, 'cb-password'), `${password}\n`);
  writeFileSync(join(c.dir, 'postmaster.pid'), `999999\n${c.dir}\n0\n${port}\n`);
  return { ...c, password };
}

const WAYS: [string, number[]][] = [['for it in clear text', [3]], ['for its md5', [5]], ['for it in clear text after offering SCRAM', [10, 3]],
  ['for nothing', [0]], ['for SCRAM and lets the client in without proving itself', [10, 11, 0]]];
for (const [way, steps] of WAYS) test(`whatever took a crashed cluster's port and asks ${way} gets no password and no query`, { skip, timeout: 60_000 }, async () => {
  const port = await freePort();
  const { root, password } = crashed(`taken-${steps.join('-')}`, port);
  const fake = await impostor(port, steps);
  const sql = postgres(url(port), { max: 1, onnotice: () => {}, connect_timeout: 5, fetch_types: false, ...localAuth(url(port), root) });
  try {
    await assert.rejects(async () => { await sql`select 'the-query-text'`; }, /not the Postgres this password belongs to/);
    await settle();
    assert.ok(!fake.heard().includes(password), 'the password itself was sent');
    assert.doesNotMatch(fake.heard(), /md5[0-9a-f]{32}/, 'an md5 of it was sent');
    assert.doesNotMatch(fake.heard(), /the-query-text/, 'the query was sent');
  } finally { await sql.end({ timeout: 1 }); await fake.end(); }
});

test("setup's own psql gives the password to nothing that asks for it in clear text", { skip, timeout: 120_000 }, async () => {
  const port = await freePort();
  const { dir, password } = crashed('taken-psql', port);
  writeFileSync(join(dir, 'PG_VERSION'), '16\n');
  writeFileSync(join(dir, 'pg_hba.conf'), 'host all all 127.0.0.1/32 scram-sha-256\n');
  const fake = await impostor(port, [3]);
  try {
    tryEnsure(dir, port, true);
    await settle();
    assert.ok(fake.heard().length > 0, 'the fake was reached');
    assert.ok(!fake.heard().includes(password), 'the password itself was sent');
  } finally { await fake.end(); }
});

/** who an access list names, over a folder and everything in it */
function trustees(folder: string) {
  const out = join(tmp, 'acl-all.txt');
  assert.equal(spawnSync('icacls', [folder, '/save', out, '/T', '/L'], { stdio: 'ignore' }).status, 0);
  return [...new Set([...readFileSync(out, 'utf16le').matchAll(/;;;([^)]+)\)/g)].map((m) => m[1]!))].sort();
}
// by full path: Git Bash has a whoami of its own
const me = () => /S-1-[\d-]+/.exec(execFileSync(join(process.env.SystemRoot!, 'System32', 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }))![0];
const others = (folder: string) => { const allowed = new Set(['SY', 'BA', me()]); return trustees(folder).filter((t) => !allowed.has(t)); };
const icacls = (path: string, ...args: string[]) => assert.equal(spawnSync('icacls', [path, ...args], { stdio: 'ignore' }).status, 0, args.join(' '));

/** grants of their own, which closing the inheritance alone leaves in place */
function grantExplicitly(folder: string, file: string, ownList: string) {
  icacls(folder, '/grant', '*S-1-5-11:(OI)(CI)M', '*S-1-5-32-546:(OI)(CI)R');
  icacls(file, '/grant', '*S-1-1-0:M');
  icacls(ownList, '/inheritance:d');
  icacls(ownList, '/grant', '*S-1-5-32-545:M');
}

test('closing a folder removes grants made on it and on anything in it, not only inherited ones', { skip, timeout: 60_000 }, () => {
  const folder = join(tmp, 'granted'), deep = join(folder, 'sub');
  mkdirSync(deep, { recursive: true });
  for (const f of ['plain', 'protected']) writeFileSync(join(deep, f), 'x');
  grantExplicitly(folder, join(deep, 'plain'), join(deep, 'protected'));
  assert.notDeepEqual(others(folder), []);
  lockDown(folder);
  assert.deepEqual(others(folder), []);
  assert.equal(readFileSync(join(deep, 'protected'), 'utf8'), 'x', 'this user still reads it');
});

test('an access list that still names anyone else is told apart', () => {
  const sid = 'S-1-5-21-1-2-3-1001';
  const closed = `x\r\nD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${sid})\r\nx\\f\r\nD:AI(A;ID;FA;;;SY)(A;ID;FA;;;${sid})\r\n`;
  assert.deepEqual(otherTrustees(closed, sid), []);
  assert.deepEqual(otherTrustees(`${closed}x\\g\r\nD:AI(A;;0x1301bf;;;AU)(A;ID;FA;;;SY)(A;;FR;;;S-1-5-21-1-2-3-1002)\r\n`, sid), ['AU', 'S-1-5-21-1-2-3-1002']);
  assert.deepEqual(otherTrustees('D:(A;;FA;;;LA)', 'S-1-5-21-1-2-3-500'), [], 'the built-in administrator is written LA');
  assert.deepEqual(otherTrustees('D:(A;;FA;;;LA)', sid), ['LA']);
});

test('a converted cluster keeps no grant made on its folder or files', { skip, timeout: 300_000 }, async () => {
  const { root, dir } = checkout('old-granted');
  const port = await freePort();
  oldCluster(dir, port, true);
  grantExplicitly(dir, join(dir, 'pg_hba.conf'), join(dir, 'postgresql.conf'));
  ensureInChild(dir, port, false);
  assert.deepEqual(others(dir), []);
  assert.equal((await query(port, root, 'select 1 as ok'))[0]!.ok, 1);
});

// pg_ctl status only says that the process postmaster.pid names is alive: after a crash its number, and the port in the
// same file, can be another cluster's
for (const adopt of [false, true]) test(`a stale postmaster.pid naming another live cluster changes nothing in that one (${adopt ? 'adopting' : 'its own cluster'})`, { skip, timeout: 300_000 }, async () => {
  const stale = checkout(`reuse-stale-${adopt}`), live = checkout(`reuse-live-${adopt}`);
  const port = await freePort();
  oldCluster(stale.dir, await freePort(), false);
  oldCluster(live.dir, port, true);
  writeFileSync(join(stale.dir, 'postmaster.pid'), readFileSync(join(live.dir, 'postmaster.pid')));
  assert.equal(spawnSync(join(BIN, 'pg_ctl.exe'), ['-D', stale.dir, 'status'], { stdio: 'ignore' }).status, 0, 'pg_ctl takes the other cluster for this one');
  const hba = () => [stale.dir, live.dir].map((d) => readFileSync(join(d, 'pg_hba.conf'), 'utf8'));
  const before = hba();
  const r = tryEnsure(stale.dir, port, adopt);
  assert.equal(r.status, 1, r.said);
  assert.match(r.said, adopt ? /takes sign-ins without a password.*not used/s : /is not the cluster in .*postmaster\.pid/s);
  assert.equal(psql(port, "select rolpassword is null from pg_authid where rolname = 'cb'").stdout.trim(), 't', "the other cluster's password is untouched");
  assert.deepEqual(hba(), before);
  assert.ok(!existsSync(join(stale.dir, 'cb-password')));
  assert.ok(!existsSync(join(tmp, 'registry', String(port))), 'nothing says the stale folder serves that port');
  rmSync(join(stale.dir, 'postmaster.pid'));
});

test('the line a conversion prints says what an older checkout has to do', { skip, timeout: 300_000 }, async () => {
  const { dir } = checkout('old-words');
  const port = await freePort();
  oldCluster(dir, port, true);
  assert.match(ensureInChild(dir, port, false), /no password supplied.*merge main into it.*set PGPASSWORD/s);
});
