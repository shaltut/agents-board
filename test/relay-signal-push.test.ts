// Review: three real relay submissions, with herdr/Pi and delivered signals intercepted by the shared fixture.
import { freshDb, TEST_URL } from './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bridgeFiles, seatKey, seatLockHolder } from '../cli/bridge.ts';
import { readFaults } from '../kit/fault-line.mjs';

const wait = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
async function until(check: () => boolean | Promise<boolean>, ms = 20_000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (await check()) return true;
  return false;
}

for (const scenario of ['complete', 'deadline']) test(`#5190 review: signal ${scenario === 'complete'
  ? 'allows three started 9-second submissions to finish and never re-pastes them'
  : 'deadline reports pasted and in-flight IDs even before a receipt exists (#5310)'}`, { timeout: 100_000 }, async () => {
  const sql = await freshDb();
  const dir = mkdtempSync(join(tmpdir(), 'cb-signal-push-'));
  const pane = `pi-signal-push-${scenario}-${process.pid}`, key = seatKey('testbox', pane);
  const base = join(tmpdir(), `cb-relay-${key}`), action = join(dir, 'action'), callsFile = join(dir, 'calls');
  const env = { ...process.env, CB_DATABASE_URL: TEST_URL, CB_BOARD_URL: '', CB_MACHINE: 'testbox', HERDR_PANE_ID: pane,
    CB_AGENT: 'pi', CB_ACTOR: '', CLAUDE_CODE_MESSAGING_SOCKET: '', CLAUDE_CODE_MESSAGING_TOKEN: '', CB_RELAY_SETTLE_MS: '0',
    CB_FAULTS_HOME: join(dir, 'faults'), CB_FAULTS_OFF: '', CB_TEST_STOP_ACTION: action,
    CB_TEST_PI_MODE: join(dir, 'mode'), CB_TEST_PI_CALLS: callsFile, CB_TEST_RELAY_RELAUNCH: join(dir, 'relaunch'),
    CB_TEST_SIGNAL_SHORT: scenario === 'deadline' ? '1' : '',
    NODE_OPTIONS: `--import ${pathToFileURL(resolve('test/fixtures/pi-shutdown.mjs')).href}` };
  const children: ReturnType<typeof spawn>[] = [];
  const start = (delay: string) => {
    const child = spawn(process.execPath, ['cli/relay.ts', '--child', '--agent', 'pi'], {
      env: { ...env, CB_TEST_PI_DELAY_MS: delay }, stdio: 'ignore', windowsHide: true,
    });
    children.push(child); return child;
  };
  const calls = () => existsSync(callsFile) ? readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean) : [];
  const log = () => existsSync(`${base}.log`) ? readFileSync(`${base}.log`, 'utf8') : '';
  const ready = (pid: number) => seatLockHolder(`${base}.pid`) === pid && existsSync(bridgeFiles(key).info);
  try {
    await sql`select cb.ensure_project('demo')`;
    await sql`select cb.iam('testbox', ${pane}, 'W1@testbox', 'demo', 'reviewer', null, null, null, 'pi')`;
    writeFileSync(env.CB_TEST_PI_MODE, 'ok');
    const first = start('9000');
    assert.ok(await until(() => ready(first.pid!)), log());
    // Synthetic dashboard events in this test's isolated database; all three become visible in one commit.
    const ids = await sql.begin(async (tx: any) => {
      const a = await tx`select cb.type_to('W1@testbox', 'Synthetic first raw signal line') as id`;
      const b = await tx`select cb.type_to('W1@testbox', 'Synthetic second raw signal line') as id`;
      const c = await tx`select cb.tell('W1@testbox', 'Synthetic wrapped signal line?', 'W2@testbox') as id`;
      return [Number(a[0].id), Number(b[0].id), Number(c[0].id)];
    });
    assert.ok(await until(() => calls().length >= (scenario === 'deadline' ? 2 : 1)), log());
    const signalledAt = Date.now();
    writeFileSync(action, 'SIGTERM');
    assert.ok(await until(() => first.exitCode !== null || first.signalCode !== null, 65_000), log());
    const [{ seen }] = await sql`select broadcast_seen as seen from cb.sessions where pane = ${pane}`;
    if (scenario === 'complete') {
      const second = start('0');
      assert.ok(await until(() => ready(second.pid!)), log());
      assert.ok(await until(async () => (await sql`select broadcast_seen from cb.sessions where pane = ${pane}`)[0].broadcast_seen >= ids[2]), log());
      await wait(500);
      assert.deepEqual({ exit: first.exitCode, marked: Number(seen) >= ids[2], submissions: calls().length },
        { exit: 0, marked: true, submissions: 3 }, 'a started push is fully marked before replacement, with no second paste');
      assert.ok(Date.now() - signalledAt < 65_000, 'an active push still has a bounded drain');
    } else {
      const faults = readFaults(signalledAt, env) as Array<{ code: string; msg: string }>;
      assert.equal(faults.filter((fault) => fault.code === 'SIGNAL_DELIVERY_UNCONFIRMED').length, 1,
        'a receipt has not been created yet, but a completed paste still needs a fault');
      assert.match(log(), new RegExp(`signal drain[^\\n]*ids[^\\n]*${ids[0]}`));
      const diagnostic = log().split('\n').find((line) => line.includes('signal drain deadline:')) ?? '';
      assert.match(diagnostic, new RegExp(`event:${ids[1]}(?:[,; ]|$)`),
        'the second submission is already in flight and may be pasted again; name its ID too');
      assert.doesNotMatch(diagnostic, new RegExp(`event:${ids[2]}(?:[,; ]|$)`),
        'the third submission has not started and must not be reported as submitted');
      assert.ok(Number(seen) < ids[0]);
      assert.equal(first.exitCode, 1);
      assert.equal(seatLockHolder(`${base}.pid`), 0);
      assert.doesNotMatch(log() + JSON.stringify(faults), /Synthetic first raw|Synthetic second raw|Synthetic wrapped/);
    }
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) {
      child.kill(); await new Promise((ok) => child.once('exit', ok));
    }
    await sql.end();
    for (const ext of ['pid', 'log', 'held', 'receipt', 'refused', 'restart']) rmSync(`${base}.${ext}`, { force: true });
    rmSync(bridgeFiles(key).info, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});
