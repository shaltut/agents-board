// #4925 (#3222 S3 part 2a): with a board address and this machine's key, the hooks reach the board through its worker
// API; with a database address they go to the database as before. Pure: the board here is a stand-in on this machine.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { apiBoard } from '../cli/board.ts';
import { serveBridge, seatKey } from '../cli/bridge.ts';
import { hookInstall, SYNTHETIC_KEY } from './fixtures/hook-install.ts';

const MACHINE = 'testbox';
const paneOf = (n: string) => `p-hooks-api-${n}-${process.pid}`;
const results: Record<string, unknown> = { resume_for_pane: null, role_text: 'ROLE TEXT', usage_report: null };

type Seen = { url: string; auth: string; args: any };
/** A stand-in for the board's worker API. */
async function stub() {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      seen.push({ url: req.url!, auth: String(req.headers.authorization ?? ''), args: body ? JSON.parse(body).args : null });
      res.writeHead(200, { 'content-type': 'application/json', 'x-cb-proto': '1' });
      res.end(JSON.stringify({ ok: true, result: results[req.url!.split('/').at(-1)!] ?? null }));
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  after(() => { server.closeAllConnections(); server.close(); });
  return { seen, url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}` };
}

const install = await hookInstall(after);
const compact = (pane: string, env: Record<string, string>) =>
  install.run('session-start.mjs', { hook_event_name: 'SessionStart', source: 'compact' }, { CB_MACHINE: MACHINE, HERDR_PANE_ID: pane, ...env });
const contextOf = (r: { out: string }) => JSON.parse(r.out).hookSpecificOutput.additionalContext as string;

/** one turn of a synthetic transcript, and the Stop hook on it */
function stop(pane: string, session: string, env: Record<string, string>) {
  const file = join(install.root, `${session}.jsonl`);
  writeFileSync(file, JSON.stringify({ type: 'assistant', message: { id: `msg_${session}`, model: 'claude-test-1', role: 'assistant', content: [],
    usage: { input_tokens: 3, output_tokens: 40, cache_read_input_tokens: 500, cache_creation_input_tokens: 6 } } }) + '\n');
  return install.run('usage-stop.mjs', { hook_event_name: 'Stop', session_id: session, transcript_path: file }, { CB_MACHINE: MACHINE, HERDR_PANE_ID: pane, ...env });
}
const quiet = (r: { status: number | null; out: string; err: string }) => {
  assert.equal(r.status, 0, r.err);
  assert.equal(r.err, '');
  assert.ok(!`${r.out}${r.err}`.includes(SYNTHETIC_KEY), 'the key was printed');
};

test('API mode: both hooks call the board with the machine\'s key, and never the database', { timeout: 120_000 }, async () => {
  const board = await stub(), pane = paneOf('api');
  install.writeKey(board.url);
  const children = join(install.root, 'children.log');
  const env = { CB_BOARD_URL: board.url, CB_TEST_CHILD_LOG: children,
    NODE_OPTIONS: `--import ${pathToFileURL(join(import.meta.dirname, 'fixtures', 'note-children.mjs')).href}` };

  const start = await compact(pane, env);
  quiet(start);
  assert.deepEqual(board.seen.map((s) => [s.url, s.auth, s.args]), [['/w/v1/call/resume_for_pane', `Bearer ${SYNTHETIC_KEY}`, { machine: MACHINE, pane }]]);
  // the stand-in says this pane is not bound: the hint alone, so the board was heard
  assert.doesNotMatch(contextOf(start), /did not answer/);

  board.seen.length = 0;
  const usage = await stop(pane, 'syn-api-1', env);
  quiet(usage);
  assert.equal(usage.out, '');
  assert.deepEqual(board.seen.map((s) => [s.url, s.auth]), [['/w/v1/call/usage_report', `Bearer ${SYNTHETIC_KEY}`]]);
  const { machine, pane: sent, session_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens } = board.seen[0]!.args;
  assert.deepEqual([machine, sent, session_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens], [MACHINE, pane, 'syn-api-1', 3, 40, 500, 6]);
  assert.equal(install.fallbacks(), 0, 'a hook in API mode went to the database');
  assert.equal(existsSync(children) ? readFileSync(children, 'utf8') : '', '', 'a hook started a child process');
});

test('a board address with no key: each hook ends quietly, with no call and no fall back to the database', { timeout: 120_000 }, async () => {
  const board = await stub(), pane = paneOf('nokey'), before = install.fallbacks();
  const env = { CB_BOARD_URL: board.url, CB_KEY_DIR: join(install.root, 'no-keys') };
  const start = await compact(pane, env);
  quiet(start);
  assert.match(contextOf(start), /the board did not answer in time: if you hold a seat, run `cb resume`/);
  const usage = await stop(pane, 'syn-api-2', env);
  quiet(usage);
  assert.deepEqual(board.seen, []);
  assert.equal(install.fallbacks(), before);
});

test('a database address in the environment wins: the board\'s API hears nothing', { timeout: 120_000 }, async () => {
  const board = await stub(), pane = paneOf('db'), before = install.fallbacks();
  install.writeKey(board.url);
  let asked = 0;
  const database = net.createServer((sock) => { asked++; sock.destroy(); });
  await new Promise<void>((ok) => database.listen(0, '127.0.0.1', ok));
  after(() => database.close());
  const env = { CB_BOARD_URL: board.url, CB_DATABASE_URL: `postgres://cb@127.0.0.1:${(database.address() as net.AddressInfo).port}/claude_board_test_none` };
  quiet(await compact(pane, env));
  quiet(await stop(pane, 'syn-api-3', env));
  assert.ok(asked >= 2, `the database was asked ${asked} times`);
  assert.deepEqual(board.seen, []);
  assert.equal(install.fallbacks(), before);
});

test('API mode: a hook rides the seat\'s relay when it serves the same board', { timeout: 120_000 }, async () => {
  const board = await stub(), pane = paneOf('relay');
  install.writeKey(board.url);
  const served: string[] = [];
  const relayBoard = apiBoard({ url: board.url, keyFile: join(install.keys, 'machine.key'), code: 'test' });
  // the relay and the hooks name the board by the same address: the API's, in API mode
  const unbridge = await serveBridge(relayBoard, seatKey(MACHINE, pane), board.url, () => {}, { served: (fn) => served.push(fn) });
  after(async () => { await unbridge(); await relayBoard.end(); });
  const env = { CB_BOARD_URL: board.url };
  quiet(await compact(pane, env));
  quiet(await stop(pane, 'syn-api-4', env));
  assert.deepEqual(served, ['resume_for_pane', 'usage_report']);
});
