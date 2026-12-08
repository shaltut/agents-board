// #5190(e): each child is a test-owned process; herdr delivery/liveness and detached relaunches are intercepted.
import { freshDb, TEST_URL } from './helpers.ts';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bridgeFiles, seatKey, seatLockHolder } from '../cli/bridge.ts';
import { apiBoardFor } from './api-board.ts';

let worker: Awaited<ReturnType<typeof apiBoardFor>> | undefined;
after(async () => { await worker?.close(); });

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean | Promise<boolean>, ms = 15_000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (await check()) return true;
  return false;
}

test('#5190 review: a signalled former holder leaves the next holder copies untouched', { timeout: 45_000 }, async () => {
  const sql = await freshDb();
  const dir = mkdtempSync(join(tmpdir(), 'cb-relay-taken-'));
  const pane = `pi-taken-${process.pid}`, key = seatKey('testbox', pane);
  const base = join(tmpdir(), `cb-relay-${key}`), action = join(dir, 'action');
  const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  let relay: ReturnType<typeof spawn> | undefined;
  try {
    await sql`select cb.ensure_project('demo')`;
    await sql`select cb.iam('testbox', ${pane}, 'W1@testbox', 'demo', 'reviewer', null, null, null, 'pi')`;
    relay = spawn(process.execPath, ['cli/relay.ts', '--child', '--agent', 'pi'], { stdio: 'ignore', env: {
      ...process.env, CB_DATABASE_URL: TEST_URL, CB_BOARD_URL: '', CB_MACHINE: 'testbox', HERDR_PANE_ID: pane,
      CB_AGENT: 'pi', CB_ACTOR: '', CLAUDE_CODE_MESSAGING_SOCKET: '', CLAUDE_CODE_MESSAGING_TOKEN: '',
      CB_TEST_STOP_ACTION: action, CB_TEST_TAKEOVER_LOCK: `${base}.pid`, CB_TEST_TAKEOVER_HELD: `${base}.held`,
      CB_TEST_PI_MODE: join(dir, 'mode'), CB_TEST_PI_CALLS: join(dir, 'calls'),
      CB_TEST_RELAY_RELAUNCH: join(dir, 'relaunch'), CB_FAULTS_HOME: join(dir, 'faults'),
      NODE_OPTIONS: `--import ${pathToFileURL(resolve('test/fixtures/pi-shutdown.mjs')).href}`,
    } });
    assert.ok(await until(() => seatLockHolder(`${base}.pid`) === relay!.pid && existsSync(bridgeFiles(key).info)));
    // The fixture changes ownership and delivers the signal in one turn, before the old watchdog can notice.
    writeFileSync(action, `takeover ${holder.pid}`);
    assert.ok(await until(() => relay!.exitCode !== null || relay!.signalCode !== null));
    assert.equal(readFileSync(`${base}.held`, 'utf8'), 'synthetic next holder notices\n');
    assert.equal(seatLockHolder(`${base}.pid`), holder.pid);
    assert.equal(existsSync(join(dir, 'relaunch')), false);
  } finally {
    for (const child of [relay, holder]) if (child && child.exitCode === null && child.signalCode === null) {
      child.kill(); await new Promise((ok) => child.once('exit', ok));
    }
    await sql.end();
    for (const ext of ['pid', 'log', 'held', 'refused', 'receipt', 'restart']) rmSync(`${base}.${ext}`, { force: true });
    rmSync(bridgeFiles(key).info, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const how of ['SIGTERM', 'SIGINT', 'crash', 'restart', 'gone']) test(`#5190(e): ${how} during a Pi wait finishes its marks before replacement`, { timeout: 60_000 }, async () => {
  const sql = await freshDb();
  const dir = mkdtempSync(join(tmpdir(), 'cb-relay-stop-'));
  const pane = `pi-stop-${how}-${process.pid}`, key = seatKey('testbox', pane);
  const lock = join(tmpdir(), `cb-relay-${key}.pid`), logFile = join(tmpdir(), `cb-relay-${key}.log`);
  const callsFile = join(dir, 'calls'), mode = join(dir, 'mode'), action = join(dir, 'action'), gone = join(dir, 'gone');
  const env = { ...process.env, CB_DATABASE_URL: TEST_URL, CB_BOARD_URL: '', CB_MACHINE: 'testbox', HERDR_PANE_ID: pane,
    CB_AGENT: 'pi', CB_ACTOR: '', CLAUDE_CODE_MESSAGING_SOCKET: '', CLAUDE_CODE_MESSAGING_TOKEN: '', CB_RELAY_SETTLE_MS: '0',
    CB_FAULTS_HOME: join(dir, 'faults'), CB_TEST_PI_MODE: mode, CB_TEST_PI_CALLS: callsFile,
    CB_TEST_STOP_ACTION: action, CB_TEST_PI_GONE: gone, CB_TEST_RELAY_RELAUNCH: join(dir, 'relaunch'),
    CB_TEST_WATCH_TICK: join(dir, 'tick'),
    NODE_OPTIONS: `--import ${pathToFileURL(resolve('test/fixtures/pi-shutdown.mjs')).href}` };
  const children: ReturnType<typeof spawn>[] = [];
  let report: ReturnType<Awaited<ReturnType<typeof apiBoardFor>>['holdReply']> | undefined;
  const start = (args: string[], delay: string) => {
    const p = spawn(process.execPath, ['cli/relay.ts', ...args, '--agent', 'pi'], { env: { ...env, CB_TEST_PI_DELAY_MS: delay }, stdio: 'ignore' });
    children.push(p); return p;
  };
  const calls = () => existsSync(callsFile) ? readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean).map((x) => JSON.parse(x)) : [];
  const log = () => existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
  const ready = (pid: number) => seatLockHolder(lock) === pid && existsSync(bridgeFiles(key).info)
    && JSON.parse(readFileSync(bridgeFiles(key).info, 'utf8')).pid === pid;
  try {
    if (how === 'crash') {
      worker ??= await apiBoardFor();
      const [{ key: token }] = await sql`select cb.key_issue('testbox', 'machine') as key`;
      Object.assign(env, worker.env(token, dir, 'machine'));
      report = worker.holdReply('relay_exit');
    }
    await sql`select cb.ensure_project('demo')`;
    await sql`select cb.iam('testbox', ${pane}, 'W1@testbox', 'demo', 'reviewer', null, null, null, 'pi')`;
    writeFileSync(mode, 'ok');
    const first = start(['--child'], '6000');
    assert.ok(await until(() => ready(first.pid!)), log());
    if (how === 'gone') assert.ok(await until(() => existsSync(join(dir, 'tick'))), 'watchdog saw the agent alive before it disappears');
    const [{ id }] = await sql`select cb.tell('W1@testbox', 'Synthetic shutdown line: can you act?', 'W2@testbox') as id`;
    assert.ok(await until(() => calls().length === 1), log());
    let launcher: ReturnType<typeof spawn> | undefined;
    if (how === 'restart') launcher = start(['--restart'], '0');
    else if (how === 'gone') writeFileSync(gone, 'gone');
    else writeFileSync(action, how); // delivered Node signal event: hard Windows termination is documented separately
    if (report) {
      assert.ok(await until(report.waiting, 25_000), 'crash report waits after marks and seat release');
      const owner = existsSync(bridgeFiles(key).info) ? JSON.parse(readFileSync(bridgeFiles(key).info, 'utf8')).pid : 0;
      assert.notEqual(owner, first.pid, 'crash closes its bridge before releasing the seat, even while its report waits');
      report.release();
    }
    assert.ok(await until(() => first.exitCode !== null || first.signalCode !== null, 25_000), log());
    if (launcher) assert.ok(await until(() => launcher!.exitCode !== null), 'restart launcher completed');
    const [{ seen }] = await sql`select broadcast_seen as seen from cb.sessions where pane = ${pane}`;
    rmSync(gone, { force: true });
    const second = start(['--child'], '0');
    assert.ok(await until(() => ready(second.pid!)), log());
    assert.ok(await until(async () => (await sql`select broadcast_seen from cb.sessions where pane = ${pane}`)[0].broadcast_seen >= id), log());
    await wait(500);
    assert.equal(calls().length, 1, 'replacement never pastes the submitted line again');
    assert.ok(seen >= id, 'marks committed before the old relay exited');
    await sql`select cb.tell('W1@testbox', 'Synthetic later shutdown line?', 'W2@testbox')`;
    assert.ok(await until(() => calls().length === 2), log());
    assert.doesNotMatch(calls()[1][3], /Synthetic shutdown line/);
    assert.doesNotMatch(log(), /Synthetic shutdown line|can you act|synthetic fixture crash text|synthetic private frame/);
  } finally {
    report?.release();
    for (const p of children) if (p.exitCode === null && p.signalCode === null) { p.kill(); await new Promise((r) => p.once('exit', r)); }
    await sql.end();
    for (const ext of ['pid', 'log', 'held', 'refused', 'receipt', 'restart']) rmSync(join(tmpdir(), `cb-relay-${key}.${ext}`), { force: true });
    rmSync(bridgeFiles(key).info, { force: true }); rmSync(dir, { recursive: true, force: true });
  }
});

test('#5190(e): an unresponsive fresh lock holder still has a bounded PID fallback', { timeout: 15_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-relay-fallback-'));
  const pane = `pi-fallback-${process.pid}`, key = seatKey('testbox', pane), lock = join(tmpdir(), `cb-relay-${key}.pid`);
  const fake = spawn(process.execPath, ['-e', "const fs=require('node:fs'); const f=process.argv[1]; fs.writeFileSync(f,String(process.pid)); setInterval(()=>{const now=new Date(); fs.utimesSync(f,now,now)},100);", lock], { stdio: 'ignore' });
  let launcher: ReturnType<typeof spawn> | undefined;
  try {
    assert.ok(await until(() => seatLockHolder(lock) === fake.pid));
    launcher = spawn(process.execPath, ['cli/relay.ts', '--restart', '--agent', 'pi'], { stdio: 'ignore', env: {
      ...process.env, CB_MACHINE: 'testbox', HERDR_PANE_ID: pane, CB_AGENT: 'pi', CB_TEST_RESTART_SHORT: '1',
      CB_TEST_RELAY_RELAUNCH: join(dir, 'relaunch'), NODE_OPTIONS: `--import ${pathToFileURL(resolve('test/fixtures/pi-shutdown.mjs')).href}` } });
    assert.ok(await until(() => existsSync(join(dir, 'relaunch')) && launcher!.exitCode !== null, 5000), 'bounded fallback requests replacement and exits');
    assert.equal(launcher.exitCode, 0);
    assert.ok(await until(() => fake.exitCode !== null || fake.signalCode !== null), 'only test-owned fresh holder killed');
    // #5857: the replacement was only recorded: no real relay (one through startDetached included) took the seat
    await new Promise((r) => setTimeout(r, 2000));
    assert.equal(seatLockHolder(lock), 0, 'no real relay started');
  } finally {
    // #5869: a lock holder that is neither the fake nor nobody is a real relay a missed interception started: stop it too
    const holder = seatLockHolder(lock);
    if (holder && holder !== fake.pid) try { process.kill(holder); } catch {}
    for (const p of [launcher, fake]) if (p && p.exitCode === null && p.signalCode === null) { p.kill(); await new Promise((r) => p.once('exit', r)); }
    for (const ext of ['pid', 'restart']) rmSync(join(tmpdir(), `cb-relay-${key}.${ext}`), { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});
