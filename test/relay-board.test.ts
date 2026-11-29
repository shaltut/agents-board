// #4927: how the seat's relay reaches the board (cli/relay-board.ts). Pure: no database, a stand-in board on 127.0.0.1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { call } from '../cli/board.ts';
import { installKey, type Transport } from '../cli/transport.ts';
import { followStream, openRelayBoard, ownSeatName, pingVouch, restartFor } from '../cli/relay-board.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const SYNTHETIC = `cbk1_0123456789_${'a'.repeat(43)}`;

test('on the worker API the relay opens no database, retries a call the board did not take, and forwards once', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-relay-board-'));
  const seen: string[] = [];
  let refuse = 1;
  const server = http.createServer((req, res) => {
    seen.push(req.url!);
    if (refuse-- > 0) return void res.writeHead(429, { 'x-cb-proto': '1' }).end(JSON.stringify({ ok: false, error: 'too many calls in flight' }));
    res.writeHead(200, { 'x-cb-proto': '1' }).end(JSON.stringify({ ok: true, result: null }));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => { server.close(); server.closeAllConnections(); rmSync(dir, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const via: Transport = { mode: 'api', url, keyFile: installKey('machine', SYNTHETIC, url, { CB_KEY_DIR: dir }) };

  const own = openRelayBoard(via, { app: 'cb-relay/test', code: 'test' });
  assert.equal(own.db, null);
  assert.equal(own.url, url, 'cb names the same address to the bridge');
  await call('answer_delivered', { id: '1', delivered_to: 'W1@boxa' }, own.board);
  assert.equal(seen.length, 2, 'refused once, then taken');

  // cb retries what it sends through the bridge itself: the relay hands the refusal back at once
  refuse = 1;
  await assert.rejects(call('answer_delivered', { id: '1' }, own.forward), (e: any) => e.code === 'CB_NOT_RUN');
  assert.equal(seen.length, 3);
});

test('the relay and its refusal reach a database only through openRelayBoard', () => {
  for (const file of ['cli/relay.ts', 'cli/relay-refusal.ts']) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /import[^;]*\b(connect|databaseUrl|postgres)\b[^;]*from/, file);
  }
});

/** apiBoard's events(), as far as followStream uses it. */
function fakeStreams() {
  const opened: { on: (c: string, d: string) => void; refused: (e: Error) => void }[] = [];
  return { opened, api: { events: (_: string[], on: any, o: any) => { opened.push({ on, refused: o.refused }); return { close() {} }; } } };
}

test('a stream that has not opened is said once; one that opened is not', async () => {
  for (const opens of [false, true]) {
    const { api, opened } = fakeStreams(), said: string[] = [], heard: string[] = [];
    followStream(api, ['cb', 'cb_bind'], (c, d) => heard.push(`${c} ${d}`), (m) => said.push(m), { quietMs: 20, againMs: 20 });
    if (opens) opened[0]!.on('listen', '');
    await sleep(60);
    // it says what to do: an address or key that does not fit shows nothing else
    assert.equal(said.filter((m) => /has not opened.*cb key check.*\/w\/v1\/events/.test(m)).length, opens ? 0 : 1, said.join('; '));
    assert.deepEqual(heard, opens ? ['listen '] : []);
  }
});

test('a refused stream is said and tried again', async () => {
  const { api, opened } = fakeStreams(), said: string[] = [];
  followStream(api, ['cb'], () => {}, (m) => said.push(m), { quietMs: 10_000, againMs: 20 }).close;
  opened[0]!.refused(new Error('the board refused this machine\'s key (401)'));
  await sleep(60);
  assert.equal(opened.length, 2);
  assert.match(said.join(), /refused the notice stream.*401/);
});

test('a closed follow opens nothing more and says nothing', async () => {
  const { api, opened } = fakeStreams(), said: string[] = [];
  const follow = followStream(api, ['cb'], () => {}, (m) => said.push(m), { quietMs: 20, againMs: 20 });
  opened[0]!.refused(new Error('401'));
  follow.close();
  said.length = 0;
  await sleep(60);
  assert.deepEqual([opened.length, said], [1, []]);
});

test('the relay restarts for new code or another way to the board, never into one that cannot be used', () => {
  const api: Transport = { mode: 'api', url: 'https://board.example.com', keyFile: 'k' };
  const none = () => { throw new Error('no machine key'); };
  assert.equal(restartFor(api, false, () => ({ ...api })), null);
  assert.deepEqual(restartFor(api, true, () => ({ ...api })), { restart: 'relay code changed' });
  assert.match((restartFor(api, false, () => ({ ...api, url: 'https://other.example.com' })) as any).restart, /way to the board changed/);
  assert.match((restartFor(api, false, () => ({ mode: 'db' })) as any).restart, /way to the board changed/);
  assert.match((restartFor({ mode: 'db' }, false, () => api) as any).restart, /way to the board changed/);
  // a board address with no key (the key file removed, or not installed yet): the new relay would exit and leave the
  // seat with none, so the running one stays, and says so when new code is waiting
  assert.equal(restartFor({ mode: 'db' }, false, none), null);
  assert.deepEqual(restartFor({ mode: 'db' }, true, none), { stay: 'no machine key' });
});

test('a binding is kept once its read and its ping are both in, whichever comes first', () => {
  const kept: string[] = [];
  const v = pingVouch<string>((read) => kept.push(read));
  v.sent(1); v.read(1, 'reply first'); assert.deepEqual(kept, []);
  v.heard(1); assert.deepEqual(kept, ['reply first']);
  v.sent(2); v.heard(2); assert.equal(kept.length, 1); // over the worker API the ping is often first
  v.read(2, 'ping first'); assert.deepEqual(kept, ['reply first', 'ping first']);
  v.heard(2); v.heard(99); assert.equal(kept.length, 2, 'once, and only for a read this relay made');
  // an older read that comes in after a newer one is kept is superseded
  v.sent(3); v.sent(4); v.read(4, 'newer'); v.heard(4); v.read(3, 'older'); v.heard(3);
  assert.deepEqual(kept.slice(2), ['newer']);
});

test('the names a machine key may mark deliveries to are the ones the board takes', () => {
  for (const [name, ok] of [['W1@boxa', true], ['W1@boxa2', false], ['W1@Boxa', false], ['W1', false], ['a b@boxa', false], ['W1@x@boxa', false]] as const) {
    assert.equal(ownSeatName(name, 'boxa'), ok, name);
  }
});

test('a delivery mark outlasts a full minute of refusals; a read gives up in time for the next one', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-relay-marks-'));
  let clock = 0, asked = 0;
  // the board refuses everything for 60 s of the test's clock, as a key over its per-minute limit does
  const server = http.createServer((_, res) => {
    asked++;
    if (clock < 60_000) return void res.writeHead(429, { 'x-cb-proto': '1' }).end(JSON.stringify({ ok: false, error: 'too many requests with this key' }));
    res.writeHead(200, { 'x-cb-proto': '1' }).end(JSON.stringify({ ok: true, result: null }));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const own = openRelayBoard({ mode: 'api', url, keyFile: installKey('machine', SYNTHETIC, url, { CB_KEY_DIR: dir }) },
    { app: 'cb-relay/test', code: 'test', now: () => clock, sleep: async (ms) => { clock += ms; } });
  t.after(async () => { await own.api!.end(); server.close(); server.closeAllConnections(); rmSync(dir, { recursive: true, force: true }); });
  await assert.rejects(call('broadcast_seen', { machine: 'boxa', pane: 'p', upto: 1 }, own.board), (e: any) => e.code === 'CB_NOT_RUN');
  assert.ok(clock <= 10_000 && asked > 1, `a read tried for ${clock} ms`);
  clock = 0;
  await call('answer_delivered', { id: '1', delivered_to: 'W1@boxa' }, own.marks);
  assert.ok(clock >= 60_000, `the mark got through after ${clock} ms`);
});
