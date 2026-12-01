// #5190: actual relay checks/marks/watchdog; the imported fixture intercepts all herdr and detached relaunches.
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

for (const what of ['watchdog', 'quiesce', 'mark-retry']) test(`#5190: ${what === 'watchdog'
  ? 'the watchdog continues liveness checks during a restart drain'
  : what === 'quiesce' ? 'a deferred restart stays quiescent between ticks and hands later lines to its replacement'
  : 'an unknown delivery-mark reply retries only that mark before handing over'}`, { timeout: 60_000 }, async () => {
  const sql = await freshDb();
  worker ??= await apiBoardFor();
  const dir = mkdtempSync(join(tmpdir(), 'cb-relay-lifecycle-'));
  const pane = `pi-${what}-${process.pid}`, key = seatKey('testbox', pane);
  const lock = join(tmpdir(), `cb-relay-${key}.pid`), logFile = join(tmpdir(), `cb-relay-${key}.log`);
  const callsFile = join(dir, 'calls'), gets = join(dir, 'gets'), change = join(dir, 'change'), relaunched = join(dir, 'relaunch');
  const mode = join(dir, 'mode'), pause = join(dir, 'pause'), checkNow = join(dir, 'check'), checked = join(dir, 'checked');
  const [{ key: token }] = await sql`select cb.key_issue('testbox', 'machine') as key`;
  const env = { ...process.env, ...worker.env(token, dir, 'machine'), CB_MACHINE: 'testbox', HERDR_PANE_ID: pane,
    CB_AGENT: 'pi', CB_ACTOR: '', CLAUDE_CODE_MESSAGING_SOCKET: '', CLAUDE_CODE_MESSAGING_TOKEN: '', CB_RELAY_SETTLE_MS: '0',
    CB_FAULTS_HOME: join(dir, 'faults'), CB_TEST_PI_MODE: mode, CB_TEST_PI_CALLS: callsFile,
    CB_TEST_PI_GETS: gets, CB_TEST_RELAY_CHANGE: change, CB_TEST_RELAY_RELAUNCH: relaunched, CB_TEST_WATCHDOG_PAUSE: pause,
    CB_TEST_CHECK_NOW: checkNow, CB_TEST_CHECK_ACK: checked,
    NODE_OPTIONS: `--import ${pathToFileURL(resolve('test/fixtures/pi-restart.mjs')).href}` };
  const relays: ReturnType<typeof spawn>[] = [];
  const start = (delay: string) => {
    const p = spawn(process.execPath, ['cli/relay.ts', '--child', '--agent', 'pi'], { env: { ...env, CB_TEST_PI_DELAY_MS: delay }, stdio: 'ignore' });
    relays.push(p); return p;
  };
  const lines = (file: string) => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : [];
  const calls = () => lines(callsFile).map((x) => JSON.parse(x));
  const log = () => existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
  const ready = (pid: number) => seatLockHolder(lock) === pid && existsSync(bridgeFiles(key).info)
    && JSON.parse(readFileSync(bridgeFiles(key).info, 'utf8')).pid === pid;
  const held = what === 'mark-retry' ? undefined : worker.holdRequest('broadcast_seen');
  const beforeMarks = worker.seen.filter((fn) => fn === 'broadcast_seen').length;
  let lost = false;
  if (!held) worker.loseReply((fn) => fn === 'broadcast_seen' && !lost && (lost = true));
  try {
    await sql`select cb.ensure_project('demo')`;
    await sql`select cb.iam('testbox', ${pane}, 'W1@testbox', 'demo', 'reviewer', null, null, null, 'pi')`;
    writeFileSync(mode, 'stalled');
    const first = start('10000');
    assert.ok(await until(() => ready(first.pid!)), log());
    const [{ id }] = await sql`select cb.tell('W1@testbox', 'Synthetic first lifecycle line?', 'W2@testbox') as id`;
    assert.ok(await until(() => calls().length === 1), log());
    writeFileSync(change, 'changed');
    if (held) assert.ok(await until(held.waiting), 'delivery mark pending');
    if (what === 'watchdog') {
      const before = lines(gets).length;
      await wait(6000);
      assert.ok(lines(gets).length >= before + 2, 'liveness is checked every two seconds while the drain waits');
    } else if (what === 'quiesce') {
      assert.ok(await until(() => /restart deferred/.test(log()), 25_000), log());
      // Isolate the between-ticks window. The completion-triggered watchdog remains callable.
      writeFileSync(pause, 'paused');
      await sql`select cb.tell('W1@testbox', 'Synthetic later lifecycle line?', 'W2@testbox')`;
      writeFileSync(checkNow, 'check'); // drive the actual periodic check callback while the old check is busy
      assert.ok(await until(() => existsSync(checked)), 'between-tick check invoked before releasing its mark');
    }
    held?.release();
    assert.ok(await until(() => existsSync(relaunched), 20_000), log());
    assert.ok(await until(() => first.exitCode !== null), 'old relay exits');
    assert.equal(calls().length, 1, 'old relay must not begin another push after restart was requested');
    if (!held) assert.equal(worker.seen.filter((fn) => fn === 'broadcast_seen').length - beforeMarks, 2,
      'unknown mark reply is retried once, without another paste or inbox read');
    const [{ seen }] = await sql`select broadcast_seen as seen from cb.sessions where pane = ${pane}`;
    assert.ok(seen >= id, 'old submission is marked before handoff');
    const second = start('0');
    assert.ok(await until(() => ready(second.pid!)), log());
    if (what === 'quiesce') {
      assert.ok(await until(() => calls().length === 2), log());
      assert.match(calls()[1][3], /Synthetic later lifecycle line/);
      assert.doesNotMatch(calls()[1][3], /Synthetic first lifecycle line/);
    }
    assert.doesNotMatch(log(), /Synthetic first lifecycle line|Synthetic later lifecycle line/);
  } finally {
    held?.release();
    worker.loseReply(() => false);
    for (const p of relays) if (p.exitCode === null && p.signalCode === null) { p.kill(); await new Promise((r) => p.once('exit', r)); }
    await sql.end();
    for (const ext of ['pid', 'log', 'held', 'refused']) rmSync(join(tmpdir(), `cb-relay-${key}.${ext}`), { force: true });
    rmSync(bridgeFiles(key).info, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});
