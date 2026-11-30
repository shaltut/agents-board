// #5190: receipts use the actual relay and test database. Herdr and detached relaunches are intercepted.
import { freshDb, TEST_URL } from './helpers.ts';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bridgeFiles, seatKey, seatLockHolder } from '../cli/bridge.ts';
import { readFaults } from '../kit/fault-line.mjs';
import { apiBoardFor } from './api-board.ts';

let worker: Awaited<ReturnType<typeof apiBoardFor>> | undefined;
after(async () => { await worker?.close(); });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean | Promise<boolean>, ms = 15_000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (await check()) return true;
  return false;
}

for (const scenario of ['handoff', 'stale', 'foreign', 'corrupt']) test(`#5190: ${scenario === 'handoff'
  ? 'failed post-paste marks survive a bounded handoff without another paste'
  : `${scenario} receipt is discarded once and does not block later delivery`}`, { timeout: 95_000 }, async () => {
  const sql = await freshDb();
  const dir = mkdtempSync(join(tmpdir(), 'cb-relay-receipt-'));
  const pane = `pi-receipt-${scenario}-${process.pid}`, key = seatKey('testbox', pane);
  const lock = join(tmpdir(), `cb-relay-${key}.pid`), logFile = join(tmpdir(), `cb-relay-${key}.log`);
  const receipt = join(tmpdir(), `cb-relay-${key}.receipt`), mode = join(dir, 'mode'), callsFile = join(dir, 'calls');
  const change = join(dir, 'change'), relaunched = join(dir, 'relaunch');
  const gets = join(dir, 'gets');
  const env = { ...process.env, CB_DATABASE_URL: TEST_URL, CB_BOARD_URL: '', CB_MACHINE: 'testbox', HERDR_PANE_ID: pane,
    CB_AGENT: 'pi', CB_ACTOR: '', CLAUDE_CODE_MESSAGING_SOCKET: '', CLAUDE_CODE_MESSAGING_TOKEN: '', CB_RELAY_SETTLE_MS: '0',
    CB_FAULTS_HOME: join(dir, 'faults'), CB_FAULTS_OFF: '', CB_TEST_PI_MODE: mode, CB_TEST_PI_CALLS: callsFile,
    CB_TEST_RELAY_CHANGE: change, CB_TEST_RELAY_RELAUNCH: relaunched,
    CB_TEST_PI_GETS: gets,
    NODE_OPTIONS: `--import ${pathToFileURL(resolve('test/fixtures/pi-restart.mjs')).href}` };
  const relays: ReturnType<typeof spawn>[] = [];
  const start = (delay: string) => {
    const p = spawn(process.execPath, ['cli/relay.ts', '--child', '--agent', 'pi'], { env: { ...env, CB_TEST_PI_DELAY_MS: delay }, stdio: 'ignore' });
    relays.push(p); return p;
  };
  const calls = () => existsSync(callsFile) ? readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean).map((x) => JSON.parse(x)) : [];
  const log = () => existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
  const faults = () => readFaults(Date.now() - 120_000, env);
  const ready = (pid: number) => seatLockHolder(lock) === pid && existsSync(bridgeFiles(key).info)
    && JSON.parse(readFileSync(bridgeFiles(key).info, 'utf8')).pid === pid;
  let held: ReturnType<Awaited<ReturnType<typeof apiBoardFor>>['holdRequest']> | undefined;
  try {
    await sql`select cb.ensure_project('demo')`;
    await sql`select cb.iam('testbox', ${pane}, 'W1@testbox', 'demo', 'reviewer', null, null, null, 'pi')`;
    writeFileSync(mode, 'ok');
    if (scenario === 'handoff') {
      worker ??= await apiBoardFor();
      const [{ key: token }] = await sql`select cb.key_issue('testbox', 'machine') as key`;
      Object.assign(env, worker.env(token, dir, 'machine'));
      const first = start('10000');
      assert.ok(await until(() => ready(first.pid!)), log());
      held = worker.holdRequest('broadcast_seen');
      const [{ id }] = await sql`select cb.tell('W1@testbox', 'Synthetic receipt line: can you act?', 'W2@testbox') as id`;
      assert.ok(await until(() => calls().length === 1), log());
      writeFileSync(change, 'changed');
      assert.ok(await until(held.waiting), 'old paste finished; mark has not reached SQL');
      worker.down();
      assert.ok(await until(() => existsSync(relaunched), 45_000), 'bounded handoff must not wait for the OS dead-socket timeout');
      assert.ok(await until(() => first.exitCode !== null), log());
      const [{ seen }] = await sql`select broadcast_seen as seen from cb.sessions where pane = ${pane}`;
      assert.ok(seen < id, 'handoff is protected by its receipt, not an accidentally committed mark');
      assert.ok(existsSync(receipt), 'unconfirmed marks persist for the replacement');
      assert.doesNotMatch(readFileSync(receipt, 'utf8'), /Synthetic receipt line|can you act|token|socket|endpoint/i);
      assert.equal(faults().length, 1, 'one fault for exhausted mark retries');
      const second = start('0');
      const beforeGets = existsSync(gets) ? readFileSync(gets, 'utf8').trim().split('\n').length : 0;
      await wait(4500);
      const afterGets = existsSync(gets) ? readFileSync(gets, 'utf8').trim().split('\n').length : 0;
      assert.ok(afterGets > beforeGets, 'watchdog liveness continues during startup receipt recovery');
      assert.equal(calls().length, 1, 'replacement must not read/paste while receipt marks are still unknown');
      worker.up(); held.release();
      assert.ok(await until(() => ready(second.pid!)), log());
      assert.ok(await until(async () => (await sql`select broadcast_seen from cb.sessions where pane = ${pane}`)[0].broadcast_seen >= id), log());
      assert.ok(await until(() => !existsSync(receipt)), 'receipt deleted immediately after confirmed marks');
      assert.equal(calls().length, 1, 'replacement retries marks, never the old paste');
      assert.equal(faults().length, 1, 'receipt warning is not repeated on replacement');
    } else {
      const sample = { key: scenario === 'foreign' ? '000000000000' : key,
        at: Date.now() - (scenario === 'stale' ? 25 * 60 * 60_000 : 0),
        scope: { machine: 'testbox', pane, actor: 'W1@testbox', project: 'demo' },
        marks: [{ fn: 'broadcast_seen', args: { machine: 'testbox', pane, upto: 999999999 } }] };
      writeFileSync(receipt, scenario === 'corrupt' ? '{' : JSON.stringify(sample), { mode: 0o600 });
      const relay = start('0');
      assert.ok(await until(() => ready(relay.pid!)), log());
      assert.ok(await until(() => !existsSync(receipt)), `${scenario} receipt deleted`);
      assert.equal((log().match(/receipt discarded/g) ?? []).length, 1, 'one discard reason');
      assert.equal(faults().length, scenario === 'corrupt' ? 1 : 0);
    }
    const before = calls().length;
    await sql`select cb.tell('W1@testbox', 'Synthetic later receipt line?', 'W2@testbox')`;
    assert.ok(await until(() => calls().length === before + 1), log());
    assert.match(calls().at(-1)[3], /Synthetic later receipt line/);
    assert.doesNotMatch(log(), /Synthetic receipt line|can you act/);
  } finally {
    worker?.up(); held?.release();
    for (const p of relays) if (p.exitCode === null && p.signalCode === null) { p.kill(); await new Promise((r) => p.once('exit', r)); }
    await sql.end();
    for (const ext of ['pid', 'log', 'held', 'refused', 'receipt']) rmSync(join(tmpdir(), `cb-relay-${key}.${ext}`), { force: true });
    rmSync(bridgeFiles(key).info, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});
