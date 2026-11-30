// #5174: real relay watchdog + marks + replacement; all herdr operations are fake, no Pi is started or prompted.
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

for (const api of [false, true]) test(api
  ? '#5174: API restart defers at the drain deadline, keeping its lock until the delivery mark can commit'
  : '#5174: DB code-change restart during a Pi wait marks the submission before its replacement reads', { timeout: 60_000 }, async () => {
  const sql = await freshDb();
  const dir = mkdtempSync(join(tmpdir(), 'cb-pi-restart-'));
  const pane = `pi-restart-${api ? 'api' : 'db'}-${process.pid}`, key = seatKey('testbox', pane);
  const lock = join(tmpdir(), `cb-relay-${key}.pid`), logFile = join(tmpdir(), `cb-relay-${key}.log`);
  const mode = join(dir, 'mode'), callsFile = join(dir, 'calls'), change = join(dir, 'change'), relaunched = join(dir, 'relaunch');
  const env = { ...process.env, CB_DATABASE_URL: TEST_URL, CB_BOARD_URL: '', CB_MACHINE: 'testbox', HERDR_PANE_ID: pane,
    CB_AGENT: 'pi', CB_ACTOR: '', CLAUDE_CODE_MESSAGING_SOCKET: '', CLAUDE_CODE_MESSAGING_TOKEN: '', CB_RELAY_SETTLE_MS: '0',
    CB_FAULTS_HOME: join(dir, 'faults'), CB_TEST_PI_MODE: mode, CB_TEST_PI_CALLS: callsFile, CB_TEST_PI_DELAY_MS: '10000',
    CB_TEST_RELAY_CHANGE: change, CB_TEST_RELAY_RELAUNCH: relaunched,
    NODE_OPTIONS: `--import ${pathToFileURL(resolve('test/fixtures/pi-restart.mjs')).href}` };
  const relays: ReturnType<typeof spawn>[] = [];
  let pendingMark: ReturnType<Awaited<ReturnType<typeof apiBoardFor>>['holdRequest']> | undefined;
  const start = (delay: string) => {
    const p = spawn(process.execPath, ['cli/relay.ts', '--child', '--agent', 'pi'], { env: { ...env, CB_TEST_PI_DELAY_MS: delay }, stdio: 'ignore' });
    relays.push(p);
    return p;
  };
  const calls = () => existsSync(callsFile) ? readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean).map((x) => JSON.parse(x)) : [];
  const log = () => existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
  const ready = (pid: number) => seatLockHolder(lock) === pid && existsSync(bridgeFiles(key).info)
    && JSON.parse(readFileSync(bridgeFiles(key).info, 'utf8')).pid === pid;
  try {
    if (api) {
      worker ??= await apiBoardFor();
      const [{ key: token }] = await sql`select cb.key_issue('testbox', 'machine') as key`;
      Object.assign(env, worker.env(token, dir, 'machine'));
    }
    await sql`select cb.ensure_project('demo')`;
    await sql`select cb.iam('testbox', ${pane}, 'W1@testbox', 'demo', 'reviewer', null, null, null, 'pi')`;
    writeFileSync(mode, 'stalled');
    const first = start('10000');
    assert.ok(await until(() => ready(first.pid!)), log());
    if (api) pendingMark = worker!.holdRequest('broadcast_seen');
    const [{ id }] = await sql`select cb.tell('W1@testbox', 'Synthetic restart line: can you act?', 'W2@testbox') as id`;
    const seen = async () => (await sql`select broadcast_seen from cb.sessions where pane = ${pane}`)[0].broadcast_seen;
    assert.ok(await until(() => calls().length === 1), log());
    writeFileSync(change, 'changed');
    if (pendingMark) {
      // The paste has finished, but SQL has not run. Waiting for the adapter alone would still restart too early.
      assert.ok(await until(() => pendingMark!.waiting()), 'seen mark waiting before reaching the board');
      assert.ok(await until(() => /restart deferred/.test(log()), 25_000), log());
      assert.equal(first.exitCode, null, 'the drain deadline defers rather than forcing an unsafe exit');
      assert.equal(seatLockHolder(lock), first.pid, 'the lock stays fresh throughout the drain');
      assert.ok(await seen() < id, 'blocked mark has not committed yet');
      assert.equal(calls().length, 1);
      assert.equal(existsSync(relaunched), false, 'no replacement while its mark is unfinished');
      await wait(23_000); // another bounded drain overruns on the same check: its reason is logged only once
      assert.equal((log().match(/restart deferred/g) ?? []).length, 1, 'one reason-only deferral line per pending restart');
      assert.equal((log().match(/relay code changed; restarting/g) ?? []).length, 1, 'one restart announcement per pending restart (#5190)');
      assert.doesNotMatch(log(), /Synthetic restart line|can you act/);
      assert.equal(seatLockHolder(lock), first.pid, 'the deferred restart still owns a fresh lock');
      pendingMark.release();
    }
    assert.ok(await until(() => existsSync(relaunched), pendingMark ? 5000 : 25_000), log());
    assert.ok(await until(() => first.exitCode !== null), 'old relay exited after requesting its replacement');
    const markedBeforeReplacement = await seen();
    const second = start('0');
    assert.ok(await until(() => ready(second.pid!)), log());
    assert.ok(await until(async () => await seen() >= id), log());
    await wait(1000);
    assert.equal(calls().length, 1, 'replacement must not paste the in-flight line again');
    assert.ok(markedBeforeReplacement >= id, 'seen mark committed before replacement starts');
    assert.match(log(), /delivery unconfirmed/);
    writeFileSync(mode, 'ok');
    const [{ id: next }] = await sql`select cb.tell('W1@testbox', 'Synthetic later line: are you there?', 'W2@testbox') as id`;
    assert.ok(await until(async () => await seen() >= next), log());
    assert.equal(calls().length, 2, 'the replacement continues with later lines');
    assert.doesNotMatch(calls()[1][3], /Synthetic restart line/);
  } finally {
    pendingMark?.release();
    for (const p of relays) if (p.exitCode === null && p.signalCode === null) {
      p.kill();
      await new Promise((r) => p.once('exit', r));
    }
    await sql.end();
    for (const ext of ['pid', 'log', 'held', 'refused']) rmSync(join(tmpdir(), `cb-relay-${key}.${ext}`), { force: true });
    rmSync(bridgeFiles(key).info, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});
