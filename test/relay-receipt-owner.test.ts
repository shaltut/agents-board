// A late mark reply must not let the departing relay overwrite the new lock holder's receipt.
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

test('#5190 review: a late mark reply cannot overwrite the replacement owner receipt', { timeout: 40_000 }, async () => {
  const sql = await freshDb(), worker = await apiBoardFor();
  const dir = mkdtempSync(join(tmpdir(), 'cb-receipt-owner-'));
  const pane = `pi-receipt-owner-${process.pid}`, key = seatKey('testbox', pane);
  const base = join(tmpdir(), `cb-relay-${key}`), receipt = `${base}.receipt`;
  const mode = join(dir, 'mode'), pause = join(dir, 'pause');
  let relay: ReturnType<typeof spawn> | undefined;
  const held = worker.holdReply('broadcast_seen');
  const log = () => existsSync(`${base}.log`) ? readFileSync(`${base}.log`, 'utf8') : '';
  async function until(check: () => boolean) {
    for (const end = Date.now() + 12_000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (check()) return true;
    return false;
  }
  try {
    await sql`select cb.ensure_project('demo')`;
    await sql`select cb.iam('testbox', ${pane}, 'W1@testbox', 'demo', 'reviewer', null, null, null, 'pi')`;
    const [{ key: token }] = await sql`select cb.key_issue('testbox', 'machine') as key`;
    writeFileSync(mode, 'ok');
    relay = spawn(process.execPath, ['cli/relay.ts', '--child', '--agent', 'pi'], { stdio: 'ignore', env: {
      ...process.env, ...worker.env(token, dir, 'machine'), CB_MACHINE: 'testbox', HERDR_PANE_ID: pane, CB_AGENT: 'pi',
      CB_ACTOR: '', CLAUDE_CODE_MESSAGING_SOCKET: '', CLAUDE_CODE_MESSAGING_TOKEN: '', CB_RELAY_SETTLE_MS: '0',
      CB_TEST_PI_MODE: mode, CB_TEST_PI_CALLS: join(dir, 'calls'), CB_TEST_WATCHDOG_PAUSE: pause,
      NODE_OPTIONS: `--import ${pathToFileURL(resolve('test/fixtures/pi-restart.mjs')).href}`,
    } });
    assert.ok(await until(() => seatLockHolder(`${base}.pid`) === relay!.pid && existsSync(bridgeFiles(key).info)), log());
    const [{ q }] = await sql`select cb.ask(project => 'demo', body => 'Synthetic owner question?',
      reply_to => ${sql.json({ machine: 'testbox', pane })}, actor => 'W1@testbox') as q`;
    await sql.begin(async (tx: any) => {
      await tx`select cb.answer(${String(q)}, 'Synthetic owner answer')`;
      await tx`select cb.tell('W1@testbox', 'Synthetic owner message?', 'W2@testbox')`;
    });
    assert.ok(await until(held.waiting), 'first mark committed, its reply is held, and the answer mark remains');
    // Isolate the reply continuation from the watchdog tick; the test process represents the new lock holder.
    writeFileSync(pause, 'paused');
    writeFileSync(`${base}.pid`, String(process.pid));
    const replacement = JSON.stringify({ key, at: Date.now(),
      scope: { machine: 'testbox', pane, actor: 'W9@testbox', project: 'demo' },
      marks: [{ fn: 'broadcast_seen', args: { machine: 'testbox', pane, upto: 999999999 } }] });
    writeFileSync(receipt, replacement);
    held.release();
    assert.ok(await until(() => /check stopped/.test(log())), log());
    assert.equal(readFileSync(receipt, 'utf8'), replacement, 'old relay cannot rewrite a receipt after losing its lock');
  } finally {
    held.release();
    if (relay && relay.exitCode === null && relay.signalCode === null) { relay.kill(); await new Promise((r) => relay!.once('exit', r)); }
    await worker.close(); await sql.end();
    for (const ext of ['pid', 'log', 'held', 'refused', 'receipt']) rmSync(`${base}.${ext}`, { force: true });
    rmSync(bridgeFiles(key).info, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});
