// Review: an already marked push must not authorize another push from a later loop's pending inbox read.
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

test('#5190 review: a signal during the next loop inbox read leaves its unstarted paste to the replacement', { timeout: 75_000 }, async () => {
  const sql = await freshDb(), worker = await apiBoardFor();
  const dir = mkdtempSync(join(tmpdir(), 'cb-signal-loop-'));
  const pane = `pi-signal-loop-${process.pid}`, key = seatKey('testbox', pane);
  const base = join(tmpdir(), `cb-relay-${key}`), action = join(dir, 'action'), checked = join(dir, 'checked'), callsFile = join(dir, 'calls');
  const [{ key: token }] = await sql`select cb.key_issue('testbox', 'machine') as key`;
  const env = { ...process.env, ...worker.env(token, dir, 'machine'), CB_MACHINE: 'testbox', HERDR_PANE_ID: pane,
    CB_AGENT: 'pi', CB_ACTOR: '', CLAUDE_CODE_MESSAGING_SOCKET: '', CLAUDE_CODE_MESSAGING_TOKEN: '', CB_RELAY_SETTLE_MS: '0',
    CB_FAULTS_HOME: join(dir, 'faults'), CB_TEST_STOP_ACTION: action, CB_TEST_CHECK_ACK: checked,
    CB_TEST_PI_MODE: join(dir, 'mode'), CB_TEST_PI_CALLS: callsFile, CB_TEST_RELAY_RELAUNCH: join(dir, 'relaunch'),
    NODE_OPTIONS: `--import ${pathToFileURL(resolve('test/fixtures/pi-shutdown.mjs')).href}` };
  const children: ReturnType<typeof spawn>[] = [];
  const start = (delay: string) => {
    const child = spawn(process.execPath, ['cli/relay.ts', '--child', '--agent', 'pi'], {
      env: { ...env, CB_TEST_PI_DELAY_MS: delay }, stdio: 'ignore', windowsHide: true,
    });
    children.push(child); return child;
  };
  const calls = () => existsSync(callsFile) ? readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  const log = () => existsSync(`${base}.log`) ? readFileSync(`${base}.log`, 'utf8') : '';
  const ready = (pid: number) => seatLockHolder(`${base}.pid`) === pid && existsSync(bridgeFiles(key).info)
    && JSON.parse(readFileSync(bridgeFiles(key).info, 'utf8')).pid === pid;
  let pending: ReturnType<typeof worker.holdReply> | undefined;
  try {
    await sql`select cb.ensure_project('demo')`;
    await sql`select cb.iam('testbox', ${pane}, 'W1@testbox', 'demo', 'reviewer', null, null, null, 'pi')`;
    writeFileSync(env.CB_TEST_PI_MODE, 'ok');
    const first = start('9000');
    assert.ok(await until(() => ready(first.pid!)), log());
    const [{ id: firstId }] = await sql`select cb.tell('W1@testbox', 'Synthetic first loop line?', 'W2@testbox') as id`;
    assert.ok(await until(() => calls().length === 1), log());
    pending = worker.holdReply('inbox_ping');
    const [{ id: laterId }] = await sql`select cb.tell('W1@testbox', 'Synthetic later loop line?', 'W2@testbox') as id`;
    writeFileSync(action, 'check'); // while the first push is busy, request another iteration of this same check
    assert.ok(await until(() => existsSync(checked)), 'the real periodic callback set the busy check to run again');
    assert.ok((await sql`select broadcast_seen from cb.sessions where pane = ${pane}`)[0].broadcast_seen < firstId,
      'the first push was still unmarked when the next iteration was requested');
    assert.ok(await until(pending.waiting), 'the later iteration has read its inbox but not received the reply');
    assert.equal(calls().length, 1);
    writeFileSync(action, 'SIGTERM');
    assert.ok(await until(() => log().includes('stopped by SIGTERM')), log());
    pending.release();
    assert.ok(await until(() => first.exitCode !== null || first.signalCode !== null, 20_000), log());
    const atExit = calls().length;
    const [{ seen }] = await sql`select broadcast_seen as seen from cb.sessions where pane = ${pane}`;
    const second = start('0');
    assert.ok(await until(() => ready(second.pid!)), log());
    assert.ok(await until(async () => (await sql`select broadcast_seen from cb.sessions where pane = ${pane}`)[0].broadcast_seen >= laterId), log());
    assert.deepEqual({ atExit, firstMarked: Number(seen) >= Number(firstId), laterMarked: Number(seen) >= Number(laterId), total: calls().length },
      { atExit: 1, firstMarked: true, laterMarked: false, total: 2 },
      'only the replacement may start the later paste; the first push stays marked');
    assert.match(calls()[1][3], /Synthetic later loop line/);
    assert.doesNotMatch(calls()[1][3], /Synthetic first loop line/);
  } finally {
    pending?.release();
    for (const child of children) if (child.exitCode === null && child.signalCode === null) {
      child.kill(); await new Promise((ok) => child.once('exit', ok));
    }
    await worker.close(); await sql.end();
    for (const ext of ['pid', 'log', 'held', 'receipt', 'refused', 'restart']) rmSync(`${base}.${ext}`, { force: true });
    rmSync(bridgeFiles(key).info, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});
