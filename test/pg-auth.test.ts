// #4946: the private test clusters took any local connection with no password, as superuser (so any Windows user on the
// PC could sign in and run programs as the server's user). Every cluster here is a scratch one on a free port.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hostname, networkInterfaces, tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { createServer, type AddressInfo } from 'node:net';
import { Worker } from 'node:worker_threads';
import postgres from 'postgres';
import { ensurePg, openRefusal, ownWorktrees, samePath } from '../db/pg.ts';
import { clusterPassword, localAuth, lockDown, otherTrustees, requireOwn } from '../db/pg-auth.ts';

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

  // another checkout may not use it while it takes sign-ins without a password: refused, and nothing of a folder that is
  // not its own is changed. This folder is no worktree of this repo, so the folder it names is only the server's word:
  // it is not repeated and no command is built from it, even when it looks like a checkout with this code
  const hba = readFileSync(join(dir, 'pg_hba.conf'), 'utf8');
  mkdirSync(join(root, 'db'));
  writeFileSync(join(root, 'db', 'pg-auth.ts'), '');
  const refused = tryEnsure(other.dir, port, true);
  assert.equal(refused.status, 1, refused.said);
  const said = refused.said.replace(/\\/g, '/');
  assert.match(said, new RegExp(`127\\.0\\.0\\.1:${port} takes sign-ins without a password.*not used.*stop that cluster`, 's'));
  assert.ok(!said.includes(root.replace(/\\/g, '/')), said);
  assert.doesNotMatch(said, /node "|pg_ctl|setup\.ts/);
  assert.equal(psql(port, 'select 1').status, 0, 'left as it was');
  assert.equal(readFileSync(join(dir, 'pg_hba.conf'), 'utf8'), hba);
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
  assert.deepEqual(localAuth('postgres://cb@db1.example.invalid:5999,db2.example.invalid:5998/x', root), {}, 'a list of remote hosts');
  if (process.platform !== 'win32') { assert.deepEqual(localAuth('postgres://cb@127.0.0.1:5999/x', root), {}); return; }
  // anything not proven to be remote-only TCP fails closed (never unguarded {}): host lists touching loopback, TLS on loopback, pipes, bad URLs
  process.env.PGPASSWORD = 'by-hand';
  try {
    for (const u of [
      'postgres://cb@127.0.0.1:5999,127.0.0.1:5998/x',
      'postgres://cb@127.0.0.1:5999,db.example.invalid:5998/x',
      'postgres://cb@db.example.invalid:5998,127.0.0.1:5999/x',
      'postgres://cb@127.0.0.1:5999/x?sslmode=prefer',
      'postgres://cb@127.0.0.1:5999/x?ssl=require',
      'postgres://cb@127.0.0.1:5999/x?ssl=allow',
      'postgres://cb@127.0.0.1:5999/x?sslmode=require',
      'postgres://cb@127.0.0.1:5999/x?ssl=disable&ssl=require',
      'not a url',
    ]) {
      const auth = localAuth(u, root);
      assert.equal(typeof auth.password, 'function', `must fail closed for ${u}`);
      assert.equal(auth.password!(), '', `must offer no password for ${u}`);
    }
    // postgres.js ignores ?password= query params and still reads PGPASSWORD, so ?password= must not disable the guard
    assert.equal(typeof localAuth('postgres://cb@127.0.0.1:5999/x?password=ignored', root).socket, 'function');
    const prevSsl = process.env.PGSSL;
    try {
      process.env.PGSSL = 'require';
      const auth = localAuth('postgres://cb@127.0.0.1:5999/x', root);
      assert.equal(typeof auth.password, 'function', 'PGSSL=require on loopback must fail closed');
      assert.equal(auth.password!(), '', 'PGSSL=require on loopback offers no password');
    } finally { if (prevSsl === undefined) delete process.env.PGSSL; else process.env.PGSSL = prevSsl; }
  } finally { delete process.env.PGPASSWORD; }
  for (const host of ['127.0.0.1', 'localhost', 'LOCALHOST', 'localhost.', '[::1]'])
    assert.equal((localAuth(`postgres://cb@${host}:5999/x`, root).password as (() => string) | undefined)?.(), 'a-password-that-must-stay-here-000000', host);
  // host-less URLs (postgres:///x) follow postgres.js: PGHOST || 'localhost' and PGPORT || 5432
  const prevHost = process.env.PGHOST, prevPort = process.env.PGPORT;
  try {
    delete process.env.PGHOST; process.env.PGPORT = '5999';
    assert.equal((localAuth('postgres:///x', root).password as (() => string) | undefined)?.(), 'a-password-that-must-stay-here-000000', 'postgres:///x with PGPORT');
    process.env.PGHOST = '127.0.0.1';
    assert.equal((localAuth('postgres:///x', root).password as (() => string) | undefined)?.(), 'a-password-that-must-stay-here-000000', 'postgres:///x with PGHOST=127.0.0.1');
    process.env.PGHOST = 'db.example.invalid';
    assert.deepEqual(localAuth('postgres:///x', root), {}, 'postgres:///x with remote PGHOST');
  } finally {
    if (prevHost === undefined) delete process.env.PGHOST; else process.env.PGHOST = prevHost;
    if (prevPort === undefined) delete process.env.PGPORT; else process.env.PGPORT = prevPort;
  }
  // another loopback address (127.0.0.2) is never one of our private clusters, so it never gets the cluster's password
  assert.equal((localAuth('postgres://cb@127.0.0.2:5999/x', root).password as (() => string) | undefined)?.(), '', '127.0.0.2 never gets a cluster password');
  // no cluster of ours there: PGPASSWORD still works for one started by hand
  process.env.PGPASSWORD = 'by-hand';
  try {
    assert.equal((localAuth('postgres://cb@127.0.0.1:5998/x', root).password as () => string)(), 'by-hand');
    assert.equal((localAuth('postgres://cb@127.0.0.2:5999/x', root).password as () => string)(), 'by-hand');
  } finally { delete process.env.PGPASSWORD; }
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
const AUTH_FAIL = (() => {
  const body = Buffer.from('SFATAL\\0C28P01\\0Mauth failed\\0\\0'.replace(/\\0/g, String.fromCharCode(0)));
  const head = Buffer.alloc(5); head[0] = 0x45; head.writeUInt32BE(4 + body.length, 1);
  return Buffer.concat([head, body]);
})();
const srv = net.createServer((c) => {
  let n = 0, nonce = '';
  c.on('error', () => {});
  c.on('data', (d) => {
    const text = d.toString('latin1');
    parentPort.postMessage(text);
    if (d.length === 8 && d.readUInt32BE(4) === 80877103) return c.write('N');
    nonce = (/r=([A-Za-z0-9+/=]+)/.exec(text) || [])[1] || nonce;
    const type = workerData.steps[n++];
    if (type === undefined) return c.destroy();
    if (type === -1) return c.end(AUTH_FAIL);
    if (type === 10) return c.write(ask(10, Buffer.from('SCRAM-SHA-256' + String.fromCharCode(0, 0))));
    if (type === 11) return c.write(ask(11, Buffer.from('r=' + nonce + 'x,s=c2FsdA==,i=1')));
    if (type === 0) return c.write(Buffer.concat([ask(0, none), READY]));
    c.write(ask(type, type === 5 ? Buffer.from('salt') : none));
  });
});
if (workerData.path) srv.listen(workerData.path, () => parentPort.postMessage(null));
else srv.listen(workerData.port, workerData.host || '127.0.0.1', () => parentPort.postMessage(null));
`;

async function impostor(port: number, steps: number[], host = '127.0.0.1', path?: string) {
  let heard = '';
  const w = new Worker(IMPOSTOR, { eval: true, workerData: { port, steps, host, path } });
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

// The lead's review of b44f4b8: HIGH 1 still open in test runs, and two MEDIUMs.

const SHELL_PASSWORD = 'a-password-from-a-shell-0123456789';
/** a client as the tests and cb build it, on a port where no cluster of ours is recorded */
const shellClient = (port: number, host = '127.0.0.1') => {
  const target = `postgres://cb@${host}:${port}/postgres`;
  return postgres(target, { max: 1, onnotice: () => {}, connect_timeout: 5, fetch_types: false, ...localAuth(target, join(tmp, 'no-checkout')) });
};

