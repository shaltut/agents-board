// #5266: a real running relay and an isolated source copy. No live checkout, Pi, herdr or production board is used.
import { freshDb, TEST_URL } from './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { bridgeFiles, seatKey, seatLockHolder } from '../cli/bridge.ts';
import { relayLoads } from '../cli/relay-reload.ts';
import { cooperativeRestart, declineRestart, restartRequested } from '../cli/relay-restart.ts';
import fs from 'node:fs';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean | Promise<boolean>, ms = 20_000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (await check()) return true;
  return false;
}

test('#5266: broken candidate keeps the old relay delivering, tells the board once, and a corrected candidate restarts', { timeout: 90_000 }, async () => {
  const sql = await freshDb();
  // Inside the test checkout so imports find its installed dependencies without copying any credentials or env file.
  const dir = mkdtempSync(join(process.cwd(), '.relay-preflight-'));
  for (const folder of ['cli', 'server', 'db', 'kit']) cpSync(resolve(folder), join(dir, folder), { recursive: true });
  cpSync(resolve('package.json'), join(dir, 'package.json'));
  const entry = join(dir, 'cli', 'relay.ts'), original = readFileSync(entry, 'utf8');
  const pane = `preflight-${process.pid}`, key = seatKey('testbox', pane);
  const lock = join(tmpdir(), `cb-relay-${key}.pid`), logFile = join(tmpdir(), `cb-relay-${key}.log`);
  const mode = join(dir, 'mode'), callsFile = join(dir, 'calls'), relaunched = join(dir, 'relaunch');
  writeFileSync(mode, 'ok');
  const log = () => existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
  const calls = () => existsSync(callsFile) ? readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  const faults = () => sql`select summary from cb.events where kind = 'message' and data->>'to' = 'Lead@testbox' order by id`;
  // the fault log's own line (CB_FAULTS_HOME below): one per rejected candidate, as the board is told once
  const faultLines = () => { const d = join(dir, 'faults'); return existsSync(d) ? readdirSync(d).flatMap((n) => readFileSync(join(d, n), 'utf8').split(/\r?\n/)).filter((l) => l.includes('RELAY_CODE_REJECTED')) : []; };
  let child: ReturnType<typeof spawn> | undefined;
  try {
    await sql`select cb.ensure_project('demo')`;
    await sql`select cb.iam('testbox', ${`lead-${process.pid}`}, 'Lead@testbox', 'demo', 'lead')`;
    await sql`select cb.iam('testbox', ${pane}, 'W1@testbox', 'demo', 'builder', null, null, null, 'pi')`;
    const childEnv = { ...process.env, CB_DATABASE_URL: TEST_URL, CB_BOARD_URL: '', CB_MACHINE: 'testbox', HERDR_PANE_ID: pane,
      CB_AGENT: 'pi', CB_ACTOR: '', CLAUDE_CODE_MESSAGING_SOCKET: '', CLAUDE_CODE_MESSAGING_TOKEN: '',
      CB_RELAY_SETTLE_MS: '0', CB_FAULTS_HOME: join(dir, 'faults'), CB_TEST_PI_MODE: mode, CB_TEST_PI_CALLS: callsFile,
      CB_TEST_RELAY_SOURCE: entry, CB_TEST_RELAY_RELAUNCH: relaunched,
      NODE_OPTIONS: `--import ${pathToFileURL(resolve('test/fixtures/pi-preflight.mjs')).href}` };
    child = spawn(process.execPath, [entry, '--child', '--agent', 'pi'], { cwd: dir, stdio: 'ignore', windowsHide: true, env: childEnv });
    assert.ok(await until(() => seatLockHolder(lock) === child!.pid && existsSync(bridgeFiles(key).info)), log());
    // A unique undeclared name keeps the incident reproducible after PR 338 declares checkPushing.
    const broken = original.replace(/^    do \{/m, '    do { missingRelayLocal5266 = false;');
    assert.ok(broken !== original, 'an undeclared assignment was injected into the real check loop');
    writeFileSync(entry, broken);
    // review (R4): a restart request inside the 3 s settling window of that edit must not launch the unchecked file either
    writeFileSync(join(tmpdir(), `cb-relay-${key}.restart`), JSON.stringify({ pid: child.pid, at: Date.now() }));
    assert.ok(await until(async () => {
      assert.equal(child!.exitCode, null, `the old relay must survive a rejected candidate: ${log()}`);
      return (await faults()).length === 1;
    }), log());
    assert.match((await faults())[0].summary, /relay.*(?:code|reload).*(?:reject|fail)|(?:code|reload).*(?:reject|fail).*relay/i);
    await sql`select cb.tell('W1@testbox', 'Synthetic survivor message after broken reload?', 'Lead@testbox')`;
    assert.ok(await until(() => calls().some((args) => String(args[3]).includes('Synthetic survivor message'))), log());
    // a restart request against code that failed its check is declined (the request is taken back, so cb relay --restart does
    // not force the unchecked file in after its grace) and the old relay stays
    // (R4 round 2: the command that asked hears it was declined, by its exit code 6, and starts nothing)
    const asked = spawnSync(process.execPath, [entry, '--restart', '--pane', pane, '--agent', 'pi'], { cwd: dir, encoding: 'utf8', timeout: 30_000,
      env: childEnv });
    assert.equal(asked.status, 6, `the restart is refused as declined: ${asked.status} ${asked.stderr} ${log()}`);
    assert.match(log(), /restart request declined/);
    assert.equal(restartRequested(join(tmpdir(), `cb-relay-${key}.restart`), child.pid!), false, 'no request is pending (the decline is kept for other waiters)');
    await wait(5000); // repeated watchdog ticks must not tell the board again for this candidate
    assert.equal((await faults()).length, 1);
    assert.equal(child.exitCode, null);
    assert.equal(faultLines().length, 1, 'one fault line for the rejected candidate');
    assert.equal(existsSync(relaunched), false, 'the rejected candidate never replaces the running relay');
    assert.match(log(), /(?:preflight|code|reload).*(?:reject|fail|not restarting)/i);
    // The candidate sees only the smoke child's synthetic board. Require a bounded heap there; the running
    // relay itself keeps its normal runtime settings. A successful correction must still pass this check.
    writeFileSync(entry, original + `\nif (globalThis.__cbRelayLoad && (await import('node:v8')).getHeapStatistics().heap_size_limit > 200 * 1024 * 1024) throw new Error('unbounded smoke-check heap');\n`);
    assert.ok(await until(() => existsSync(relaunched)), log());
    assert.ok(await until(() => child!.exitCode !== null), 'the valid change still hands over');
    assert.equal((await faults()).length, 1);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill(); await new Promise((done) => child!.once('exit', done));
    }
    await sql.end();
    for (const ext of ['pid', 'log', 'held', 'receipt', 'refused', 'restart']) rmSync(join(tmpdir(), `cb-relay-${key}.${ext}`), { force: true });
    rmSync(bridgeFiles(key).info, { force: true });
    assert.ok(resolve(dir).startsWith(resolve(process.cwd()) + '\\') || resolve(dir).startsWith(resolve(process.cwd()) + '/'));
    rmSync(dir, { recursive: true, force: true });
  }
});

