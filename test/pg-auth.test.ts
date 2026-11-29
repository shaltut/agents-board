// #4946: the private test clusters took any local connection with no password, as superuser (so any Windows user on the
// PC could sign in and run programs as the server's user). Every cluster here is a scratch one on a free port.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { createServer, type AddressInfo } from 'node:net';
import postgres from 'postgres';
import { ensurePg } from '../db/pg.ts';
import { clusterPassword, localAuth } from '../db/pg-auth.ts';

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

/** ensurePg in a child, so what it prints can be read */
function ensureInChild(dir: string, port: number, adopt: boolean) {
  const js = `import(${JSON.stringify(new URL('../db/pg.ts', import.meta.url).href)}).then((m) => m.ensurePg(${JSON.stringify(dir)}, ${port}, ${adopt}))`;
  const r = spawnSync(process.execPath, ['-e', js], { encoding: 'utf8', timeout: 240_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return r.stdout + r.stderr;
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

  // another checkout adopting it changes nothing of a folder that is not its own, and says what to do
  const warned = ensureInChild(other.dir, port, true);
  assert.match(warned, /takes sign-ins without a password/);
  assert.match(warned.replace(/\\/g, '/'), /dev\/\.pgdata/);
  assert.equal(psql(port, 'select 1').status, 0, 'left as it was');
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