for (const [way, steps] of [['in clear text', [3]], ['as its md5', [5]], ['in clear text after offering SCRAM', [10, 3]]] as [string, number[]][])
  test(`PGPASSWORD is not sent ${way} to whatever holds a local port with no cluster of ours recorded`, { skip, timeout: 60_000 }, async () => {
    const port = await freePort();
    const fake = await impostor(port, steps);
    process.env.PGPASSWORD = SHELL_PASSWORD;
    const sql = shellClient(port);
    try {
      await assert.rejects(async () => { await sql`select 1`; }, /PGPASSWORD is sent only by SCRAM.*database URL/s);
      await settle();
      assert.ok(!fake.heard().includes(SHELL_PASSWORD), 'the password itself was sent');
      assert.doesNotMatch(fake.heard(), /md5[0-9a-f]{32}/, 'an md5 of it was sent');
    } finally { delete process.env.PGPASSWORD; await sql.end({ timeout: 1 }); await fake.end(); }
  });

for (const [way, steps] of [['in clear text', [3]], ['as its md5', [5]]] as [string, number[]][])
  test(`PGPASSWORD is not sent ${way} to another loopback address (127.0.0.2)`, { skip, timeout: 60_000 }, async () => {
    const port = await freePort();
    const fake = await impostor(port, steps, '127.0.0.2');
    process.env.PGPASSWORD = SHELL_PASSWORD;
    const sql = shellClient(port, '127.0.0.2');
    try {
      await assert.rejects(async () => { await sql`select 1`; }, /127\.0\.0\.2:\d+.*PGPASSWORD is sent only by SCRAM.*database URL/s);
      await settle();
      assert.ok(!fake.heard().includes(SHELL_PASSWORD), 'the password itself was sent');
      assert.doesNotMatch(fake.heard(), /md5[0-9a-f]{32}/, 'an md5 of it was sent');
    } finally { delete process.env.PGPASSWORD; await sql.end({ timeout: 1 }); await fake.end(); }
  });