// R4 round 2: following a moved pane also hands the seat to the file on disk. With rejected code there the relay does not
// follow (it keeps the seat and serves by name); once the code is corrected and passes, it follows as before
test('#5266: a pane move while changed code is rejected is not followed into that code; after the fix it is', { timeout: 120_000 }, async () => {
  const sql = await freshDb();
  const dir = mkdtempSync(join(process.cwd(), '.relay-preflight-'));
  for (const folder of ['cli', 'server', 'db', 'kit']) cpSync(resolve(folder), join(dir, folder), { recursive: true });
  cpSync(resolve('package.json'), join(dir, 'package.json'));
  const entry = join(dir, 'cli', 'relay.ts'), original = readFileSync(entry, 'utf8');
  const from = `pfm-a-${process.pid}`, to = `pfm-b-${process.pid}`;
  const keyOf = (p: string) => seatKey('testbox', p);
  const lockOf = (p: string) => join(tmpdir(), `cb-relay-${keyOf(p)}.pid`), logFile = join(tmpdir(), `cb-relay-${keyOf(from)}.log`);
  const paneFile = join(dir, 'pane'), calls = join(dir, 'calls');
  writeFileSync(paneFile, from);
  const log = () => existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
  const rowAt = async (p: string) => (await sql`select actor from cb.sessions where machine = 'testbox' and pane = ${p}`)[0]?.actor;
  let child: ReturnType<typeof spawn> | undefined;
  try {
    await sql`select cb.ensure_project('demo')`;
    await sql`select cb.iam('testbox', ${from}, 'W9@testbox', 'demo', 'builder', null, null, null, 'pi')`;
    child = spawn(process.execPath, [entry, '--child', '--pane', from, '--agent', 'pi'], { cwd: dir, stdio: 'ignore', windowsHide: true,
      env: { ...process.env, CB_DATABASE_URL: TEST_URL, CB_BOARD_URL: '', CB_MACHINE: 'testbox', CB_AGENT: 'pi', CB_ACTOR: '',
        CLAUDE_CODE_MESSAGING_SOCKET: '', CLAUDE_CODE_MESSAGING_TOKEN: '', CB_FAULTS_HOME: join(dir, 'faults'),
        CB_RELAY_START_GRACE_MS: '4000', CB_RELAY_SETTLE_MS: '0', CB_TEST_PANE_FILE: paneFile, CB_TEST_CALLS: calls,
        CB_TEST_FORMER_FILE: join(dir, 'former'), CB_TEST_RESTARTED_FILE: join(dir, 'restarted'),
        NODE_OPTIONS: `--import ${pathToFileURL(resolve('test/fixtures/move-herdr.mjs')).href}` } });
    assert.ok(await until(() => existsSync(bridgeFiles(keyOf(from)).info)), log());
    assert.ok(await until(() => /herdr agent in this pane/.test(log()) || seatLockHolder(lockOf(from)) === child!.pid), log());
    writeFileSync(entry, original.replace(/^    do \{/m, '    do { missingRelayLocal5266 = false;'));
    assert.ok(await until(() => /load check failed/.test(log()), 30_000), `the changed code is rejected first: ${log()}`);
    writeFileSync(paneFile, to); writeFileSync(join(dir, 'former'), from); // herdr pane move
    await wait(15_000); // past the relay's 10 s follow interval
    assert.equal(child.exitCode, null, `the relay stays rather than hand over to rejected code: ${log()}`);
    assert.equal(await rowAt(from), 'W9@testbox', 'the row stays where this relay serves it');
    assert.match(log(), /not following/);
    writeFileSync(entry, original); // the fix: a new version, checked, and then the move is followed
    assert.ok(await until(async () => await rowAt(to) === 'W9@testbox', 60_000), `followed after the fix: ${log()}`);
    assert.ok(await until(() => seatLockHolder(lockOf(to)) > 0, 30_000), 'a relay holds the new pane');
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) { child.kill(); await new Promise((done) => child!.once('exit', done)); }
    const moved = seatLockHolder(lockOf(to)); if (moved) try { process.kill(moved); } catch {}
    await wait(500);
    await sql.end();
    for (const p of [from, to]) {
      for (const ext of ['pid', 'log', 'held', 'receipt', 'refused', 'restart', 'where']) rmSync(join(tmpdir(), `cb-relay-${keyOf(p)}.${ext}`), { force: true });
      rmSync(bridgeFiles(keyOf(p)).info, { force: true });
    }
    assert.ok(resolve(dir).startsWith(resolve(process.cwd()) + '\\') || resolve(dir).startsWith(resolve(process.cwd()) + '/'));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#5266: a load check that ignores graceful termination is forcibly rejected at its deadline', async (t) => {
  // Windows terminates on SIGTERM too; pin the stronger cross-platform contract without launching or killing a PID.
  t.mock.method(cp, 'execFile', (_file, _args, options, done) => {
    queueMicrotask(() => {
      if (options.killSignal === 'SIGKILL') done(Object.assign(new Error('synthetic deadline'), { killed: true }), '', '');
    });
    return {};
  });
  syncBuiltinESMExports();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      relayLoads('synthetic-candidate.ts'),
      new Promise<string>((r) => { timer = setTimeout(r, 100, 'still waiting for graceful termination'); }),
    ]);
    assert.equal(result, false, 'a non-answering candidate is rejected without waiting for its signal handler');
  } finally {
    clearTimeout(timer);
    t.mock.restoreAll(); syncBuiltinESMExports();
  }
});

