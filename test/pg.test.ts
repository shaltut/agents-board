import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import postgres from 'postgres';
import { databaseLost, ensurePg, ensureTestPg, spawnWithin, stopTestPg, testPgPort, testPortStart } from '../db/pg.ts';
import { localAuth } from '../db/pg-auth.ts';

// where "which folder serves this port" is kept (the dev-cluster cases below): never the real one in the user's profile
process.env.CB_PG_REGISTRY = mkdtempSync(join(tmpdir(), 'cb-pg-registry-'));

// #4922: a test cluster that crashes and recovers mid-run fails dozens of unrelated tests ("the database system is in
// recovery mode"). The log lines below have the shape of real ones, with made-up times and process numbers.
const at = (s: string, pid: number, rest: string) => `2026-01-01 10:00:${s} UTC [${pid}] ${rest}`;
const KILLED = [
  at('01.000', 900, 'ERROR:  task #77 not found'),
  at('02.000', 100, 'LOG:  WAL writer process (PID 555) exited with exit code 1'),
  at('02.001', 100, 'LOG:  terminating any other active server processes'),
  at('02.002', 100, 'LOG:  all server processes terminated; reinitializing'),
];

test('databaseLost names the process that went, and says when it logged no error of its own', () => {
  const [line, ...more] = databaseLost(KILLED.join('\r\n'));
  assert.equal(more.length, 0);
  assert.match(line!, /^database lost: the test Postgres crashed and restarted during this run/);
  assert.match(line!, /10:00:02\.000 UTC \[100\] LOG: {2}WAL writer process \(PID 555\) exited with exit code 1/);
  assert.match(line!, /it logged no error of its own/);
});

test('databaseLost gives the failed process\'s own last error, past the DETAIL line', () => {
  const [line] = databaseLost([
    at('03.000', 556, 'PANIC:  could not write to file "pg_wal/x": No space left on device'),
    at('03.001', 100, 'LOG:  server process (PID 556) was terminated by exception 0xC0000409'),
    at('03.001', 100, 'DETAIL:  Failed process was running: select 1'),
    at('03.002', 100, 'LOG:  terminating any other active server processes'),
  ].join('\n'));
  assert.match(line!, /server process \(PID 556\) was terminated by exception 0xC0000409/);
  assert.match(line!, /No space left on device/);
  assert.doesNotMatch(line!, /Failed process was running|no error of its own/);
});

test('databaseLost is silent for a normal stop, an ordinary error and an empty log', () => {
  assert.deepEqual(databaseLost([
    at('04.000', 100, 'LOG:  received fast shutdown request'),
    at('04.001', 100, 'LOG:  background worker "logical replication launcher" (PID 557) exited with exit code 1'),
    at('04.002', 900, 'ERROR:  terminating connection due to administrator command'),
    // a statement a test sent that quotes the words is not the server's own line
    at('04.003', 901, 'STATEMENT:  select \'terminating any other active server processes\''),
  ].join('\n')), []);
  assert.deepEqual(databaseLost(''), []);
});

test('databaseLost keeps the first three crashes', () => {
  assert.equal(databaseLost([...KILLED, ...KILLED, ...KILLED, ...KILLED].join('\n')).length, 3);
});

test('stopping a worktree\'s test cluster reports what its log says was lost', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'cb-pg-lost-'));
  try {
    writeFileSync(join(root, '.git'), 'gitdir: elsewhere\n'); // a worktree's .git is a file
    mkdirSync(join(root, '.pgdata'));
    writeFileSync(join(root, '.pgdata', 'server.log'), KILLED.join('\n'));
    const r = stopTestPg(root);
    assert.match(r.message, /^database lost: .*WAL writer process \(PID 555\)/m);
    assert.match(r.message, /no test cluster running/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// the private cluster is Windows-only (initdb.exe, pg_ctl.exe; db/pg.ts): elsewhere Postgres is started by hand (#4401)
test('ensurePg creates the cluster when .pgdata is missing', { timeout: 120_000, skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'cb-pg-')), '.pgdata');
  const pgCtl = join(process.env.CB_PG_BIN ?? 'C:/Program Files/PostgreSQL/16/bin', 'pg_ctl.exe');
  try {
    ensurePg(dir, 5439);
    const url = 'postgres://cb@127.0.0.1:5439/postgres';
    const sql = postgres(url, { ...localAuth(url, join(dir, '..')), onnotice: () => {} });
    const [r] = await sql`select current_user as u`;
    await sql.end();
    assert.equal(r.u, 'cb');
  } finally {
    spawnSync(pgCtl, ['-D', dir, 'stop', '-m', 'immediate', '-w'], { stdio: 'ignore' });
    rmSync(join(dir, '..'), { recursive: true, force: true });
  }
});

