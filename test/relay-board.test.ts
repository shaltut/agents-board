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
import { followStream, nextRead, openRelayBoard, ownSeatName, pingVouch, busyGate, refusedWords, restartFor } from '../cli/relay-board.ts';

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

// #6669: a machine's relays all refused together must not all come back together: each waits the board's Retry-After and
// a random spread on top, and a wait past the read's budget is not slept at all (the check's own retry takes it)
test('a 429 carries its Retry-After; the relay waits that plus a random spread, not a fixed 0.5 s', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-relay-after-'));
  let clock = 0, refuse = 1, after = '3';
  const server = http.createServer((_, res) => {
    if (refuse-- > 0) return void res.writeHead(429, { 'x-cb-proto': '1', 'retry-after': after }).end(JSON.stringify({ ok: false, error: 'too many requests with this key: try again in 3 s' }));
    res.writeHead(200, { 'x-cb-proto': '1' }).end(JSON.stringify({ ok: true, result: null }));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const slept: number[] = [];
  const own = openRelayBoard({ mode: 'api', url, keyFile: installKey('machine', SYNTHETIC, url, { CB_KEY_DIR: dir }) },
    { app: 'cb-relay/test', code: 'test', now: () => clock, sleep: async (ms) => { slept.push(ms); clock += ms; }, random: () => 0.5 });
  t.after(async () => { await own.api!.end(); server.close(); server.closeAllConnections(); rmSync(dir, { recursive: true, force: true }); });
  await call('broadcast_seen', { machine: 'boxa', pane: 'p', upto: 1 }, own.board);
  assert.deepEqual(slept, [3000 + 0.5 * (1500 + 1000)], 'Retry-After 3 s, plus half of its spread (1.5 s + 1 s)');
  // the error itself says how long: the relay's check reads it
  refuse = 1; after = '12';
  await assert.rejects(call('broadcast_seen', { machine: 'boxa', pane: 'p', upto: 1 }, own.forward), (e: any) => e.code === 'CB_NOT_RUN' && e.retryAfter === 12);
  // past the read's 10 s budget: given back at once, not slept on
  refuse = 1; slept.length = 0;
  await assert.rejects(call('broadcast_seen', { machine: 'boxa', pane: 'p', upto: 1 }, own.board), (e: any) => e.retryAfter === 12);
  assert.deepEqual(slept, []);
});

// review of PR 450 (optional): a Retry-After the client cannot use (not whole seconds, over the board's one-minute window, an HTTP
// date, empty) is ignored: the call backs off from 0.5 s as before, and the error carries no retryAfter for the relay to wait on
test('a malformed Retry-After is ignored: the plain 0.5 s backoff, and no retryAfter on the error', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-relay-badafter-'));
  let clock = 0, refuse = 0, after = '';
  const server = http.createServer((_, res) => {
    if (refuse-- > 0) return void res.writeHead(429, { 'x-cb-proto': '1', 'retry-after': after }).end(JSON.stringify({ ok: false, error: 'too many requests with this key' }));
    res.writeHead(200, { 'x-cb-proto': '1' }).end(JSON.stringify({ ok: true, result: null }));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const slept: number[] = [];
  const own = openRelayBoard({ mode: 'api', url, keyFile: installKey('machine', SYNTHETIC, url, { CB_KEY_DIR: dir }) },
    { app: 'cb-relay/test', code: 'test', now: () => clock, sleep: async (ms) => { slept.push(ms); clock += ms; }, random: () => 0.5 });
  t.after(async () => { await own.api!.end(); server.close(); server.closeAllConnections(); rmSync(dir, { recursive: true, force: true }); });
  for (const bad of ['soon', '120', '1.5', '-3', 'Sat, 05 Dec 2026 16:00:00 GMT', ' ']) {
    refuse = 1; after = bad; slept.length = 0;
    await call('broadcast_seen', { machine: 'boxa', pane: 'p', upto: 1 }, own.board);
    assert.deepEqual(slept, [500], `Retry-After ${JSON.stringify(bad)}`);
    refuse = 1;
    await assert.rejects(call('broadcast_seen', { machine: 'boxa', pane: 'p', upto: 1 }, own.forward), (e: any) => e.code === 'CB_NOT_RUN' && e.retryAfter === undefined, bad);
  }
});

test('the relay\'s next read after a refused check: Retry-After plus spread for a 429, else 2, 4, 8, 16 s', () => {
  const busy = Object.assign(new Error('the board did not take the call (429: too many requests with this key: try again in 4 s)'), { code: 'CB_NOT_RUN', retryAfter: 4 });
  assert.equal(nextRead(busy, 1, () => 0), 4000);
  assert.equal(nextRead(busy, 3, () => 0.999), 4000 + Math.floor(0.999 * 3001));
  const spread = new Set(Array.from({ length: 40 }, (_, i) => nextRead(busy, 1, () => i / 40)));
  assert.ok(spread.size >= 30, 'forty relays refused together come back at different times');
  assert.equal(nextRead(new Error('read ECONNRESET'), 1, () => 0.5), 2000);
  assert.equal(nextRead(new Error('x'), 4, () => 0.5), 16000);
  assert.equal(nextRead(Object.assign(new Error('503'), { code: 'CB_NOT_RUN' }), 2, () => 0), 4000, 'no Retry-After: the doubling, as before');
  // the log names a 429 as the board being busy, not as a failed check
  assert.match(refusedWords(busy, 4000), /^board busy \(429, too many requests with this key\): reading again in 4 s$/);
  assert.equal(refusedWords(new Error('read ECONNRESET'), 2000), null);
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

test('#6713: a 429\'s Retry-After holds across flushes: check\'s 2 s retry makes no call before it, and the mark goes after', () => {
  let clock = 0;
  const gate = busyGate(() => clock, () => 0);
  const busy = Object.assign(new Error('the board did not take the call (429: too many requests with this key: try again in 60 s)'), { code: 'CB_NOT_RUN', retryAfter: 60 });
  let calls = 0, faults = 0;
  // what flushReceipt does on a wakeup: ask the gate first; a refusal closes it and is no fault; check retries in max(2 s, left)
  const flush = (boardOpenAt: number) => {
    if (gate.left() > 0) return false;
    calls++;
    if (clock < boardOpenAt) { if (!gate.close(busy)) faults++; return false; }
    return true;
  };
  // #1064: an unsaved receipt retries its local write while the gate is closed, with no call to the board
  let saved = false, writable = false, saves = 0;
  const save = () => { saves++; if (writable) saved = true; };
  const flushHeld = () => gate.hold(save);
  assert.equal(flush(60_000), false);
  assert.equal(calls, 1);
  assert.equal(flushHeld(), true);
  assert.equal(saved, false, 'the disk is still not writable');
  clock = 1_000; writable = true;
  assert.equal(flushHeld(), true);
  assert.ok(saved && calls === 1, 'the receipt is durable during the cooldown, and the board was not called');
  clock = 0;
  assert.equal(gate.left(), 60_000);
  for (clock = 2_000; clock < 60_000; clock += 2_000) assert.equal(flush(60_000), false, `at ${clock} ms`);
  assert.equal(calls, 1, 'no call to the board before the deadline');
  assert.equal(Math.max(2000, gate.left()), 2000, 'the last 2 s are the timer\'s own');
  clock = 60_000;
  assert.equal(flush(60_000), true);
  assert.equal(faults, 0);
  // an error that said no time closes nothing, and a shorter later refusal never shortens the gate
  assert.equal(gate.close(new Error('read ECONNRESET')), false);
  assert.equal(gate.close(Object.assign(new Error('503'), { code: 'CB_NOT_RUN' })), false);
  clock = 0; gate.close(busy); gate.close(Object.assign(new Error('429'), { code: 'CB_NOT_RUN', retryAfter: 4 }));
  assert.equal(gate.left(), 60_000);
  assert.ok(busyGate(() => 0, () => 0.999).close(busy));
  const spread = new Set(Array.from({ length: 40 }, (_, i) => { const g = busyGate(() => 0, () => i / 40); g.close(busy); return g.left(); }));
  assert.ok(spread.size >= 30, 'forty relays refused together come back at different times');
});
