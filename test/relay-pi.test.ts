// #5158: exercise the real relay/adapter and delivery marks with a fake herdr. No live Pi or herdr operation.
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

test('#5168: a single read with three slow Pi submissions keeps the relay lock fresh throughout', { timeout: 60_000 }, async () => {
  const sql = await freshDb();
  const dir = mkdtempSync(join(tmpdir(), 'cb-pi-heartbeat-'));
  const pane = `pi-slow-${process.pid}`, key = seatKey('testbox', pane), lock = join(tmpdir(), `cb-relay-${key}.pid`);
  const mode = join(dir, 'mode'), callsFile = join(dir, 'calls');
  const env = { ...process.env, CB_DATABASE_URL: TEST_URL, CB_BOARD_URL: '', CB_MACHINE: 'testbox', HERDR_PANE_ID: pane,
    CB_AGENT: 'pi', CB_ACTOR: '', CLAUDE_CODE_MESSAGING_SOCKET: '', CLAUDE_CODE_MESSAGING_TOKEN: '',
    CB_FAULTS_HOME: join(dir, 'faults'), CB_TEST_PI_MODE: mode, CB_TEST_PI_CALLS: callsFile, CB_TEST_PI_DELAY_MS: '8000',
    NODE_OPTIONS: `--import ${pathToFileURL(resolve('test/fixtures/pi-herdr.mjs')).href}` };
  let relay: ReturnType<typeof spawn> | undefined;
  const calls = () => existsSync(callsFile) ? readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean).map((x) => JSON.parse(x)) : [];
  try {
    await sql`select cb.ensure_project('demo')`;
    await sql`select cb.iam('testbox', ${pane}, 'W1@testbox', 'demo', 'reviewer', null, null, null, 'pi')`;
    writeFileSync(mode, 'stalled');
    relay = spawn(process.execPath, ['cli/relay.ts', '--child', '--agent', 'pi'], { env, stdio: 'ignore' });
    assert.ok(await until(() => existsSync(bridgeFiles(key).info)), 'relay ready');
    const last = await sql.begin(async (tx) => {
      // Typed lines are separate submissions, then the remaining board wrapper: all three are in the same inbox read.
      await tx`select cb.type_to('W1@testbox', 'synthetic first raw line', 'ahmed')`;
      await tx`select cb.type_to('W1@testbox', 'synthetic second raw line', 'ahmed')`;
      return (await tx`select cb.tell('W1@testbox', 'synthetic board line?', 'W2@testbox') as id`)[0].id;
    });
    assert.ok(await until(() => calls().length === 3, 40_000), 'three submissions began');
    // The third begins after 16 s. A synchronous implementation has starved every 2 s heartbeat for over 15 s.
    assert.equal(seatLockHolder(lock), relay.pid, 'the live relay must not look abandoned during the third wait');
    assert.ok(await until(async () => (await sql`select broadcast_seen from cb.sessions where pane = ${pane}`)[0].broadcast_seen >= last, 15_000));
    assert.equal(calls().length, 3, 'no resends');
  } finally {
    if (relay && relay.exitCode === null) { relay.kill(); await new Promise((r) => relay!.once('exit', r)); }
    await sql.end();
    for (const ext of ['pid', 'log', 'held', 'refused']) rmSync(join(tmpdir(), `cb-relay-${key}.${ext}`), { force: true });
    rmSync(bridgeFiles(key).info, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const api of [false, true]) for (const reason of ['stalled', 'timeout', 'process-timeout', 'process-timeout-exit']) {
  test(`#5158: ${api ? 'API' : 'DB'} Pi ${reason} delivery is logged once, acknowledged without a resend, and later lines still arrive`, { timeout: 45_000 }, async () => {
    const sql = await freshDb();
    const dir = mkdtempSync(join(tmpdir(), 'cb-relay-pi-'));
    const pane = `pi-${api ? 'api' : 'db'}-${reason}-${process.pid}`, key = seatKey('testbox', pane);
    const logFile = join(tmpdir(), `cb-relay-${key}.log`), mode = join(dir, 'mode'), callsFile = join(dir, 'calls');
    const env = { ...process.env, CB_DATABASE_URL: TEST_URL, CB_BOARD_URL: '', CB_MACHINE: 'testbox', HERDR_PANE_ID: pane,
      CB_AGENT: 'pi', CB_ACTOR: '', CLAUDE_CODE_MESSAGING_SOCKET: '', CLAUDE_CODE_MESSAGING_TOKEN: '',
      CB_FAULTS_HOME: join(dir, 'faults'), CB_FAULTS_OFF: '', CB_TEST_PI_MODE: mode, CB_TEST_PI_CALLS: callsFile,
      NODE_OPTIONS: `--import ${pathToFileURL(resolve('test/fixtures/pi-herdr.mjs')).href}` };
    let relay: ReturnType<typeof spawn> | undefined;
    const calls = () => existsSync(callsFile) ? readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean).map((x) => JSON.parse(x)) : [];
    const log = () => existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
    const faults = () => readFaults(Date.now() - 60_000, env);
    try {
      if (api) {
        worker ??= await apiBoardFor();
        const [{ key: token }] = await sql`select cb.key_issue('testbox', 'machine') as key`;
        Object.assign(env, worker.env(token, dir, 'machine'));
      }
      await sql`select cb.ensure_project('demo')`;
      await sql`select cb.iam('testbox', ${pane}, 'W1@testbox', 'demo', 'reviewer', null, null, null, 'pi')`;
      writeFileSync(mode, reason);
      relay = spawn(process.execPath, ['cli/relay.ts', '--child', '--agent', 'pi'], { env, stdio: 'ignore' });
      assert.ok(await until(() => existsSync(bridgeFiles(key).info)), log());
      const [{ id }] = await sql`select cb.tell('W1@testbox', 'Synthetic first line: can you act?', 'W2@testbox') as id`;
      const seen = async () => (await sql`select broadcast_seen from cb.sessions where pane = ${pane}`)[0]?.broadcast_seen ?? 0;
      assert.ok(await until(async () => await seen() >= id), log());
      assert.equal(calls().length, 1);
      assert.match(calls()[0][3], /^\[Agents Board\]\n/);
      assert.match(log(), /delivery unconfirmed.*synthetic-pi/);
      const [fault] = faults();
      assert.ok(fault && 'code' in fault, 'cb faults receives an ordinary fault row, not a daily-cap row');
      assert.equal(fault.code, 'DELIVERY_UNCONFIRMED');
      assert.deepEqual([fault.src, fault.cmd, fault.agent, fault.machine, fault.pane, fault.actor],
        ['relay', 'relay', 'pi', 'testbox', pane, 'W1@testbox']);
      assert.equal(relay.exitCode, null, 'uncertainty must not stop the seat\'s relay');
      assert.doesNotMatch(log() + JSON.stringify(faults()), /Synthetic first line|can you act/);
      writeFileSync(mode, 'ok');
      const [{ id: next }] = await sql`select cb.tell('W1@testbox', 'Synthetic second line: are you there?', 'W2@testbox') as id`;
      assert.ok(await until(async () => await seen() >= next), log());
      await wait(1000);
      assert.equal(calls().length, 2, 'each line submitted once; the first one is never pasted again');
      assert.doesNotMatch(calls()[1][3], /Synthetic first line/);
      assert.match(calls()[1][3], /Synthetic second line/);
      assert.equal(faults().length, 1, 'confirmed later delivery produces no new fault');
    } finally {
      if (relay && relay.exitCode === null) { relay.kill(); await new Promise((r) => relay!.once('exit', r)); }
      await sql.end();
      for (const ext of ['pid', 'log', 'held', 'refused']) rmSync(join(tmpdir(), `cb-relay-${key}.${ext}`), { force: true });
      rmSync(bridgeFiles(key).info, { force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
