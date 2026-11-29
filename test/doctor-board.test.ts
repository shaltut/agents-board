// #4928: with a board address and no usable machine key the session hooks fail without saying why. cb doctor says why,
// and what to do next. Pure: the board here is a stand-in on this machine, the keys are synthetic, in a temp folder.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boardReport, doctor } from '../cli/doctor.ts';

const tmp = mkdtempSync(join(tmpdir(), `cb-doctor-board-${process.pid}-`));
after(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const dir = () => { const d = join(tmp, String(n++)); mkdirSync(d, { recursive: true }); return d; };

const KEY = `cbk1_0123456789_${'S'.repeat(43)}`;
/** A key folder for the board at url, as cb key install writes it; text null leaves it empty. */
function keys(url: string, text: string | null = KEY) {
  const d = dir();
  if (text !== null) writeFileSync(join(d, 'machine.key'), `${text}\n${new URL(url).origin}\n`);
  return d;
}

type Reply = { status?: number; body: unknown } | null; // null: never answers
async function stub(reply: Reply) {
  const seen: { url: string; auth: string }[] = [];
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url!, auth: String(req.headers.authorization ?? '') });
    if (!reply) return;
    res.writeHead(reply.status ?? 200, { 'content-type': 'application/json', 'x-cb-proto': '1' });
    res.end(JSON.stringify(reply.body));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  after(() => { server.closeAllConnections(); server.close(); });
  return { seen, url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}` };
}
const hello = (over: Record<string, unknown> = {}): Reply => ({ body: { ok: true, key: '0123456789', kind: 'machine', machine: 'testbox', runner: null, release: 'abc1234', ...over } });

/** the check as cb doctor makes it, with this test's environment and no .env */
const report = (env: Record<string, string>, o: { replyTimeoutMs?: number } = {}) =>
  boardReport({ env: { CB_MACHINE: 'testbox', ...env }, file: () => undefined, ...o });
function noKeyIn(r: unknown) {
  assert.ok(!JSON.stringify(r).includes('SSSSSSSS'), 'the key was repeated');
}
/** a failed check: what it says, and that it says what the hooks do meanwhile */
function failed(r: Awaited<ReturnType<typeof report>>, said: RegExp) {
  assert.ok(r, 'no check was made');
  assert.equal(r.ok, false, r.lines.join('\n'));
  assert.match(r.lines.join('\n'), said);
  assert.match(r.lines.at(-1)!, /session hooks .* without saying why/);
  noKeyIn(r);
}

test('no board address: no check, and the key folder is not looked at', async () => {
  assert.equal(await report({ CB_KEY_DIR: dir() }), null);
});

test('an address with a key the board takes passes, though a database address is set too', async () => {
  const board = await stub(hello());
  const r = await report({ CB_BOARD_URL: board.url, CB_KEY_DIR: keys(board.url), CB_DATABASE_URL: 'postgres://cb@127.0.0.1:1/claude_board_test_none' });
  assert.equal(r?.ok, true, r?.lines.join('\n'));
  assert.deepEqual(r!.lines, [`board key: the board at ${board.url} takes key 0123456789: kind machine, machine testbox (board release abc1234)`]);
  assert.deepEqual(board.seen, [{ url: '/w/v1/hello', auth: `Bearer ${KEY}` }]);
  noKeyIn(r);
});

test('an address in .env alone is checked too', async () => {
  const board = await stub(hello());
  const r = await boardReport({ env: { CB_MACHINE: 'testbox', CB_KEY_DIR: keys(board.url) }, file: (k) => (k === 'CB_BOARD_URL' ? board.url : undefined) });
  assert.equal(r?.ok, true, r?.lines.join('\n'));
});

test('no key, a file that is no key, and a key that cannot be read each fail with what to do next; the board hears nothing', async () => {
  const board = await stub(hello());
  failed(await report({ CB_BOARD_URL: board.url, CB_KEY_DIR: dir() }), /no machine key: .*cb key install machine/);
  failed(await report({ CB_BOARD_URL: board.url, CB_KEY_DIR: keys(board.url, `SYNTHETIC-NOT-A-KEY-${'S'.repeat(20)}`) }), /does not hold a board key: install it again with cb key install/);
  const folder = dir();
  mkdirSync(join(folder, 'machine.key'));
  failed(await report({ CB_BOARD_URL: board.url, CB_KEY_DIR: folder }), /cannot be read \([A-Z]+\).*cb key install machine/);
  assert.deepEqual(board.seen, []);
});

test('an address that is not allowed fails by its rule, without repeating it', async () => {
  const r = await report({ CB_BOARD_URL: 'http://board.example.invalid/?x=SSSSSSSS', CB_KEY_DIR: keys('https://board.example') });
  failed(r, /CB_BOARD_URL must be the board's https address/);
});

test('a refused key, another kind of key and another machine\'s key each fail', async () => {
  const refused = await stub({ status: 401, body: { ok: false, error: 'no' } });
  failed(await report({ CB_BOARD_URL: refused.url, CB_KEY_DIR: keys(refused.url) }), /refused this machine's key \(401\).*ask the owner/);
  const runner = await stub(hello({ kind: 'runner' }));
  failed(await report({ CB_BOARD_URL: runner.url, CB_KEY_DIR: keys(runner.url) }), /is a runner key, not a machine key/);
  const other = await stub(hello({ machine: 'otherbox' }));
  failed(await report({ CB_BOARD_URL: other.url, CB_KEY_DIR: keys(other.url) }), /refuse its writes: set CB_MACHINE=otherbox/);
});

test('a board that is down or never answers fails in good time, naming the address to check', async () => {
  const closed = net.createServer();
  await new Promise<void>((ok) => closed.listen(0, '127.0.0.1', ok));
  const port = (closed.address() as net.AddressInfo).port;
  await new Promise((ok) => closed.close(ok));
  failed(await report({ CB_BOARD_URL: `http://127.0.0.1:${port}`, CB_KEY_DIR: keys(`http://127.0.0.1:${port}`) }), /check CB_BOARD_URL and that the board is up/);
  const silent = await stub(null);
  const t0 = Date.now();
  failed(await report({ CB_BOARD_URL: silent.url, CB_KEY_DIR: keys(silent.url) }, { replyTimeoutMs: 300 }), /did not answer in time.*check CB_BOARD_URL and that the board is up/);
  assert.ok(Date.now() - t0 < 5000, 'doctor waited on a silent board');
});