// R3 on 36eaa39c: the requester read the request twice a poll; a decline landing between the reads looked like an acknowledgement
test('#5266: a restart declined between two looks at the request is reported as declined, not as done', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-decline-'));
  const lock = join(dir, 'lock'), file = join(dir, 'restart');
  writeFileSync(lock, String(process.pid)); // the running relay: alive and fresh, so the requester waits on its answer
  const real = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, 'readFileSync', (f: any, ...rest: any[]) => {
    if (String(f) !== file) return (real as any)(f, ...rest);
    reads++; // the first look sees the request pending; the relay declines it before the next
    return JSON.stringify({ pid: process.pid, at: Date.now(), ...(reads > 1 ? { declined: true } : {}) });
  });
  syncBuiltinESMExports();
  let launched = false;
  try {
    const done = await cooperativeRestart({ lock, file, pid: process.pid, relaunch: () => { launched = true; }, log: () => {} });
    assert.equal(done, 'declined');
    assert.equal(launched, false);
  } finally {
    t.mock.restoreAll(); syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

// R3 on f9a1ce3c: two restart commands waiting on the same relay both hear its decline (the first to see it must not take it away)
test('#5266: two restart commands waiting on one relay both receive its decline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-decline-'));
  try {
    const lock = join(dir, 'lock'), file = join(dir, 'restart');
    writeFileSync(lock, String(process.pid));
    const ask = () => cooperativeRestart({ lock, file, pid: process.pid, relaunch: () => { throw new Error('must not launch'); }, log: () => {} });
    const both = Promise.all([ask(), ask()]);
    await new Promise((r) => setTimeout(r, 300));
    declineRestart(file, process.pid);
    assert.deepEqual(await both, ['declined', 'declined']);
    assert.equal(restartRequested(file, process.pid), false, 'a kept decline is no pending request');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#5266: a decline is published whole (written aside, then renamed), so no reader sees a half-written request', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-decline-'));
  try {
    const file = join(dir, 'restart');
    writeFileSync(file, JSON.stringify({ pid: 4242, at: Date.now() }));
    const renamed: string[] = [];
    const real = fs.renameSync;
    fs.renameSync = ((a: any, b: any) => { renamed.push(String(b)); return real(a, b); }) as any;
    syncBuiltinESMExports();
    try { declineRestart(file, 4242); } finally { fs.renameSync = real; syncBuiltinESMExports(); }
    assert.deepEqual(renamed, [file]);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).declined, true);
    assert.deepEqual(readdirSync(dir), ['restart'], 'no temporary file left');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
