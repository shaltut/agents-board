// #4929: a key is sent only to the board it was installed for. A CB_BOARD_URL pointed elsewhere, by mistake or by a
// session, gets no connection and so no key. Pure: both boards are stand-ins on this machine, the key is synthetic.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apiBoard } from '../cli/board.ts';
import { boardReport } from '../cli/doctor.ts';
import { keyCmd } from '../cli/key.ts';
import { installKey, readKey } from '../cli/transport.ts';

const tmp = mkdtempSync(join(tmpdir(), `cb-origin-${process.pid}-`));
after(() => rmSync(tmp, { recursive: true, force: true }));
const dir = () => mkdtempSync(join(tmp, 'd-'));
const SECRET = 'S'.repeat(43);
const KEY = `cbk1_0123456789_${SECRET}`;

/** A stand-in board that counts every connection made to it, whether or not a request follows. */
async function board() {
  const seen = { connections: 0, auth: [] as string[] };
  const server = http.createServer((req, res) => {
    seen.auth.push(String(req.headers.authorization ?? ''));
    res.writeHead(200, { 'content-type': 'application/json', 'x-cb-proto': '1' });
    res.end(JSON.stringify({ ok: true, key: '0123456789', kind: 'machine', machine: 'testbox', runner: null, release: 'r1', result: null }));
  });
  server.on('connection', () => { seen.connections++; });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  after(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as net.AddressInfo).port;
  return { seen, port, url: `http://127.0.0.1:${port}` };
}

/** A key installed for this address, in a folder of its own. */
function installedFor(url: string) {
  const env = { CB_KEY_DIR: dir() };
  return { env, keyFile: installKey('machine', KEY, url, env) };
}
const client = (url: string, keyFile: string) => apiBoard({ url, keyFile, code: 'test' });
/** The refusal's words: they never hold the key, and carry no code (cb must not take it for the database being down). */
async function refused(p: Promise<unknown>) {
  try { await p; } catch (e: any) {
    assert.ok(!`${e.message} ${e.stack} ${JSON.stringify(e)}`.includes(SECRET.slice(0, 20)), 'the key is in the error');
    assert.equal(e.code, undefined);
    return String(e.message);
  }
  assert.fail('it was not refused');
}
const pause = () => new Promise((ok) => setTimeout(ok, 300));

test('the key goes to the board it was installed for, whatever path or letter case the address is written with', async () => {
  const mine = await board();
  const { keyFile } = installedFor(`HTTP://LocalHost:${mine.port}/board/`);
  assert.equal(readFileSync(keyFile, 'utf8'), `${KEY}\nhttp://localhost:${mine.port}\n`);
  for (const url of [`http://localhost:${mine.port}`, `http://localhost:${mine.port}/other/path`]) {
    const b = client(url, keyFile);
    await b.hello();
    await b.end();
  }
  assert.deepEqual(mine.seen.auth, [`Bearer ${KEY}`, `Bearer ${KEY}`]);
});

test('another host, port or scheme is refused before any connection, saying which board the key is for', async () => {
  const mine = await board(), other = await board();
  const { keyFile } = installedFor(mine.url);
  const elsewhere = [other.url, `http://localhost:${mine.port}`, `https://127.0.0.1:${mine.port}`, 'https://board.example.invalid'];
  for (const url of elsewhere) {
    const b = client(url, keyFile);
    for (const send of [() => b.hello(), () => b.api('resume_for_pane', {}, false)]) {
      const said = await refused(send());
      assert.ok(said.includes(`is for ${mine.url}`) && said.includes(`not sent to ${new URL(url).origin}`), said);
      assert.match(said, /set CB_BOARD_URL back to .*cb key install/);
    }
    await b.end();
  }
  // the notice stream too
  const b = client(other.url, keyFile);
  const stream = b.events(['cb'], () => {}, { retryMs: 20 });
  await pause();
  stream.close();
  await b.end();
  assert.deepEqual([other.seen.connections, mine.seen.connections], [0, 0]);
});

