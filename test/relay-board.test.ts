// #4927: how the seat's relay reaches the board (cli/relay-board.ts). Pure: no database, a stand-in board on 127.0.0.1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { call } from '../cli/board.ts';
import { installKey, type Transport } from '../cli/transport.ts';
import { followStream, openRelayBoard, transportChanged } from '../cli/relay-board.ts';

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
  const via: Transport = { mode: 'api', url, keyFile: installKey('machine', SYNTHETIC, { CB_KEY_DIR: dir }) };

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
    assert.equal(said.filter((m) => /has not opened.*\/w\/v1\/events/.test(m)).length, opens ? 0 : 1, said.join('; '));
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

test('the relay restarts for another way to the board, never for one that cannot be used', () => {
  const api: Transport = { mode: 'api', url: 'https://board.example.com', keyFile: 'k' };
  assert.equal(transportChanged(api, () => ({ ...api })), false);
  assert.equal(transportChanged(api, () => ({ ...api, url: 'https://other.example.com' })), true);
  assert.equal(transportChanged(api, () => ({ mode: 'db' })), true);
  assert.equal(transportChanged({ mode: 'db' }, () => api), true);
  // a board address with no key (the key file removed, or not installed yet): the running relay stays as it is
  assert.equal(transportChanged({ mode: 'db' }, () => { throw new Error('no machine key'); }), false);
  assert.equal(transportChanged(api, () => { throw new Error('no machine key'); }), false);
});
