// #5174: real relay watchdog + marks + replacement; all herdr operations are fake, no Pi is started or prompted.
import { freshDb, TEST_URL } from './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bridgeFiles, seatKey, seatLockHolder } from '../cli/bridge.ts';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean | Promise<boolean>, ms = 15_000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (await check()) return true;
  return false;
}

test('#5174: a code-change restart during a Pi wait marks the submission before its replacement reads', { timeout: 60_000 }, async () => {
  const sql = await freshDb();
  const dir = mkdtempSync(join(tmpdir(), 'cb-pi-restart-'));
  const pane = `pi-restart-${process.pid}`, key = seatKey('testbox', pane);
  const lock = join(tmpdir(), `cb-relay-${key}.pid`), logFile = join(tmpdir(), `cb-relay-${key}.log`);
  const mode = join(dir, 'mode'), callsFile = join(dir, 'calls'), change = join(dir, 'change'), relaunched = join(dir, 'relaunch');
  const env = { ...process.env, CB_DATABASE_URL: TEST_URL, CB_BOARD_URL: '', CB_MACHINE: 'testbox', HERDR_PANE_ID: pane,
    CB_AGENT: 'pi', CB_ACTOR: '', CLAUDE_CODE_MESSAGING_SOCKET: '', CLAUDE_CODE_MESSAGING_TOKEN: '', CB_RELAY_SETTLE_MS: '0',
    CB_FAULTS_HOME: join(dir, 'faults'), CB_TEST_PI_MODE: mode, CB_TEST_PI_CALLS: callsFile, CB_TEST_PI_DELAY_MS: '10000',
    CB_TEST_RELAY_CHANGE: change, CB_TEST_RELAY_RELAUNCH: relaunched,
    NODE_OPTIONS: `--import ${pathToFileURL(resolve('test/fixtures/pi-restart.mjs')).href}` };
  const relays: ReturnType<typeof spawn>[] = [];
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
    await sql`select cb.ensure_project('demo')`;
    await sql`select cb.iam('testbox', ${pane}, 'W1@testbox', 'demo', 'reviewer', null, null, null, 'pi')`;
    writeFileSync(mode, 'stalled');
    const first = start('10000');
    assert.ok(await until(() => ready(first.pid!)), log());
    const [{ id }] = await sql`select cb.tell('W1@testbox', 'Synthetic restart line: can you act?', 'W2@testbox') as id`;
    const seen = async () => (await sql`select broadcast_seen from cb.sessions where pane = ${pane}`)[0].broadcast_seen;
    assert.ok(await until(() => calls().length === 1), log());
    writeFileSync(change, 'changed');
    assert.ok(await until(() => existsSync(relaunched), 25_000), log());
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