// #4401: with no Postgres where CB_PG_BIN says, the error said "undefined" (spawnSync failed to start, so no output)
test('ensurePg says why it could not create the cluster and what to set', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'cb-pg-')), '.pgdata');
  const r = spawnSync(process.execPath, ['-e', `import('./db/pg.ts').then((m) => m.ensurePg(${JSON.stringify(dir)}, 5441)).catch((e) => { console.log(e.message); })`],
    { encoding: 'utf8', env: { ...process.env, CB_PG_BIN: join(dir, '..', 'no-such-bin') } });
  rmSync(join(dir, '..'), { recursive: true, force: true });
  assert.match(r.stdout, /could not create Postgres cluster in .*: .*ENOENT.*CB_PG_BIN/s);
  assert.doesNotMatch(r.stdout, /undefined/);
});

// #4413: every Windows worktree tested on 127.0.0.1:5434, served by whichever worktree's cluster started first; eight
// parallel runs exhausted its 100 connections and failed when it was in crash recovery. A worktree gets its own port.
test('a Windows worktree tests on its own port; the main checkout and other platforms keep 5434', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'cb-pg-'));
  const tree = join(tmp, 'tree'), main = join(tmp, 'main');
  try {
    mkdirSync(tree); writeFileSync(join(tree, '.git'), 'gitdir: elsewhere\n'); // a worktree's .git is a file
    mkdirSync(join(main, '.git'), { recursive: true });
    const port = testPgPort(tree, 'win32');
    assert.notEqual(port, 5434);
    assert.ok(port >= 15435 && port < 16454, `port ${port} in the worktree range`);
    assert.equal(testPgPort(tree, 'win32'), port, 'the same worktree gets the same port');
    assert.equal(testPgPort(main, 'win32', {}), 5434, 'the main checkout');
    assert.equal(testPgPort(tree, 'darwin'), 5434, 'the Mac: Postgres started by hand on 5434');
    assert.equal(testPgPort(tree, 'linux'), 5434);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// #4756: a PC runner slot is a clone (.git is a folder), so it was given the shared 5434: --test started a cluster in the
// slot's .pgdata there, --test --stop (the recipe's finally step) did nothing, and the next job's git clean failed on
// the open server.log. A runner job's checkout is a test checkout like a worktree: own port, and --stop stops it.
test("a PC runner job's checkout, a clone, tests on its own port", () => {
  const tmp = mkdtempSync(join(tmpdir(), 'cb-pg-'));
  const slot = join(tmp, 'slot');
  try {
    mkdirSync(join(slot, '.git'), { recursive: true });
    const port = testPgPort(slot, 'win32', { CB_RUNNER_JOB: '1' });
    assert.ok(port >= 15435 && port < 16454, `port ${port} in the worktree range`);
    assert.equal(testPgPort(slot, 'win32', {}), 5434, 'the same clone outside a job');
    assert.equal(testPgPort(slot, 'linux', { CB_RUNNER_JOB: '1' }), 5434);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// #4953: another parallel worktree's cluster can already hold a temp tree's hashed start port, so retry with a new path
// on EADDRINUSE (or EACCES for a Windows excluded port range) until we bind a free start port of our own.
async function listenOnWorktreeStart(tmp: string, candidate = (i: number) => join(tmp, `tree-${i}`), tries = 20) {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    const tree = candidate(i);
    mkdirSync(tree, { recursive: true });
    writeFileSync(join(tree, '.git'), 'gitdir: elsewhere\n');
    const start = testPortStart(tree);
    try {
      const server = await new Promise<ReturnType<typeof createServer>>((ok, fail) => {
        const s = createServer(() => {});
        s.once('error', fail);
        s.listen(start, '127.0.0.1', () => { s.off('error', fail); ok(s); });
      });
      return { tree, start, server };
    } catch (e: any) {
      if (e?.code !== 'EADDRINUSE' && e?.code !== 'EACCES') throw e;
      last = e;
    }
  }
  throw last;
}

const closeServer = (s?: ReturnType<typeof createServer>) =>
  new Promise<void>((r) => (s ? s.close(() => r()) : r()));

// #4413 review: pg_isready says "no response" for a non-Postgres listener as for an empty port, so a port another
// program held was chosen and the tests reached that program. Any accepted connection means taken.
test('a worktree skips a port another program listens on', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'cb-pg-'));
  let other: ReturnType<typeof createServer> | undefined;
  try {
    const picked = await listenOnWorktreeStart(tmp);
    other = picked.server;
    assert.notEqual(testPgPort(picked.tree, 'win32'), picked.start);
  } finally {
    await closeServer(other);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('listenOnWorktreeStart retries with a new worktree path when the first start port is taken', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'cb-pg-'));
  let blocker: ReturnType<typeof createServer> | undefined;
  let picked: ReturnType<typeof createServer> | undefined;
  try {
    const first = await listenOnWorktreeStart(tmp);
    blocker = first.server;
    const second = await listenOnWorktreeStart(tmp, (i) => (i === 0 ? first.tree : join(tmp, `retry-${i}`)));
    picked = second.server;
    assert.notEqual(second.start, first.start);
    assert.notEqual(testPgPort(second.tree, 'win32'), second.start);
    await assert.rejects(listenOnWorktreeStart(tmp, () => first.tree, 2), { code: 'EADDRINUSE' });
  } finally {
    await closeServer(picked);
    await closeServer(blocker);
    rmSync(tmp, { recursive: true, force: true });
  }
});

