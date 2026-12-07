// #6798 review: a relay stopped by a signal marks its seat down as it leaves (finishSignal calls markLeft), so the seat is
// not live at once instead of reading live for 90 s more. The signal is the real handler's, sent through the test fixture.
import { freshDb } from './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bridgeFiles, seatKey, seatLockHolder } from '../cli/bridge.ts';
import { apiBoardFor } from './api-board.ts';

const wait = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
async function until(check: () => boolean | Promise<boolean>, ms = 20_000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (await check()) return true;
  return false;
}

test('a relay stopped by SIGTERM marks its seat down: not live at once, no words', { timeout: 60_000 }, async () => {
  const sql = await freshDb(), worker = await apiBoardFor();
  const dir = mkdtempSync(join(tmpdir(), 'cb-signal-down-'));
  const pane = `pi-signal-down-${process.pid}`, key = seatKey('testbox', pane);
  const base = join(tmpdir(), `cb-relay-${key}`), action = join(dir, 'action');
  const [{ key: token }] = await sql`select cb.key_issue('testbox', 'machine') as key`;
  const env = { ...process.env, ...worker.env(token, dir, 'machine'), CB_MACHINE: 'testbox', HERDR_PANE_ID: pane,
    CB_AGENT: 'pi', CB_ACTOR: '', CLAUDE_CODE_MESSAGING_SOCKET: '', CLAUDE_CODE_MESSAGING_TOKEN: '', CB_RELAY_SETTLE_MS: '0',
    CB_FAULTS_HOME: join(dir, 'faults'), CB_TEST_STOP_ACTION: action, CB_TEST_CHECK_ACK: join(dir, 'checked'),
    CB_TEST_PI_MODE: join(dir, 'mode'), CB_TEST_PI_CALLS: join(dir, 'calls'), CB_TEST_RELAY_RELAUNCH: join(dir, 'relaunch'),
    CB_TEST_PI_DELAY_MS: '0', NODE_OPTIONS: `--import ${pathToFileURL(resolve('test/fixtures/pi-shutdown.mjs')).href}` };
  const log = () => existsSync(`${base}.log`) ? readFileSync(`${base}.log`, 'utf8') : '';
  const row = async () => (await sql`select relay_exit, relay_exit_at >= last_seen as down, last_seen > now() - interval '90 seconds' as live
    from cb.sessions where machine = 'testbox' and pane = ${pane}`)[0];
  let relay: ReturnType<typeof spawn> | undefined;
  try {
    await sql`select cb.ensure_project('demo')`;
    await sql`select cb.iam('testbox', ${pane}, 'W1@testbox', 'demo', 'reviewer', null, null, null, 'pi')`;
    writeFileSync(env.CB_TEST_PI_MODE, 'ok');
    relay = spawn(process.execPath, ['cli/relay.ts', '--child', '--agent', 'pi'], { env, stdio: 'ignore', windowsHide: true });
    const pid = relay.pid!;
    assert.ok(await until(() => seatLockHolder(`${base}.pid`) === pid && existsSync(bridgeFiles(key).info)), log());
    assert.ok(await until(async () => (await row())?.live === true), 'its relay checked in: live');
    writeFileSync(action, 'SIGTERM');
    assert.ok(await until(() => log().includes('stopped by SIGTERM')), log());
    assert.ok(await until(() => relay!.exitCode !== null || relay!.signalCode !== null), log());
    assert.deepEqual({ ...(await row()) }, { relay_exit: null, down: true, live: false }, log());
  } finally {
    if (relay && relay.exitCode === null && relay.signalCode === null) { relay.kill(); await new Promise((ok) => relay!.once('exit', ok)); }
    await worker.close(); await sql.end();
    for (const ext of ['pid', 'log', 'held', 'receipt', 'refused', 'restart']) rmSync(`${base}.${ext}`, { force: true });
    rmSync(bridgeFiles(key).info, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});