for (const host of ['LOCALHOST', 'localhost.'])
  test(`PGPASSWORD is not sent in clear text when localhost is spelled ${host}`, { skip, timeout: 60_000 }, async () => {
    const port = await freePort();
    const fake = await impostor(port, [3]);
    process.env.PGPASSWORD = SHELL_PASSWORD;
    const sql = shellClient(port, host);
    try {
      await assert.rejects(async () => { await sql`select 1`; }, /PGPASSWORD is sent only by SCRAM.*database URL/s);
      await settle();
      assert.ok(!fake.heard().includes(SHELL_PASSWORD), 'the password itself was sent');
    } finally { delete process.env.PGPASSWORD; await sql.end({ timeout: 1 }); await fake.end(); }
  });

for (const pgHost of [undefined, '127.0.0.1'])
  test(`PGPASSWORD is not sent in clear text for host-less postgres:///x with PGHOST ${pgHost ?? 'unset'} and PGPORT set`, { skip, timeout: 60_000 }, async (t) => {
    const port = await freePort();
    const fake = await impostor(port, [3]);
    t.after(() => fake.end());
    const prevHost = process.env.PGHOST, prevPort = process.env.PGPORT;
    if (pgHost === undefined) delete process.env.PGHOST; else process.env.PGHOST = pgHost;
    process.env.PGPORT = String(port);
    process.env.PGPASSWORD = SHELL_PASSWORD;
    const sql = postgres('postgres:///postgres', { max: 1, onnotice: () => {}, connect_timeout: 5, fetch_types: false, ...localAuth('postgres:///postgres', join(tmp, 'no-checkout')) });
    t.after(() => sql.end({ timeout: 1 }));
    try {
      await assert.rejects(async () => { await sql`select 1`; }, /PGPASSWORD is sent only by SCRAM.*database URL/s);
      await settle();
      assert.ok(!fake.heard().includes(SHELL_PASSWORD), 'the password itself was sent');
    } finally {
      delete process.env.PGPASSWORD;
      if (prevHost === undefined) delete process.env.PGHOST; else process.env.PGHOST = prevHost;
      if (prevPort === undefined) delete process.env.PGPORT; else process.env.PGPORT = prevPort;
    }
  });