// The root cause of #4413: a worktree adopted whichever Postgres answered on its port. Its test cluster must be its own:
// with another cluster on the port, the search skips it, and a start there fails instead of using the other one.
test('a worktree never adopts another Postgres on its port', { timeout: 180_000, skip: process.platform !== 'win32' && 'Windows only' }, () => {
  const tmp = mkdtempSync(join(tmpdir(), 'cb-pg-'));
  const tree = join(tmp, 'tree'), otherDir = join(tmp, 'other', '.pgdata');
  mkdirSync(tree); writeFileSync(join(tree, '.git'), 'gitdir: elsewhere\n');
  const port = testPortStart(tree);
  const pgCtl = join(process.env.CB_PG_BIN ?? 'C:/Program Files/PostgreSQL/16/bin', 'pg_ctl.exe');
  try {
    ensurePg(otherDir, port, false); // another worktree's cluster, on this worktree's first port
    assert.notEqual(testPgPort(tree, 'win32'), port, 'the port search skips it');
    assert.throws(() => ensureTestPg(`postgres://cb@127.0.0.1:${port}/claude_board_test`, tree), /could not start Postgres/);
  } finally {
    spawnSync(pgCtl, ['-D', join(tree, '.pgdata'), 'stop', '-m', 'immediate', '-w'], { stdio: 'ignore' });
    spawnSync(pgCtl, ['-D', otherDir, 'stop', '-m', 'immediate', '-w'], { stdio: 'ignore' });
    rmSync(tmp, { recursive: true, force: true });
  }
});

