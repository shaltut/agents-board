// #6177: a codex typed by hand in a seat's pane is listed by herdr with no name. A relay started by hand for it used the
// name an earlier relay kept (gone from herdr), read "agent not alive" and left when the start grace ended (3 minutes).
// It now names the agent (herdr agent rename) after the seat and stays. Fake herdr (test/fixtures/unnamed-herdr.mjs).
import { freshDb, TEST_URL } from './helpers.ts';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bridgeFiles, seatKey, seatLockHolder } from '../cli/bridge.ts';
import { readWhere, whereFile, writeWhere } from '../cli/pane-follow.ts';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean | Promise<boolean>, ms = 30_000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(200)) if (await check()) return true;
  return false;
}
const relays: ReturnType<typeof spawn>[] = [];
const files: string[] = [];
let sql: Awaited<ReturnType<typeof freshDb>> | undefined;
after(async () => {
  for (const r of relays) if (r.exitCode === null) r.kill();
  await wait(500);
  for (const f of files) rmSync(f, { force: true, recursive: true });
  await sql?.end();
});

// kept: the name the seat's earlier relay left in its .where file (that agent is gone). None: the relay reads the pane's binding
// from the board and names the agent as squad-up would (review of PR 406: no heartbeat has told it the seat's name yet).
const CASES: [string, string | null, string][] = [['with the name an earlier relay kept', 'w3', 'w3'], ['with no name kept: after the seat, as squad-up names it', null, 'w3-testbox']];
for (const [what, kept, expected] of CASES) test(`#6177: a relay started by hand for an unnamed codex agent names it and stays up, ${what}`, { timeout: 120_000 }, async () => {
  sql ??= await freshDb();
  const dir = mkdtempSync(join(tmpdir(), 'cb-unnamed-')); files.push(dir);
  const pane = `un-${kept ?? 'x'}-${process.pid}`, key = seatKey('testbox', pane);
  const paneFile = join(dir, 'pane'), nameFile = join(dir, 'name'), calls = join(dir, 'calls');
  files.push(...['pid', 'log', 'held', 'refused', 'receipt', 'restart'].map((e) => join(tmpdir(), `cb-relay-${key}.${e}`)), whereFile('testbox', pane), bridgeFiles(key).info);
  const log = join(tmpdir(), `cb-relay-${key}.log`), lock = join(tmpdir(), `cb-relay-${key}.pid`);
  writeFileSync(paneFile, pane); // the agent is in the pane, with no herdr name
  if (kept) writeWhere('testbox', pane, { name: kept }); // what the seat's earlier relay kept: that agent is gone
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.iam('testbox', ${pane}, 'W3@testbox', 'demo', 'builder', null, null, null, 'codex')`;
  const relay = spawn(process.execPath, ['cli/relay.ts', '--child', '--pane', pane, '--agent', 'codex'], { stdio: 'ignore',
    env: { ...process.env, CB_DATABASE_URL: TEST_URL, CB_BOARD_URL: '', CB_MACHINE: 'testbox', CB_AGENT: 'codex', CB_MCP_GATE_OK: 'codex', CB_ACTOR: '',
      CLAUDE_CODE_MESSAGING_SOCKET: '', CLAUDE_CODE_MESSAGING_TOKEN: '', CB_FAULTS_HOME: join(dir, 'faults'),
      CB_RELAY_START_GRACE_MS: '3000', CB_RELAY_SETTLE_MS: '0', CB_TEST_PANE_FILE: paneFile, CB_TEST_NAME_FILE: nameFile, CB_TEST_CALLS: calls,
      NODE_OPTIONS: `--import ${pathToFileURL(resolve('test/fixtures/unnamed-herdr.mjs')).href}` } });
  relays.push(relay);
  const logText = () => existsSync(log) ? readFileSync(log, 'utf8') : '';
  assert.ok(await until(() => existsSync(nameFile)), `the relay names the agent: ${logText()}`);
  assert.equal(readFileSync(nameFile, 'utf8'), expected);
  assert.equal(readWhere('testbox', pane).name, expected);
  // past the start grace and two dead readings (3 s + 2 x 2 s, with room): the old relay was gone by now
  await wait(12_000);
  assert.equal(relay.exitCode, null, `the relay stays up: ${logText()}`);
  assert.ok(seatLockHolder(lock) > 0, 'and holds the seat');
  assert.doesNotMatch(logText(), /agent not alive|agent gone/);
  // and a line reaches the agent by that name
  const [{ id }] = await sql`select cb.tell('W3@testbox', 'Synthetic line for the renamed agent', 'W2@testbox') as id`;
  const seen = async () => Number((await sql!`select broadcast_seen from cb.sessions where pane = ${pane}`)[0]?.broadcast_seen ?? 0);
  assert.ok(await until(async () => await seen() >= id), logText());
  const prompts = readFileSync(calls, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((a) => a[1] === 'prompt');
  assert.ok(prompts.some((p) => p[2] === expected && /Synthetic line for the renamed agent/.test(p[3])), 'delivered by the new name');
});
