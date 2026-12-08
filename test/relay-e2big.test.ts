// #6667: the real relay and Codex adapter with a fake herdr that fails as Linux does on a text argument over 128 KB
// (spawn E2BIG). Four Codex seats got nothing for hours: one read of ~500 messages failed on every try, forever.
import { freshDb, TEST_URL } from './helpers.ts';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bridgeFiles, seatKey } from '../cli/bridge.ts';
import { readFaults } from '../kit/fault-line.mjs';
import { PROMPT_MAX_BYTES } from '../cli/agents/herdr-prompt.ts';
import { apiBoardFor } from './api-board.ts';

let worker: Awaited<ReturnType<typeof apiBoardFor>> | undefined;
after(async () => { await worker?.close(); });

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean | Promise<boolean>, ms = 20_000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (await check()) return true;
  return false;
}

function seatRun(name: string, api: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'cb-relay-e2big-'));
  const pane = `codex-${name}-${process.pid}`, key = seatKey('testbox', pane);
  const logFile = join(tmpdir(), `cb-relay-${key}.log`), mode = join(dir, 'mode'), callsFile = join(dir, 'calls');
  const env: Record<string, string | undefined> = { ...process.env, CB_DATABASE_URL: TEST_URL, CB_BOARD_URL: '', CB_MACHINE: 'testbox',
    HERDR_PANE_ID: pane, CB_AGENT: 'codex', CB_MCP_GATE_OK: 'codex', CB_ACTOR: '', CLAUDE_CODE_MESSAGING_SOCKET: '', CLAUDE_CODE_MESSAGING_TOKEN: '',
    CB_FAULTS_HOME: join(dir, 'faults'), CB_FAULTS_OFF: '', CB_TEST_CODEX_MODE: mode, CB_TEST_CODEX_CALLS: callsFile,
    NODE_OPTIONS: `--import ${pathToFileURL(resolve('test/fixtures/codex-herdr.mjs')).href}` };
  let relay: ReturnType<typeof spawn> | undefined;
  return {
    pane, env, mode, api,
    calls: (): { ok: boolean; bytes: number; text: string }[] =>
      existsSync(callsFile) ? readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean).map((x) => JSON.parse(x)) : [],
    log: () => existsSync(logFile) ? readFileSync(logFile, 'utf8') : '',
    faults: () => readFaults(Date.now() - 120_000, env as NodeJS.ProcessEnv),
    async start(sql: any) {
      if (api) {
        worker ??= await apiBoardFor();
        const [{ key: token }] = await sql`select cb.key_issue('testbox', 'machine') as key`;
        Object.assign(env, worker.env(token, dir, 'machine'));
      }
      await sql`select cb.ensure_project('demo')`;
      await sql`select cb.iam('testbox', ${pane}, 'W1@testbox', 'demo', 'builder', null, null, null, 'codex')`;
      relay = spawn(process.execPath, ['cli/relay.ts', '--child', '--agent', 'codex'], { env, stdio: 'ignore' });
      assert.ok(await until(() => existsSync(bridgeFiles(key).info)), 'relay ready: ' + this.log());
      return relay;
    },
    async stop() {
      if (relay && relay.exitCode === null) { relay.kill(); await new Promise((r) => relay!.once('exit', r)); }
      for (const ext of ['pid', 'log', 'held', 'refused', 'receipt']) rmSync(join(tmpdir(), `cb-relay-${key}.${ext}`), { force: true });
      rmSync(bridgeFiles(key).info, { force: true });
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('#6667: a read of 300 messages (~190 KB) reaches a Codex seat in parts under the cap, in order, all marked read', { timeout: 90_000 }, async () => {
  const sql = await freshDb();
  const s = seatRun('big', false);
  try {
    writeFileSync(s.mode, 'ok');
    await s.start(sql);
    const ids: number[] = await sql.begin(async (tx: any) => {
      const out: number[] = [];
      for (let k = 0; k < 300; k++)
        out.push(Number((await tx`select cb.tell('W1@testbox', ${`synthetic note ${k}: ${'z'.repeat(600)}`}, 'W2@testbox') as id`)[0].id));
      // a direct question is delivered at once, and the held notes with it (cli/notice-hold.ts)
      out.push(Number((await tx`select cb.tell('W1@testbox', 'Synthetic last line: can you act?', 'W2@testbox') as id`)[0].id));
      return out;
    });
    const seen = async () => Number((await sql`select broadcast_seen from cb.sessions where pane = ${s.pane}`)[0]?.broadcast_seen ?? 0);
    assert.ok(await until(async () => await seen() >= ids.at(-1)!, 60_000), s.log());
    const calls = s.calls();
    assert.ok(calls.every((c) => c.ok), 'no E2BIG');
    assert.ok(calls.length > 10, `${calls.length} parts`);
    for (const c of calls) assert.ok(c.bytes <= PROMPT_MAX_BYTES + 1, `${c.bytes} bytes`);
    const all = calls.map((c) => c.text).join('\n');
    let at = -1;
    for (let k = 0; k < 300; k++) {
      const next = all.indexOf(`synthetic note ${k}: `, at + 1);
      assert.ok(next > at, `note ${k} delivered after note ${k - 1}`);
      at = next;
    }
    assert.doesNotMatch(s.log(), /E2BIG|check failed/);
    // #6687: read in batches of INBOX_MAX_LINES, one after another, none held back for the 120 s settle window
    const pushed = [...s.log().matchAll(/pushed .*?(\d+) messages/g)].map((x) => Number(x[1]));
    assert.deepEqual(pushed, [50, 50, 50, 50, 50, 50, 1], s.log());
  } finally {
    await s.stop();
    await sql.end();
  }
});

test('#6667: an undeliverable push is said once, not tried again until the lines change, and cb sessions shows the seat stuck until one goes through', { timeout: 120_000 }, async () => {
  const sql = await freshDb();
  const s = seatRun('stuck', true);
  const stuck = async () => ((await sql`select cb.sessions_overview('demo') as o`)[0].o as any[]).find((r) => r.actor === 'W1@testbox')?.stuck ?? null;
  try {
    writeFileSync(s.mode, 'e2big');
    const relay = await s.start(sql);
    await sql`select cb.tell('W1@testbox', 'Synthetic first line: are you there?', 'W2@testbox')`;
    assert.ok(await until(async () => /^delivery/.test(String(await stuck()))), s.log());
    assert.match(String(await stuck()), /E2BIG/);
    assert.equal(s.calls().length, 1);
    assert.match(s.log(), /delivery can never succeed: .*E2BIG.*not tried again until they change/);
    assert.doesNotMatch(s.log(), /Synthetic first line/);
    const fault = s.faults().find((f: any) => f.code === 'DELIVERY_UNDELIVERABLE');
    assert.ok(fault, JSON.stringify(s.faults()));
    // the 30 s poll reads the same lines again: they are not tried again, and nothing more is logged
    await wait(33_000);
    assert.equal(s.calls().length, 1, 'the same lines are not tried again');
    assert.equal(s.log().match(/delivery can never succeed/g)?.length, 1);
    assert.equal(relay.exitCode, null);
    // new lines change the push: tried once more, and through it goes; the board no longer shows the seat stuck
    writeFileSync(s.mode, 'ok');
    const [{ id }] = await sql`select cb.tell('W1@testbox', 'Synthetic second line', 'W2@testbox') as id`;
    const seen = async () => Number((await sql`select broadcast_seen from cb.sessions where pane = ${s.pane}`)[0]?.broadcast_seen ?? 0);
    assert.ok(await until(async () => await seen() >= Number(id)), s.log());
    const last = s.calls().at(-1)!;
    assert.ok(last.ok && last.text.includes('Synthetic first line') && last.text.includes('Synthetic second line'));
    assert.ok(await until(async () => (await stuck()) === null), String(await stuck()));
  } finally {
    await s.stop();
    await sql.end();
  }
});

test('#6687: with the cursor mark rejected, a backlog of several batches still goes once each, in order, without re-reading the same batch', { timeout: 120_000 }, async () => {
  const sql = await freshDb();
  const s = seatRun('floor', false);
  try {
    writeFileSync(s.mode, 'ok');
    await sql`create or replace function public.relay_reject_cursor() returns trigger language plpgsql as $$
      begin raise exception 'Synthetic cursor failure'; end $$`;
    await s.start(sql);
    await sql`create trigger relay_reject_cursor before update on cb.sessions for each row
      when (new.broadcast_seen > old.broadcast_seen) execute function public.relay_reject_cursor()`;
    const ids: number[] = await sql.begin(async (tx: any) => {
      const out: number[] = [];
      for (let k = 0; k < 120; k++) out.push(Number((await tx`select cb.tell('W1@testbox', ${`synthetic line ${k}`}, 'W2@testbox') as id`)[0].id));
      out.push(Number((await tx`select cb.tell('W1@testbox', 'Synthetic last line: can you act?', 'W2@testbox') as id`)[0].id));
      return out;
    });
    const pushed = () => [...s.log().matchAll(/pushed .*?(\d+) messages/g)].map((x) => Number(x[1]));
    assert.ok(await until(() => pushed().reduce((a, b) => a + b, 0) >= ids.length, 30_000), s.log());
    await wait(3000); // the mark's retries read again: nothing already pasted goes a second time
    assert.deepEqual(pushed(), [50, 50, 21], s.log());
    const all = s.calls().map((c) => c.text).join('\n');
    let at = -1;
    for (let k = 0; k < 120; k++) {
      const next = all.indexOf(`synthetic line ${k}\n`, at + 1) >= 0 ? all.indexOf(`synthetic line ${k}`, at + 1) : -1;
      assert.ok(next > at, `line ${k} once, after line ${k - 1}`);
      at = next;
      assert.equal(all.split(`synthetic line ${k}\n`).length, 2, `line ${k} once`);
    }
    // the mark goes through once the board takes it
    await sql`drop trigger relay_reject_cursor on cb.sessions`;
    const seen = async () => Number((await sql`select broadcast_seen from cb.sessions where pane = ${s.pane}`)[0]?.broadcast_seen ?? 0);
    assert.ok(await until(async () => await seen() >= ids.at(-1)!, 45_000), s.log());
  } finally {
    await sql`drop trigger if exists relay_reject_cursor on cb.sessions`;
    await s.stop();
    await sql.end();
  }
});