// Inverted fail-closed guard: every target postgres.js can reach (PGHOST lists, host:port, named pipes, URL host lists,
// sslmode=prefer plain fallback, PGSSLMODE ignored by postgres.js) never leaks PGPASSWORD to a local listener.
const LEAK_CASES: { name: string; setup: (port: number) => { target: string; env: Record<string, string | undefined>; pipe?: string; expectScramErr?: boolean } }[] = [
  { name: 'PGHOST list starting with loopback (127.0.0.1,db.example.invalid)', setup: (p) => ({ target: 'postgres:///postgres', env: { PGHOST: '127.0.0.1,db.example.invalid', PGPORT: String(p) } }) },
  { name: 'PGHOST list ending with loopback (db.example.invalid,127.0.0.1)', setup: (p) => ({ target: 'postgres:///postgres', env: { PGHOST: 'db.example.invalid,127.0.0.1', PGPORT: String(p) } }) },
  { name: 'PGHOST with host:port (127.0.0.1:<port>)', setup: (p) => ({ target: 'postgres:///postgres', env: { PGHOST: `127.0.0.1:${p}`, PGPORT: undefined }, expectScramErr: true }) },
  { name: 'PGHOST named pipe (//./pipe/...)', setup: (p) => { const base = `//./pipe/cb-pg-auth-${process.pid}-${p}`; return { target: 'postgres:///postgres', env: { PGHOST: base, PGPORT: String(p) }, pipe: `${base}/.s.PGSQL.${p}` }; } },
  { name: 'URL host list (127.0.0.1:<p>,127.0.0.1:<p>)', setup: (p) => ({ target: `postgres://cb@127.0.0.1:${p},127.0.0.1:${p}/postgres`, env: {} }) },
  { name: 'URL ?sslmode=prefer falling back to plain text', setup: (p) => ({ target: `postgres://cb@127.0.0.1:${p}/postgres?sslmode=prefer`, env: {} }) },
  { name: 'PGSSLMODE=require (ignored by postgres.js, stays plain text)', setup: (p) => ({ target: url(p), env: { PGSSLMODE: 'require' }, expectScramErr: true }) },
];
for (const c of LEAK_CASES)
  test(`PGPASSWORD is not leaked via ${c.name}`, { skip, timeout: 60_000 }, async (t) => {
    const port = await freePort();
    const { target, env, pipe, expectScramErr } = c.setup(port);
    const fake = await impostor(port, [3, -1], '127.0.0.1', pipe);
    t.after(() => fake.end());
    const saved: Record<string, string | undefined> = { PGPASSWORD: process.env.PGPASSWORD };
    for (const k of Object.keys(env)) { saved[k] = process.env[k]; if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
    process.env.PGPASSWORD = SHELL_PASSWORD;
    const sql = postgres(target, { max: 1, onnotice: () => {}, connect_timeout: 5, fetch_types: false, ...localAuth(target, join(tmp, 'no-checkout')) });
    t.after(() => sql.end({ timeout: 1 }));
    try {
      await assert.rejects(async () => { await sql`select 1`; }, expectScramErr ? /PGPASSWORD is sent only by SCRAM/ : /auth failed|PGPASSWORD is sent only by SCRAM/);
      await settle();
      assert.ok(fake.heard().length > 0, 'the fake listener was reached');
      assert.ok(!fake.heard().includes(SHELL_PASSWORD), 'the password itself was leaked');
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

// #5065: unbracketed IPv6 PGHOST (which postgres.js splits on ':' into a single-label name) and this machine's own
// FQDN or interface addresses must never count as remote. Synthetic values only.
test('#5065: unbracketed IPv6 PGHOST fails closed instead of returning unguarded {}', { skip }, () => {
  const noCheckout = join(tmp, 'no-checkout');
  const savedHost = process.env.PGHOST, savedPw = process.env.PGPASSWORD;
  process.env.PGPASSWORD = SHELL_PASSWORD;
  try {
    for (const raw of ['fe80::1', '2001:db8::1', '::1']) {
      process.env.PGHOST = raw;
      const auth = localAuth('postgres:///postgres', noCheckout);
      assert.equal(typeof auth.password, 'function', `unbracketed PGHOST=${raw} must fail closed`);
      assert.equal(auth.password!(), '', `unbracketed PGHOST=${raw} must offer no password`);
    }
    // bracketed remote IPv6 (not on a local interface) still counts as remote; bracketed [::1] stays guarded by SCRAM
    process.env.PGHOST = '[2001:db8::99]';
    assert.deepEqual(localAuth('postgres:///postgres', noCheckout, { hostname: 'box-test', addresses: ['192.0.2.10'] }), {}, 'bracketed remote IPv6');
    process.env.PGHOST = '[::1]';
    const lo = localAuth('postgres:///postgres', noCheckout);
    assert.equal(typeof lo.socket, 'function', 'bracketed [::1] keeps scramOnlySocket');
  } finally {
    if (savedHost === undefined) delete process.env.PGHOST; else process.env.PGHOST = savedHost;
    if (savedPw === undefined) delete process.env.PGPASSWORD; else process.env.PGPASSWORD = savedPw;
  }
});

test('#5065: this machine\'s own FQDN and interface addresses fail closed (synthetic machine)', { skip }, () => {
  const noCheckout = join(tmp, 'no-checkout');
  const synth = { hostname: 'box-test', addresses: ['192.0.2.10', '2001:db8::10', 'fe80::10%5'] };
  const synthFqdn = { hostname: 'box-test.corp.example', addresses: ['192.0.2.10'] };
  const savedHost = process.env.PGHOST, savedPw = process.env.PGPASSWORD;
  process.env.PGPASSWORD = SHELL_PASSWORD;
  try {
    for (const target of [
      'postgres://cb@box-test.corp.example:5432/x',
      'postgres://cb@BOX-TEST.HOME.ARPA.:5432/x',
      'postgres://cb@box-test.tailnet.ts.net:5432/x',
      'postgres://cb@192.0.2.10:5432/x',
      'postgres://cb@0xc000020a:5432/x',
      'postgres://cb@[::ffff:192.0.2.10]:5432/x',
      'postgres://cb@[2001:db8::10]:5432/x',
      'postgres://cb@[2001:0DB8:0:0:0:0:0:0010]:5432/x',
      'postgres://cb@[fe80::10]:5432/x',
      'postgres://cb@192.0.2.10:5432,db.example.invalid:5432/x',
    ]) {
      const auth = localAuth(target, noCheckout, synth);
      assert.equal(typeof auth.password, 'function', `must fail closed for ${target}`);
      assert.equal(auth.password!(), '', `must offer no password for ${target}`);
    }
    // when os.hostname() itself is an FQDN, other FQDNs with the same host label also fail closed
    for (const target of ['postgres://cb@box-test.corp.example:5432/x', 'postgres://cb@box-test.other.example:5432/x']) {
      const auth = localAuth(target, noCheckout, synthFqdn);
      assert.equal(typeof auth.password, 'function', `must fail closed for ${target}`);
      assert.equal(auth.password!(), '', `must offer no password for ${target}`);
    }
    // PGHOST naming a local interface address also fails closed
    process.env.PGHOST = '192.0.2.10';
    const viaEnv = localAuth('postgres:///x', noCheckout, synth);
    assert.equal(typeof viaEnv.password, 'function', 'PGHOST own LAN IP must fail closed');
    assert.equal(viaEnv.password!(), '', 'PGHOST own LAN IP offers no password');
    delete process.env.PGHOST;
    // genuinely remote hosts (including a prefix-similar name) still return {}
    for (const remote of [
      'postgres://cb@box-test-db.example.invalid:5432/x',
      'postgres://cb@192.0.2.99:5432/x',
      'postgres://cb@[2001:db8::99]:5432/x',
      'postgres://cb@db.example.invalid:5432/x',
    ]) {
      assert.deepEqual(localAuth(remote, noCheckout, synth), {}, `remote host ${remote} stays unguarded`);
    }
    // URL with explicit password still wins even on an own LAN address
    assert.deepEqual(localAuth('postgres://cb:own@192.0.2.10:5432/x', noCheckout, synth), {}, 'explicit URL password wins');
  } finally {
    if (savedHost === undefined) delete process.env.PGHOST; else process.env.PGHOST = savedHost;
    if (savedPw === undefined) delete process.env.PGPASSWORD; else process.env.PGPASSWORD = savedPw;
  }
});

test('#5065: default localAuth reads os.hostname() FQDN and os.networkInterfaces() addresses', { skip }, () => {
  const noCheckout = join(tmp, 'no-checkout');
  const savedPw = process.env.PGPASSWORD;
  process.env.PGPASSWORD = SHELL_PASSWORD;
  try {
    const ownFqdn = `postgres://cb@${hostname()}.example.invalid:5432/x`;
    const byFqdn = localAuth(ownFqdn, noCheckout);
    assert.equal(typeof byFqdn.password, 'function', 'own FQDN fails closed');
    assert.equal(byFqdn.password!(), '', 'own FQDN offers no password');

    const ownAddr = Object.values(networkInterfaces()).flat().find((i) => i && !i.internal && i.address)?.address;
    if (ownAddr) {
      const bare = ownAddr.split('%')[0]!;
      const host = bare.includes(':') ? `[${bare}]` : bare;
      const byAddr = localAuth(`postgres://cb@${host}:5432/x`, noCheckout);
      assert.equal(typeof byAddr.password, 'function', 'own interface address fails closed');
      assert.equal(byAddr.password!(), '', 'own interface address offers no password');
    }
  } finally {
    if (savedPw === undefined) delete process.env.PGPASSWORD; else process.env.PGPASSWORD = savedPw;
  }
});

test('#5065: loopback paths never read networkInterfaces(), and remote multi-host reads it once', { skip }, () => {
  const noCheckout = join(tmp, 'no-checkout');
  let reads = 0;
  const machine = { hostname: 'box-test', addresses: () => { reads++; return ['192.0.2.10']; } };
  const savedHost = process.env.PGHOST;
  delete process.env.PGHOST;
  try {
    for (const u of [
      'postgres://cb@127.0.0.1:5434/x',
      'postgres://cb@localhost:5434/x',
      'postgres://cb@[::1]:5434/x',
      'postgres://cb@127.0.0.2:5434/x',
      'postgres:///x',
      'postgres://cb@db.example.invalid:5432,127.0.0.1:5434/x',
    ]) {
      localAuth(u, noCheckout, machine);
      assert.equal(reads, 0, `loopback/mixed target ${u} must not read interfaces`);
    }
    assert.deepEqual(localAuth('postgres://cb@db1.example.invalid:5432,db2.example.invalid:5432/x', noCheckout, machine), {});
    assert.equal(reads, 1, 'remote host list reads interfaces once per call');
  } finally {
    if (savedHost === undefined) delete process.env.PGHOST; else process.env.PGHOST = savedHost;
  }
});

test('a server started by hand that takes sign-ins without a password still works with PGPASSWORD set', { skip, timeout: 60_000 }, async () => {
  const port = await freePort();
  const fake = await impostor(port, [0]);
  process.env.PGPASSWORD = SHELL_PASSWORD;
  const sql = shellClient(port);
  try {
    sql`select 'the-query-text'`.catch(() => {});
    await settle(); await settle();
    assert.match(fake.heard(), /the-query-text/);
    assert.ok(!fake.heard().includes(SHELL_PASSWORD));
  } finally { delete process.env.PGPASSWORD; await sql.end({ timeout: 1 }); await fake.end(); }
});

test("the test helpers put no password in the environment, and their clients send a shell's PGPASSWORD to nothing in clear text", { skip, timeout: 400_000 }, async () => {
  const port = await freePort();
  const fake = await impostor(port, [3]);
  // a child: the helpers set up this checkout's own test database, as every test file does
  const js = `import(${JSON.stringify(new URL('./helpers.ts', import.meta.url).href)}).then(async (h) => {
    const sql = await h.freshDb(); const [r] = await sql\`select current_user as u\`; await sql.end();
    console.log('signed in as', r.u, 'PGPASSWORD', 'PGPASSWORD' in process.env ? 'set' : 'unset');
    process.env.PGPASSWORD = ${JSON.stringify(SHELL_PASSWORD)};
    const other = h.postgres(${JSON.stringify(url(port))}, { max: 1, connect_timeout: 5, fetch_types: false });
    await other\`select 1\`.catch((e) => console.log('refused:', e.message));
    await other.end({ timeout: 1 });
  }).catch((e) => { console.log(e.message); process.exitCode = 1; })`;
  try {
    const r = spawnSync(process.execPath, ['-e', js], { cwd: join(import.meta.dirname, '..'), encoding: 'utf8', timeout: 360_000 });
    assert.match(r.stdout, /signed in as cb PGPASSWORD unset/, r.stdout + r.stderr);
    assert.match(r.stdout, /refused: .*PGPASSWORD is sent only by SCRAM/, r.stdout + r.stderr);
    await settle();
    assert.ok(!fake.heard().includes(SHELL_PASSWORD), 'the password itself was sent');
  } finally { await fake.end(); }
});

// a client built straight from the library would skip the listener check
test('every test file builds its database client with the listener check', () => {
  const own = ['helpers.ts', 'pg-auth.test.ts', 'pg.test.ts']; // the helper itself, and the two files that pass localAuth
  const bare = readdirSync(import.meta.dirname).filter((f) => f.endsWith('.ts') && !own.includes(f))
    .filter((f) => /from 'postgres'|import\('postgres'\)/.test(readFileSync(join(import.meta.dirname, f), 'utf8')));
  assert.deepEqual(bare, []);
});

// only the password block is run, never the script: the script copies a board to another machine
const BASH = process.platform === 'win32' ? join(process.env.ProgramFiles ?? 'C:/Program Files', 'Git', 'bin', 'bash.exe') : 'bash';
test("the copy script gives the PC cluster's password to the local psql and pg_dump only, and only by SCRAM",
  { skip: process.platform === 'win32' && !existsSync(BASH) && 'no Git bash', timeout: 60_000 }, () => {
    const script = readFileSync(join(import.meta.dirname, '..', 'deploy', 'copy-to-vps.sh'), 'utf8');
    assert.doesNotMatch(script, /export\s+[^\n]*PGPASSWORD/);
    const code = script.split('\n').filter((l) => !l.trimStart().startsWith('#'));
    for (const l of code) if (/\$PGBIN\/(psql|pg_dump)\.exe/.test(l)) assert.match(l, /local_pg "\$PGBIN\//, l);
    assert.ok(code.some((l) => /local_pg "\$PGBIN\/pg_dump\.exe"/.test(l)));
    const block = /^# --- the PC cluster's password.*?^# --- end of the password block$/ms.exec(script)?.[0];
    assert.ok(block, 'the password block');
    const here = mkdtempSync(join(tmp, 'copy-'));
    mkdirSync(join(here, '.pgdata'));
    writeFileSync(join(here, '.pgdata', 'cb-password'), 'synthetic-cluster-password\n');
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.PGPASSWORD; delete env.PGREQUIREAUTH;
    const show = 'env | grep -E "^PG(PASSWORD|REQUIREAUTH)=" | sort';
    const run = `set -euo pipefail\n${block}\necho local; local_pg sh -c '${show}'\necho other; sh -c '${show} || true'`;
    const r = spawnSync(BASH, ['-c', run], { cwd: here, env, encoding: 'utf8', timeout: 30_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.replace(/\r/g, ''), 'local\nPGPASSWORD=synthetic-cluster-password\nPGREQUIREAUTH=scram-sha-256\nother\n');
  });

test('a command is printed only for a worktree of this repository, spelled as git spells it', { skip }, () => {
  const tree = join(tmp, 'a-tree');
  mkdirSync(join(tree, '.pgdata'), { recursive: true });
  const claimed = join(tree, '.pgdata');
  assert.match(openRefusal(5990, claimed, [tree]), /Run: "[^"]*pg_ctl\.exe" -D "[^"]*a-tree[\\/]\.pgdata" stop$/);
  mkdirSync(join(tree, 'db'));
  writeFileSync(join(tree, 'db', 'pg-auth.ts'), '');
  const known = openRefusal(5990, claimed.toUpperCase(), [tree]);
  assert.match(known, /Run: node "[^"]*a-tree[\\/]db[\\/]setup\.ts" --test$/);
  assert.ok(known.includes(tree), "git's spelling, not the server's");
  const unknown = openRefusal(5990, join(tmp, 'someone', '.pgdata'), [tree]);
  assert.match(unknown, /127\.0\.0\.1:5990 .*stop that cluster/s);
  assert.doesNotMatch(unknown, /someone|node "|pg_ctl/);
});

test("this repository's own worktrees are known from git", { skip }, () => {
  const root = join(import.meta.dirname, '..');
  assert.ok(ownWorktrees(root).some((t) => samePath(t, root)), ownWorktrees(root).join('\n'));
  assert.deepEqual(ownWorktrees(tmp), []);
});

test('a folder another account owns is told apart', { skip, timeout: 60_000 }, () => {
  const mine = join(tmp, 'mine', 'deeper');
  mkdirSync(mine, { recursive: true });
  writeFileSync(join(mine, 'f'), 'x');
  requireOwn(join(tmp, 'mine'));
  requireOwn(join(tmp, 'mine', 'not-made-yet', '.pgdata'));
  // Windows' own folder belongs to TrustedInstaller; the check reads it and stops at the first item that is not ours
  assert.throws(() => requireOwn(process.env.SystemRoot!), /owned by S-1-5-80-/);
});

/** a user who may write into Windows' folder would really make a cluster there in the red state: that row is left out */
function mayWriteSystemRoot() {
  try { rmSync(mkdtempSync(join(process.env.SystemRoot!, 'cb-4946-')), { recursive: true }); return true; } catch { return false; }
}
test('no cluster is made in a folder another account owns', { skip: skip || (mayWriteSystemRoot() && 'this user may write there'), timeout: 120_000 }, async () => {
  const r = tryEnsure(join(process.env.SystemRoot!, 'cb-4946-no-such-folder', '.pgdata'), await freePort(), false);
  assert.equal(r.status, 1, r.said);
  assert.match(r.said, /owned by S-1-5-80-/);
});

test('closing a folder refuses one that holds a link, before changing it or what the link names', { skip, timeout: 60_000 }, () => {
  const folder = join(tmp, 'linked'), target = join(tmp, 'link-target');
  mkdirSync(folder); mkdirSync(target);
  openToEveryUser(target);
  symlinkSync(target, join(folder, 'link'), 'junction');
  const before = [sddl(folder), sddl(target)];
  assert.throws(() => lockDown(folder), /is a link/);
  assert.throws(() => lockDown(join(folder, 'link')), /is a link/);
  assert.deepEqual([sddl(folder), sddl(target)], before);
});

test('a stopped cluster is not started from a folder the check refuses', { skip, timeout: 300_000 }, async () => {
  const { dir } = checkout('linked-cluster');
  const port = await freePort();
  oldCluster(dir, port, false);
  const target = join(tmp, 'planted');
  mkdirSync(target);
  symlinkSync(target, join(dir, 'planted'), 'junction');
  const r = tryEnsure(dir, port, false);
  assert.equal(r.status, 1, r.said);
  assert.match(r.said, /is a link/);
  assert.notEqual(spawnSync(join(BIN, 'pg_ctl.exe'), ['-D', dir, 'status'], { stdio: 'ignore' }).status, 0, 'it was started');
});
