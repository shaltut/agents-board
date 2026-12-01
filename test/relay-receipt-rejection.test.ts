// PR336 review: rejected SQL marks and unavailable receipt storage must not cut off later lines.
// The real relay/board run here; every herdr call and detached restart is intercepted.
import { freshDb, TEST_URL } from './helpers.ts';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bridgeFiles, seatKey, seatLockHolder } from '../cli/bridge.ts';
import { readFaults } from '../kit/fault-line.mjs';
import { apiBoardFor } from './api-board.ts';

let worker: Awaited<ReturnType<typeof apiBoardFor>> | undefined;
after(async () => { await worker?.close(); });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean | Promise<boolean>, ms = 12_000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (await check()) return true;
  return false;
}

for (const api of [false, true]) for (const scenario of [...(api ? ['unsaved-cursor'] : []), 'cursor-event', 'hold', 'cursor', 'changed', 'inherited', 'unwritable'])
test(`#5190 review: ${api ? 'API' : 'DB'} ${scenario} receipt keeps later deliveries flowing without another paste`,
  { timeout: 65_000 }, async () => {
  const sql = await freshDb();
  const dir = mkdtempSync(join(tmpdir(), 'cb-receipt-rejected-'));
  const pane = `pi-rejected-${scenario}-${api}-${process.pid}`, key = seatKey('testbox', pane);
  const base = join(tmpdir(), `cb-relay-${key}`), receipt = `${base}.receipt`;
  const callsFile = join(dir, 'calls'), mode = join(dir, 'mode');
  const change = join(dir, 'change'), relaunched = join(dir, 'relaunch');
  const env = { ...process.env, CB_DATABASE_URL: TEST_URL, CB_BOARD_URL: '', CB_MACHINE: 'testbox', HERDR_PANE_ID: pane,
    CB_AGENT: 'pi', CB_ACTOR: '', CLAUDE_CODE_MESSAGING_SOCKET: '', CLAUDE_CODE_MESSAGING_TOKEN: '', CB_RELAY_SETTLE_MS: '0',
    CB_FAULTS_HOME: join(dir, 'faults'), CB_FAULTS_OFF: '', CB_TEST_PI_MODE: mode, CB_TEST_PI_CALLS: callsFile,
    CB_TEST_RELAY_CHANGE: change, CB_TEST_RELAY_RELAUNCH: relaunched,
    NODE_OPTIONS: `--import ${pathToFileURL(resolve('test/fixtures/pi-restart.mjs')).href}` };
  const relays: ReturnType<typeof spawn>[] = [];
  const start = (delay = '0') => {
    const p = spawn(process.execPath, ['cli/relay.ts', '--child', '--agent', 'pi'],
      { env: { ...env, CB_TEST_PI_DELAY_MS: delay }, stdio: 'ignore' });
    relays.push(p); return p;
  };
  const calls = (): string[][] => existsSync(callsFile)
    ? readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean).map((s) => JSON.parse(s)) : [];
  const log = () => existsSync(`${base}.log`) ? readFileSync(`${base}.log`, 'utf8') : '';
  const ready = (pid: number) => seatLockHolder(`${base}.pid`) === pid && existsSync(bridgeFiles(key).info)
    && JSON.parse(readFileSync(bridgeFiles(key).info, 'utf8')).pid === pid;
  try {
    await sql`select cb.ensure_project('demo')`;
    await sql`select cb.iam('testbox', ${pane}, 'W1@testbox', 'demo', 'reviewer', null, null, null, 'pi')`;
    if (api) {
      worker ??= await apiBoardFor();
      const [{ key: token }] = await sql`select cb.key_issue('testbox', 'machine') as key`;
      Object.assign(env, worker.env(token, dir, 'machine'));
    }
    writeFileSync(mode, 'ok');
    if (scenario.includes('cursor') || scenario === 'hold') {
      await sql`create or replace function public.relay_reject_cursor() returns trigger language plpgsql as $$
        begin raise exception 'Synthetic private cursor failure'; end $$`;
      if (scenario.includes('cursor')) await sql`create trigger relay_reject_cursor before update on cb.sessions for each row
          when (new.broadcast_seen > old.broadcast_seen) execute function public.relay_reject_cursor()`;
      else await sql`create trigger relay_reject_cursor before update on cb.sessions for each row
          when (new.hold_from is null and old.hold_from is not null) execute function public.relay_reject_cursor()`;
      const first = start();
      assert.ok(await until(() => ready(first.pid!)), log());
      if (scenario === 'unsaved-cursor') mkdirSync(receipt);
      let task: number | undefined;
      if (scenario.includes('cursor')) await sql`select cb.tell('W1@testbox', 'Synthetic stuck cursor line?', 'W2@testbox')`;
      else await sql.begin(async (tx: any) => {
        await tx`select cb.relay_hold('testbox', ${pane}, 0)`;
        const [{ id }] = await tx`select cb.task_add(project => 'demo', title => 'Synthetic held card',
          assignee => 'W1@testbox', status => 'in_progress', actor => 'W2@testbox') as id`;
        task = Number(id);
        await tx`select cb.log('demo', 'Synthetic stuck cursor line?', ${String(task)}, actor => 'W2@testbox')`;
      });
      assert.ok(await until(() => calls().length === 1), log());
      if (scenario === 'unsaved-cursor') {
        const before = worker!.seen.filter((fn) => fn === 'session_binding').length;
        writeFileSync(change, 'changed');
        await wait(4500);
        assert.ok(worker!.seen.filter((fn) => fn === 'session_binding').length - before < 20,
          'an unsaved SQL receipt must not spin the completion-triggered restart watchdog');
        assert.equal(existsSync(relaunched), false, 'cannot hand off without confirmed marks or a saved receipt');
      }
      if (scenario === 'cursor-event') await sql`select cb.task_add(project => 'demo', title => 'Synthetic second cursor line?',
        assignee => 'W1@testbox', status => 'in_progress', actor => 'W2@testbox')`;
      else if (scenario.includes('cursor')) await sql`select cb.tell('W1@testbox', 'Synthetic second cursor line?', 'W2@testbox')`;
      else await sql`select cb.log('demo', 'Synthetic second cursor line?', ${String(task)}, actor => 'W2@testbox')`;
      assert.ok(await until(() => calls().length === 2), 'permanent cursor SQL rejection must not block a later line');
      assert.match(calls()[1]![3]!, /Synthetic second cursor line/);
      assert.doesNotMatch(calls()[1]![3]!, /Synthetic stuck cursor line/);
      if (scenario === 'unsaved-cursor') rmSync(receipt, { recursive: true, force: true });
      writeFileSync(change, 'changed');
      assert.ok(await until(() => existsSync(relaunched) && first.exitCode !== null), log());
      assert.ok(existsSync(receipt), 'pending cursor receipt persists through handoff');
      assert.doesNotMatch(readFileSync(receipt, 'utf8'), /Synthetic|private cursor|token|socket/);
      const replacement = start();
      assert.ok(await until(() => ready(replacement.pid!)), log());
      await wait(2200);
      assert.equal(calls().length, 2, 'replacement skips both already pasted IDs while the cursor still fails');
    } else if (scenario === 'inherited') {
      // The previous relay already pasted this message. Its obsolete question mark must not prevent the cursor mark.
      const [{ id }] = await sql`select cb.tell('W1@testbox', 'Synthetic already pasted receipt line?', 'W2@testbox') as id`;
      writeFileSync(receipt, JSON.stringify({ key, at: Date.now(),
        scope: { machine: 'testbox', pane, actor: 'W1@testbox', project: 'demo' }, marks: [
          { fn: 'answer_delivered', args: { id: 999999999, delivered_to: 'W1@testbox', actor: 'relay' } },
          { fn: 'broadcast_seen', args: { machine: 'testbox', pane, upto: Number(id) } },
        ] }), { mode: 0o600 });
      const replacement = start();
      assert.ok(await until(() => ready(replacement.pid!)), log());
      assert.ok(await until(() => !existsSync(receipt)), 'obsolete inherited mark is discarded; later cursor still commits');
      assert.equal(calls().length, 0, 'replacement never pastes the previously submitted message');
    } else {
      const first = start('3000');
      assert.ok(await until(() => ready(first.pid!)), log());
      if (scenario === 'changed') {
        const [{ q }] = await sql`select cb.ask(project => 'demo', body => 'Synthetic private question?',
          reply_to => ${sql.json({ machine: 'testbox', pane })}, actor => 'W1@testbox') as q`;
        await sql`select cb.answer(${String(q)}, 'Synthetic private answer')`;
        assert.ok(await until(() => calls().length === 1), log());
        await sql`delete from cb.questions where id = ${q}`;
        assert.ok(await until(() => !existsSync(receipt) && /P0001/.test(log())), 'rejected post-paste mark is logged and dropped');
      } else {
        // Created only after startup: the filesystem failure occurs between the paste and its first mark.
        mkdirSync(receipt);
        const [{ id }] = await sql`select cb.tell('W1@testbox', 'Synthetic unavailable storage line?', 'W2@testbox') as id`;
        assert.ok(await until(() => calls().length === 1), log());
        writeFileSync(change, 'changed');
        assert.ok(await until(async () => (await sql`select broadcast_seen from cb.sessions where pane = ${pane}`)[0].broadcast_seen >= id),
          'receipt save failure must not prevent even the first mark attempt');
        assert.ok(await until(() => existsSync(relaunched) && first.exitCode !== null), log());
        assert.equal(calls().length, 1, 'confirmed marks permit handoff without a second paste');
        const replacement = start();
        assert.ok(await until(() => ready(replacement.pid!)), 'unusable receipt path must not break replacement startup');
      }
    }
    const before = calls().length;
    await sql`select cb.tell('W1@testbox', 'Synthetic later receipt recovery line?', 'W2@testbox')`;
    assert.ok(await until(() => calls().length === before + 1), log());
    assert.match(calls().at(-1)![3]!, /Synthetic later receipt recovery line/);
    assert.doesNotMatch(calls().at(-1)![3]!, /already pasted|unavailable storage|private question|private answer|stuck cursor|second cursor/);
    const faults = readFaults(Date.now() - 120_000, env) as { code: string }[];
    assert.ok(faults.length >= 1, 'rejected marks or unavailable storage remain visible to the lead');
    if (scenario !== 'unwritable') {
      assert.equal((log().match(/P0001/g) ?? []).length, 1, 'the SQL rejection is logged once, with its code');
      assert.ok(faults.some((f) => f.code === 'P0001'));
    }
    assert.doesNotMatch(log(), /question Q\d+ not found|Synthetic private|Synthetic already pasted|Synthetic unavailable storage|Synthetic later receipt|Synthetic stuck cursor|Synthetic second cursor/);
  } finally {
    for (const p of relays) if (p.exitCode === null && p.signalCode === null) {
      p.kill(); await new Promise((r) => p.once('exit', r));
    }
    await sql`drop trigger if exists relay_reject_cursor on cb.sessions`;
    await sql`drop function if exists public.relay_reject_cursor()`;
    await sql.end();
    for (const ext of ['pid', 'log', 'held', 'refused']) rmSync(`${base}.${ext}`, { force: true });
    rmSync(receipt, { recursive: true, force: true });
    rmSync(bridgeFiles(key).info, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});