// #4413 review: --stop without --test ran the full dev setup (schema and PATH) against CB_DATABASE_URL's board.
test('setup --stop without --test refuses and touches no database', () => {
  const r = spawnSync(process.execPath, ['db/setup.ts', '--stop'],
    { encoding: 'utf8', env: { ...process.env, CB_DATABASE_URL: 'postgres://cb@127.0.0.1:1/claude_board_test_stop' } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--stop only stops a worktree's test cluster: run node db\/setup\.ts --test --stop/);
  assert.doesNotMatch(r.stderr, /ECONNREFUSED/, 'it never tried to connect');
});

// #4482 hardening: every child the test cluster's start waits on (initdb, pg_ctl, the port probe) has a deadline, and a
// timed-out child throws in words: it never returns a null status that a caller's `.status === 0` would read as "not
// running" (and start a second cluster).
test('spawnWithin: a child that never exits fails fast in words; one that exits in time passes through', () => {
  const t0 = Date.now();
  assert.throws(() => spawnWithin(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }, 500, 'the fake pg_ctl start'),
    /^Error: the fake pg_ctl start did not finish within 0\.5 s$/);
  assert.ok(Date.now() - t0 < 15_000, `took ${Date.now() - t0} ms`);
  const ok = spawnWithin(process.execPath, ['-e', 'console.log(7); process.exit(3)'], { encoding: 'utf8' }, 30_000, 'x');
  assert.deepEqual([ok.status, String(ok.stdout).trim()], [3, '7']);
});

// #4482 root cause: the postmaster holds every inheritable handle in the chain that starts it. Run from an agent's Git
// Bash with output piped (node --test ... | tail), that included the pipe the shell reads: the run that started a
// worktree's cluster never returned, its tests long done, until the cluster stopped; a rerun (cluster up) passed. Here a
// stray inheritable pipe (cmd.exe's fd 3) sits above the start: it must close when the start ends, the cluster still up.
// #4491: the 5434 dev cluster's start (adopt) too, on a scratch folder and a free port: never the PC's own 5434.
for (const adopt of [false, true]) test(`${adopt ? 'the dev cluster' : 'a worktree cluster'} holds no handle of the run that started it`, { timeout: 240_000, skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'cb-pg-'));
  const tree = join(tmp, 'tree'), dir = join(tree, '.pgdata').replace(/\\/g, '/');
  mkdirSync(tree); writeFileSync(join(tree, '.git'), 'gitdir: elsewhere\n');
  const port = testPgPort(tree, 'win32');
  const pgCtl = join(process.env.CB_PG_BIN ?? 'C:/Program Files/PostgreSQL/16/bin', 'pg_ctl.exe');
  const js = `import('${new URL('../db/pg.ts', import.meta.url).href}').then((m) => { m.ensurePg('${dir}', ${port}, ${adopt}); console.log('started'); })`;
  try {
    const c = spawn('cmd.exe', ['/d', '/s', '/c', `node -e "${js}"`], { stdio: ['ignore', 'pipe', 'pipe', 'pipe'], windowsVerbatimArguments: true });
    let out = '';
    c.stdout!.on('data', (d) => { out += d; }); c.stderr!.on('data', (d) => { out += d; }); c.stdio[3]!.on('data', () => {});
    const closed = new Promise<boolean>((r) => c.stdio[3]!.on('close', () => r(true)));
    await new Promise((r) => c.on('exit', r));
    assert.match(out, /started/);
    assert.equal(await Promise.race([closed, new Promise<boolean>((r) => setTimeout(() => r(false), 10_000))]), true,
      'the postmaster still holds a pipe of the run that started it');
    assert.equal(spawnSync(pgCtl, ['-D', dir, 'status'], { stdio: 'ignore' }).status, 0, 'the cluster is still up');
    if (adopt) { // a dev cluster already up is adopted as it is, never restarted
      const pid = () => readFileSync(join(dir, 'postmaster.pid'), 'utf8').split(/\r?\n/)[0];
      const before = pid();
      ensurePg(dir, port, true);
      assert.equal(pid(), before);
    }
  } finally {
    spawnSync(pgCtl, ['-D', dir, 'stop', '-m', 'immediate', '-w'], { stdio: 'ignore' });
    rmSync(tmp, { recursive: true, force: true });
  }
});

// #4491 M2: a PowerShell that cannot run read as "could not start Postgres ...; see server.log", a log with nothing in
// it about that. PowerShell is called by its full System32 path; here SystemRoot names a folder with none.
test('a start with no PowerShell to run says so, with the reason', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  const tmp = mkdtempSync(join(tmpdir(), 'cb-pg-'));
  const dir = join(tmp, '.pgdata').replace(/\\/g, '/'), noWindows = join(tmp, 'no-windows').replace(/\\/g, '/');
  mkdirSync(dir); writeFileSync(join(dir, 'PG_VERSION'), '16\n'); // looks made: no initdb, pg_ctl status says not running
  try {
    // set inside the child: Node itself cannot start without the real SystemRoot
    const js = `process.env.SystemRoot = '${noWindows}'; import('./db/pg.ts').then((m) => m.ensurePg('${dir}', ${testPortStart(tmp)}, false)).catch((e) => console.log(e.message))`;
    const r = spawnSync(process.execPath, ['-e', js], { encoding: 'utf8', timeout: 60_000 });
    assert.match(r.stdout, /could not (?:start Postgres in|check the owner of) .*: .*no-windows.*powershell\.exe did not run \(.*ENOENT/s, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout, /see .*server\.log|undefined/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