test('a key file that names no board, or something that is no address, is not sent, and its lines are not repeated', async () => {
  const mine = await board();
  const keyFile = join(dir(), 'machine.key');
  for (const [text, why] of [
    [`${KEY}\n`, /does not say which board it is for.*install the key again/],
    [`${KEY}\ncbk1_9876543210_${SECRET}\n`, /does not say which board it is for/],
    [`${KEY}\n${mine.url}/path?${SECRET}\n`, /does not say which board it is for/],
    [`${KEY}\n${mine.url}\n${SECRET}\n`, /does not hold a board key/],
  ] as const) {
    writeFileSync(keyFile, text);
    const b = client(mine.url, keyFile);
    assert.match(await refused(b.hello()), why);
    await b.end();
  }
  assert.equal(mine.seen.connections, 0);
  assert.equal(installedFor(mine.url) && readKey(installedFor(mine.url).keyFile, `${mine.url}/w/v1/hello`), KEY);
});

test('cb key install stores the board with the key; without a usable address nothing is read or stored', async () => {
  const d = dir();
  let read = 0;
  const input = async () => { read++; return KEY; };
  const none = await refused(keyCmd(['install', 'machine'], { input, tty: false, env: { CB_KEY_DIR: d }, file: () => undefined }));
  assert.match(none, /set CB_BOARD_URL.*Nothing was stored/);
  assert.equal(read, 0, 'the key was read before there was a board to store it for');
  assert.match(await refused(keyCmd(['install', 'machine'], { input, tty: false, env: { CB_KEY_DIR: d, CB_BOARD_URL: 'http://board.example.invalid' }, file: () => undefined })), /CB_BOARD_URL must be/);
  assert.deepEqual(readdirSync(d), []);
  const r = await keyCmd(['install', 'machine'], { input, tty: false, env: { CB_KEY_DIR: d }, file: (k) => (k === 'CB_BOARD_URL' ? 'https://board.example/under/' : undefined) });
  assert.equal(readFileSync(join(d, 'machine.key'), 'utf8'), `${KEY}\nhttps://board.example\n`);
  assert.match(r.out, /for https:\/\/board\.example only/);
  assert.equal(r.json.board, 'https://board.example');
});

test('cb doctor names the mismatch and sends nothing', async () => {
  const mine = await board(), other = await board();
  const { env } = installedFor(mine.url);
  const r = await boardReport({ env: { ...env, CB_BOARD_URL: other.url, CB_MACHINE: 'testbox' }, file: () => undefined });
  assert.equal(r?.ok, false);
  assert.ok(r!.lines.join('\n').includes(`is for ${mine.url}`), r!.lines.join('\n'));
  assert.equal(other.seen.connections, 0);
});

test('cb key check with CB_BOARD_URL pointed elsewhere: it fails, and that host is never connected to', { timeout: 120_000 }, async () => {
  const mine = await board(), other = await board();
  const { env } = installedFor(mine.url);
  const run = (url: string) => new Promise<{ code: number | null; text: string }>((resolve) => {
    const c = spawn(process.execPath, ['cli/cb.ts', 'key', 'check', 'machine'], {
      env: { ...process.env, ...env, CB_BOARD_URL: url, CB_MACHINE: 'testbox', CB_DATABASE_URL: 'postgres://cb@127.0.0.1:1/claude_board_test_none',
        CB_ACTOR: '', HERDR_PANE_ID: '', CLAUDE_CODE_MESSAGING_SOCKET: '' } });
    let text = '';
    c.stdout.on('data', (d) => { text += d; });
    c.stderr.on('data', (d) => { text += d; });
    c.on('close', (code) => resolve({ code, text }));
  });
  const bad = await run(other.url);
  assert.notEqual(bad.code, 0, bad.text);
  assert.ok(bad.text.includes(`is for ${mine.url}`) && !bad.text.includes(SECRET.slice(0, 20)), bad.text);
  assert.equal(other.seen.connections, 0);
  const good = await run(mine.url);
  assert.equal(good.code, 0, good.text);
});
