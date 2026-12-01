// #5310: an unsaved receipt keeps cleanup alive, but must not authorize a new submission after a stop signal.
import { freshDb } from './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bridgeFiles, seatKey, seatLockHolder } from '../cli/bridge.ts';
import { readReceipt } from '../cli/relay-receipt.ts';
import { apiBoardFor } from './api-board.ts';

const wait = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
async function until(check: () => boolean | Promise<boolean>, ms = 20_000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (await check()) return true;
  return false;
}

test('#5310: an unsaved receipt permits mark repair, never a later submission after stopping', { timeout: 80_000 }, async () => {
  const sql = await freshDb(), worker = await apiBoardFor();
  const dir = mkdtempSync(join(tmpdir(), 'cb-signal-guard-'));
  const pane = `pi-signal-guard-${process.pid}`, key = seatKey('testbox', pane);
  const base = join(tmpdir(), `cb-relay-${key}`), action = join(dir, 'action'), callsFile = join(dir, 'calls');
  const [{ key: token }] = await sql`select cb.key_issue('testbox', 'machine') as key`;
  const env = { ...process.env, ...worker.env(token, dir, 'machine'), CB_MACHINE: 'testbox', HERDR_PANE_ID: pane,
    CB_AGENT: 'pi', CB_ACTOR: '', CLAUDE_CODE_MESSAGING_SOCKET: '', CLAUDE_CODE_MESSAGING_TOKEN: '', CB_RELAY_SETTLE_MS: '0',
    CB_FAULTS_HOME: join(dir, 'faults'), CB_TEST_STOP_ACTION: action, CB_TEST_CHECK_ACK: join(dir, 'checked'),
    CB_TEST_PI_MODE: join(dir, 'mode'), CB_TEST_PI_CALLS: callsFile, CB_TEST_RELAY_RELAUNCH: join(dir, 'relaunch'),
    NODE_OPTIONS: `--import ${pathToFileURL(resolve('test/fixtures/pi-shutdown.mjs')).href}` };
  const children: ReturnType<typeof spawn>[] = [];
  const start = (delay: string) => {
    const child = spawn(process.execPath, ['cli/relay.ts', '--child', '--agent', 'pi'], {
      env: { ...env, CB_TEST_PI_DELAY_MS: delay }, stdio: 'ignore', windowsHide: true,
    });
    children.push(child); return child;
  };
  const calls = (): string[][] => existsSync(callsFile)
    ? readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  const log = () => existsSync(`${base}.log`) ? readFileSync(`${base}.log`, 'utf8') : '';
  const ready = (pid: number) => seatLockHolder(`${base}.pid`) === pid && existsSync(bridgeFiles(key).info)
    && JSON.parse(readFileSync(bridgeFiles(key).info, 'utf8')).pid === pid;
  let request: ReturnType<typeof worker.holdRequest> | undefined;
  let reply: ReturnType<typeof worker.holdReply> | undefined;
  const restoreStorage = async () => {
    await sql`drop trigger if exists signal_guard_reject_cursor on cb.sessions`;
    await sql`drop function if exists public.signal_guard_reject_cursor()`;
    rmSync(`${base}.receipt`, { recursive: true, force: true });
  };
  try {
    await sql`select cb.ensure_project('demo')`;
    await sql`select cb.iam('testbox', ${pane}, 'W1@testbox', 'demo', 'reviewer', null, null, null, 'pi')`;
    await sql`create function public.signal_guard_reject_cursor() returns trigger language plpgsql as $$
      begin raise exception 'Synthetic unavailable cursor fixture'; end $$`;
    await sql`create trigger signal_guard_reject_cursor before update on cb.sessions for each row
      when (new.broadcast_seen > old.broadcast_seen) execute function public.signal_guard_reject_cursor()`;
    writeFileSync(env.CB_TEST_PI_MODE, 'ok');
    const first = start('3000');
    assert.ok(await until(() => ready(first.pid!)), log());
    mkdirSync(`${base}.receipt`);
    const [{ id: firstId }] = await sql`select cb.tell('W1@testbox', 'Synthetic first guarded line?', 'W2@testbox') as id`;
    assert.ok(await until(() => calls().length === 1 && log().includes('P0001')), 'first paste finished, storage and mark are unavailable');
    request = worker.holdRequest('inbox_ping');
    const [{ id: laterId }] = await sql`select cb.tell('W1@testbox', 'Synthetic later guarded line?', 'W2@testbox') as id`;
    writeFileSync(action, 'check');
    assert.ok(await until(request.waiting), 'later read is held before SQL');
    reply = worker.holdReply('inbox_ping');
    request.release();
    assert.ok(await until(reply.waiting), 'later line is in the reply, which has not reached the relay');
    writeFileSync(action, 'SIGTERM');
    assert.ok(await until(() => log().includes('stopped by SIGTERM')), log());
    reply.release();
    assert.ok(await until(() => calls().length > 1 || log().includes('check stopped:')), 'pending read settled after the signal');
    assert.equal(calls().length, 1, 'mark repair may keep the relay alive, but only its replacement may start the later paste');
    await restoreStorage();
    assert.ok(await until(() => first.exitCode !== null || first.signalCode !== null), log());
    const [{ seen }] = await sql`select broadcast_seen as seen from cb.sessions where pane = ${pane}`;
    const saved = readReceipt(`${base}.receipt`, key).receipt;
    const savedFirst = saved?.marks.some((mark) => mark.fn === 'broadcast_seen'
      && Number(mark.args.upto) >= Number(firstId) && Number(mark.args.upto) < Number(laterId));
    assert.ok(Number(seen) >= Number(firstId) || savedFirst, 'first submission has confirmed marks or a durable receipt');
    assert.ok(Number(seen) < Number(laterId), 'the later submission remains unread until replacement');
    assert.equal(first.exitCode, 0);
    const replacement = start('0');
    assert.ok(await until(() => ready(replacement.pid!)), log());
    assert.ok(await until(async () => (await sql`select broadcast_seen from cb.sessions where pane = ${pane}`)[0].broadcast_seen >= laterId), log());
    assert.equal(calls().length, 2, 'replacement submits the later line once');
    assert.match(calls()[1][3], /Synthetic later guarded line/);
    assert.doesNotMatch(calls()[1][3], /Synthetic first guarded line/);
    assert.doesNotMatch(log(), /Synthetic first guarded|Synthetic later guarded|Synthetic unavailable cursor/);
  } finally {
    request?.release(); reply?.release();
    await restoreStorage();
    for (const child of children) if (child.exitCode === null && child.signalCode === null) {
      child.kill(); await new Promise((ok) => child.once('exit', ok));
    }
    await worker.close(); await sql.end();
    for (const ext of ['pid', 'log', 'held', 'receipt', 'refused', 'restart']) rmSync(`${base}.${ext}`, { force: true });
    rmSync(bridgeFiles(key).info, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});