test('a failed board check is one of cb doctor\'s failed checks', () => {
  const base = { root: dir(), manifest: null, guardTarget: dir(), settingsFile: null };
  const without = doctor(base);
  const bad = doctor({ ...base, board: { ok: false, lines: ['board key: synthetic problem'], json: { ok: false } } });
  assert.equal(bad.json.problems, without.json.problems + 1);
  assert.ok(bad.lines.includes('board key: synthetic problem'));
  assert.deepEqual([without.json.board, bad.json.board], [null, { ok: false }]);
  const good = doctor({ ...base, board: { ok: true, lines: ['board key: synthetic pass'], json: { ok: true } } });
  assert.equal(good.json.problems, without.json.problems);
});

/** cb doctor itself, without blocking this process: the stand-in board answers from here */
function cbDoctor(env: Record<string, string>) {
  const home = dir();
  return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const c = spawn(process.execPath, ['cli/cb.ts', 'doctor', '--root', dir(), '--json'], {
      env: { ...process.env, CB_DATABASE_URL: 'postgres://cb@127.0.0.1:1/claude_board_test_none', CB_MACHINE: 'testbox', CB_ACTOR: '',
        HERDR_PANE_ID: '', CLAUDE_CODE_MESSAGING_SOCKET: '', HOME: home, USERPROFILE: home, ...env } });
    let out = '', err = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    c.on('close', (code) => resolve({ code, out, err }));
  });
}

test('cb doctor asks the board about the key and puts the answer in its report', { timeout: 120_000 }, async () => {
  const board = await stub(hello());
  const good = await cbDoctor({ CB_BOARD_URL: board.url, CB_KEY_DIR: keys(board.url) });
  assert.equal(JSON.parse(good.out).board?.ok, true, good.out + good.err);
  const bad = await cbDoctor({ CB_BOARD_URL: board.url, CB_KEY_DIR: dir() });
  assert.equal(bad.code, 1, bad.err);
  assert.equal(JSON.parse(bad.out).board?.ok, false, bad.out);
  noKeyIn([good, bad]);
  assert.equal(board.seen.length, 1);
});
