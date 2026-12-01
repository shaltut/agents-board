// #5190(c): the lead requires a bounded signal exit even if neither a receipt nor post-paste marks can be written.
// The board and relay are real test processes; the fixture intercepts every herdr call and detached relaunch.
import { freshDb, TEST_URL } from './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bridgeFiles, seatKey, seatLockHolder } from '../cli/bridge.ts';
import { readFaults } from '../kit/fault-line.mjs';

const wait = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
async function until(check: () => boolean, ms = 15_000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (check()) return true;
  return false;
}

for (const secondSignal of [false, true]) test(secondSignal
  ? '#5310: a second stop signal exits immediately, faults once, and releases the lock'
  : '#5190 review: double storage failure exits on the first signal deadline, faults once, and releases the lock', { timeout: 75_000 }, async () => {
  const sql = await freshDb();
  const dir = mkdtempSync(join(tmpdir(), 'cb-signal-bound-'));
  const pane = `pi-signal-bound-${secondSignal ? 'second' : 'deadline'}-${process.pid}`, key = seatKey('testbox', pane);
  const base = join(tmpdir(), `cb-relay-${key}`), action = join(dir, 'action'), calls = join(dir, 'calls');
  const env = { ...process.env, CB_DATABASE_URL: TEST_URL, CB_BOARD_URL: '', CB_MACHINE: 'testbox', HERDR_PANE_ID: pane,
    CB_AGENT: 'pi', CB_ACTOR: '', CLAUDE_CODE_MESSAGING_SOCKET: '', CLAUDE_CODE_MESSAGING_TOKEN: '', CB_RELAY_SETTLE_MS: '0',
    CB_FAULTS_HOME: join(dir, 'faults'), CB_FAULTS_OFF: '', CB_TEST_STOP_ACTION: action,
    CB_TEST_PI_MODE: join(dir, 'mode'), CB_TEST_PI_CALLS: calls, CB_TEST_RELAY_RELAUNCH: join(dir, 'relaunch'),
    NODE_OPTIONS: `--import ${pathToFileURL(resolve('test/fixtures/pi-shutdown.mjs')).href}` };
  const log = () => existsSync(`${base}.log`) ? readFileSync(`${base}.log`, 'utf8') : '';
  let relay: ReturnType<typeof spawn> | undefined;
  try {
    await sql`select cb.ensure_project('demo')`;
    await sql`select cb.iam('testbox', ${pane}, 'W1@testbox', 'demo', 'reviewer', null, null, null, 'pi')`;
    await sql`create or replace function public.signal_reject_cursor() returns trigger language plpgsql as $$
      begin raise exception 'Synthetic double failure private message'; end $$`;
    await sql`create trigger signal_reject_cursor before update on cb.sessions for each row
      when (new.broadcast_seen > old.broadcast_seen) execute function public.signal_reject_cursor()`;
    writeFileSync(env.CB_TEST_PI_MODE, 'ok');
    relay = spawn(process.execPath, ['cli/relay.ts', '--child', '--agent', 'pi'], { env, stdio: 'ignore' });
    assert.ok(await until(() => seatLockHolder(`${base}.pid`) === relay!.pid && existsSync(bridgeFiles(key).info)), log());
    mkdirSync(`${base}.receipt`); // only after startup: fail persistence after the paste, not receipt recovery
    const ids = await sql.begin(async (tx: any) => {
      const a = await tx`select cb.tell('W1@testbox', 'Synthetic double failure first line?', 'W2@testbox') as id`;
      const b = await tx`select cb.tell('W1@testbox', 'Synthetic double failure second line?', 'W2@testbox') as id`;
      return [Number(a[0].id), Number(b[0].id)];
    });
    assert.ok(await until(() => existsSync(calls) && /P0001/.test(log())), 'paste happened; receipt and post-paste mark both failed');
    const at = Date.now();
    writeFileSync(action, 'SIGTERM');
    await wait(secondSignal ? 1000 : 10_000);
    assert.equal(relay.exitCode, null, 'give the drain its full chance to recover');
    if (secondSignal) {
      writeFileSync(action, 'SIGINT');
      assert.ok(await until(() => relay!.exitCode !== null || relay!.signalCode !== null, 3000),
        'a second signal must force exit, rather than wait for the first drain deadline');
      assert.match(log(), /second stop signal/);
    } else assert.ok(await until(() => relay!.exitCode !== null || relay!.signalCode !== null, 15_000), log());
    assert.ok(Date.now() - at < 25_000, '20-second drain plus scheduling allowance, not an unbounded exit');
    assert.equal(relay.exitCode, 1);
    assert.equal(seatLockHolder(`${base}.pid`), 0);
    assert.ok(!existsSync(`${base}.pid`) || readFileSync(`${base}.pid`, 'utf8').trim() === '', 'the lock is released, not merely made stale');
    const faults = readFaults(at, env) as Array<{ code: string; msg: string }>;
    assert.equal(faults.filter((f) => f.code === 'SIGNAL_DELIVERY_UNCONFIRMED').length, 1);
    assert.match(log(), new RegExp(`signal drain[^\\n]*2[^\\n]*ids[^\\n]*${ids[0]}[^\\n]*${ids[1]}`));
    assert.doesNotMatch(log() + JSON.stringify(faults), /Synthetic double failure|private message/);
  } finally {
    if (relay && relay.exitCode === null && relay.signalCode === null) { relay.kill(); await new Promise((ok) => relay!.once('exit', ok)); }
    await sql`drop trigger if exists signal_reject_cursor on cb.sessions`;
    await sql`drop function if exists public.signal_reject_cursor()`;
    await sql.end();
    for (const ext of ['pid', 'log', 'held', 'refused', 'restart']) rmSync(`${base}.${ext}`, { force: true });
    rmSync(`${base}.receipt`, { recursive: true, force: true });
    rmSync(bridgeFiles(key).info, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#5190 review: the storage-failure fixture leaves later sessions able to mark a delivered message', async () => {
  const sql = await freshDb();
  const pane = `after-signal-bound-${process.pid}`;
  try {
    await sql`select cb.ensure_project('demo')`;
    await sql`select cb.iam('testbox', ${pane}, 'W1@testbox', 'demo', 'reviewer')`;
    const [{ id }] = await sql`select cb.tell('W1@testbox', 'Synthetic message after signal fixture?', 'W2@testbox') as id`;
    await assert.doesNotReject(async () => {
      await sql`select cb.broadcast_seen('testbox', ${pane}, ${id})`;
    }, 'the preceding failure fixture must not leave a trigger that rejects later deliveries');
  } finally {
    // This row also cleans up after its intentional red run, so the runner job never contaminates another file.
    await sql`drop trigger if exists signal_reject_cursor on cb.sessions`;
    await sql`drop function if exists public.signal_reject_cursor()`;
    await sql.end();
  }
});
