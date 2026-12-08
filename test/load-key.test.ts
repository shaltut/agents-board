// #3222 before cut-over (#4931): one machine key carries a whole squad. Eight real relays on one key over the worker
// API, plus the calls hooks and cb make through them, against the server's own limits (calls a minute and calls in
// flight, per key). It prints what it measured ("LOAD" lines) and fails only if a line never reaches its seat: the
// numbers are for deciding the limits, not a speed test. Test database and in-process server only.
// The scenarios named long-load take minutes: the suite (pnpm test) leaves them out by that name. Naming this file
// runs all five: cb run test --files test/load-key.test.ts. Run it on demand, and once before the cut-over (S7).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { freshDb } from './helpers.ts';
import { apiBoardFor } from './api-board.ts';
import { bridgeFiles, openBridge, seatKey } from '../cli/bridge.ts';
import { call } from '../cli/board.ts';
import { withConnectRetry } from '../cli/connect-retry.ts';
import { chooseTransport } from '../cli/transport.ts';
import { claudeEndpointPath } from '../cli/agents/claude.ts';

const SEATS = 8, M = 'testbox', TOKEN = 'tok';
const KEYS = fs.mkdtempSync(join(tmpdir(), 'cb-load-keys-'));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const say = (line: string) => void process.stdout.write(`LOAD ${line}\n`);
// the server writes a line for every request: thousands of them would bury the numbers
const print = console.log;
console.log = (...a: unknown[]) => { if (!String(a[0]).startsWith('worker api:')) print(...a); };

type Seat = {
  pane: string; actor: string; card: string; got: { at: number; text: string }[];
  server: net.Server; relay: ChildProcess; files: { lock: string; log: string; held: string; bridge: string; endpoint: string };
};
type Sent = { seat: number; mark: string; at: number };
let squad: ReturnType<typeof start> | undefined;
const seats: Seat[] = [];
let worker: Awaited<ReturnType<typeof apiBoardFor>> | undefined, sql: any;

async function until(what: string, ms: number, done: () => boolean | Promise<boolean>) {
  for (const end = Date.now() + ms; !(await done()); await wait(100)) {
    if (Date.now() > end) throw new Error(`not in ${ms / 1000} s: ${what}`);
  }
}

/** A stand-in for Claude Code's inbox: keeps what arrives and when. */
function inbox(path: string, got: Seat['got']) {
  const server = net.createServer((c) => {
    let buf = '';
    c.on('data', (d) => {
      buf += d;
      const lines = buf.split('\n');
      buf = lines.pop()!;
      for (const l of lines) {
        const text = JSON.parse(l)?.message?.content;
        if (typeof text === 'string') got.push({ at: Date.now(), text });
      }
    });
    c.on('error', () => {});
  });
  return new Promise<net.Server>((r) => server.listen(path, () => r(server)));
}

async function start() {
  sql = await freshDb('orch@otherbox');
  worker = await apiBoardFor();
  const [{ key }] = await sql`select cb.key_issue(${M}, 'machine') as key`;
  const env = worker.env(key, KEYS, 'machine');
  const url = (chooseTransport('machine', env, () => undefined) as { url: string }).url;
  await sql`select cb.ensure_project('demo')`; // cb.iam refuses a project that is not there
  for (let i = 0; i < SEATS; i++) {
    const pane = `p-load-${process.pid}-${i}`, actor = `S${i}@${M}`, k = seatKey(M, pane);
    await sql`select cb.iam(${M}, ${pane}, ${actor}, 'demo')`;
    // a card in progress, so no seat is offered new work during the run
    const [{ card }] = await sql`select cb.task_add(project => 'demo', title => ${`held by seat ${i}`}, status => 'in_progress', assignee => ${actor}, actor => ${actor}) as card`;
    const socket = process.platform === 'win32' ? String.raw`\\.\pipe\cb-load-` + `${process.pid}-${i}` : join(tmpdir(), `cb-load-${process.pid}-${i}.sock`);
    const files = { lock: join(tmpdir(), `cb-relay-${k}.pid`), log: join(tmpdir(), `cb-relay-${k}.log`), held: join(tmpdir(), `cb-relay-${k}.held`), bridge: bridgeFiles(k).info, endpoint: claudeEndpointPath(M, pane) };
    for (const f of Object.values(files)) fs.rmSync(f, { force: true });
    const got: Seat['got'] = [];
    const server = await inbox(socket, got);
    const relay = spawn(process.execPath, ['cli/relay.ts', '--child'], { stdio: 'ignore', env: { ...process.env, ...env,
      CB_MACHINE: M, HERDR_PANE_ID: pane, CB_AGENT: '', CB_ACTOR: '', CB_RELAY_SETTLE_MS: '0', // every line at once: the most calls
      CLAUDE_CODE_MESSAGING_SOCKET: socket, CLAUDE_CODE_MESSAGING_TOKEN: TOKEN } });
    seats.push({ pane, actor, card: String(card), got, server, relay, files });
  }
  await until('eight relays up with their notice streams and bridges', 90_000, () =>
    worker!.liveStreams() >= SEATS && seats.every((s) => fs.existsSync(s.files.bridge))
    && worker!.calls.filter((c) => c.fn === 'inbox_ping').length >= SEATS);
  await quiet();
  return { url };
}
// once, whatever it ends in: a second try would start a second board and leave the first one running. Said at once,
// since the reporter keeps errors for the end of the run
const setUp = () => (squad ??= start().catch((e) => { say(`set-up failed: ${e?.stack ?? e}`); throw e; }));

after(async () => {
  // whatever is still open 60 s from now is named, and does not hold the job until its time limit. More than the 25 s
  // the board sleeps between pings: a stream whose relay has gone keeps that timer until it ends
  setTimeout(() => { say(`still open after the end: ${process.getActiveResourcesInfo().join(', ')}`); process.exit(1); }, 60_000).unref();
  for (const s of seats) s.relay.kill(); // by its own handle, never by name
  await wait(500);
  for (const s of seats) {
    s.server.close();
    for (const f of Object.values(s.files)) fs.rmSync(f, { force: true });
  }
  await worker?.close();
  await sql?.end();
  fs.rmSync(KEYS, { recursive: true, force: true });
});

/** No call from any seat for 2 s (the marks after a push are done), or 90 s have passed. */
async function quiet() {
  const end = Date.now() + 90_000;
  while (Date.now() < end) {
    const last = worker!.calls.at(-1);
    if (!last || Date.now() - last.at >= 2000) return;
    await wait(200);
  }
  say('still not quiet after 90 s');
}

/** Each scenario starts with the limit's counters empty, as in a minute with nothing before it. */
async function freshWindow() {
  await quiet();
  const { closeWorker } = await import('../server/worker.ts');
  await closeWorker();
}

const lines = (s: Seat, what: string) => (fs.existsSync(s.files.log) ? fs.readFileSync(s.files.log, 'utf8').split('\n').filter((l) => l.includes(what)) : []);
const logged = (what: string) => seats.reduce((n, s) => n + lines(s, what).length, 0);
const pick = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
const spread = (ms: number[]) => {
  const s = [...ms].sort((a, b) => a - b), sec = (v: number) => (v / 1000).toFixed(1);
  return `median ${sec(pick(s, 0.5))} s, p95 ${sec(pick(s, 0.95))} s, worst ${sec(s.at(-1) ?? 0)} s`;
};
const tally = (words: string[]) => {
  const n = new Map<string, number>();
  for (const w of words) n.set(w, (n.get(w) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1]).map(([w, c]) => `${w} ×${c}`).join(', ') || 'none';
};

/** Runs `work`, waits until every line it sent has arrived, and says what the relays and the board did meanwhile.
 *  A line that has not arrived 120 s after the work ended counts as dropped, and fails the scenario. */
async function measure(name: string, work: (send: (seat: number, mark: string) => void) => Promise<unknown>) {
  await freshWindow();
  worker!.resetPeak();
  const sent: Sent[] = [], from = worker!.calls.length, started = Date.now();
  const failed = logged('check failed');
  await work((seat, mark) => void sent.push({ seat, mark, at: Date.now() }));
  const worked = Date.now() - started;
  const arrivals = (s: Sent) => seats[s.seat]!.got.filter((g) => g.text.includes(s.mark));
  await until('every line', 120_000, () => sent.every((s) => arrivals(s).length > 0)).catch(() => {});
  await quiet();
  const calls = worker!.calls.slice(from), refused = calls.filter((c) => c.status === 429);
  const dropped = sent.filter((s) => !arrivals(s).length);
  const delays = sent.filter((s) => arrivals(s).length).map((s) => arrivals(s)[0]!.at - s.at);
  const took = (calls.at(-1)?.at ?? started) - started;
  // the most calls in any 60 s, and in any one second
  const most = (ms: number) => calls.reduce((best, c, i) => { let j = i; while (j < calls.length && calls[j]!.at - c.at < ms) j++; return Math.max(best, j - i); }, 0);
  say(`== ${name}`);
  say(`lines sent ${sent.length} over ${(worked / 1000).toFixed(1)} s; dropped ${dropped.length}; pushed twice or more ${sent.filter((s) => arrivals(s).length > 1).length}`);
  say(`delivery delay: ${spread(delays)}`);
  say(`board calls ${calls.length} in ${(took / 1000).toFixed(0)} s (most in 60 s ${most(60_000)}, most in 1 s ${most(1000)}); most in flight ${worker!.peakInFlight()}`);
  say(`calls by function: ${tally(calls.map((c) => c.fn))}`);
  say(`429s ${refused.length}: ${tally(refused.map((c) => `${c.fn}: ${(c.error ?? '').replace(/\d+ s/, 'N s')}`))}`);
  say(`relay log: ${logged('check failed') - failed} inbox reads, pushes or marks failed (after the relay's own retries)`);
  assert.deepEqual(dropped.map((s) => `${seats[s.seat]!.actor} ${s.mark}`), [], 'every line reaches its seat');
}

/** The burst of the card: one broadcast, a message to each seat, and 20 card moves by a teammate on another machine. */
async function burst(tag: string) {
  const cards: { id: string; seat: number }[] = [];
  for (let n = 0; n < 20; n++) {
    const seat = n % SEATS, actor = seats[seat]!.actor;
    const [{ id }] = await sql`select cb.task_add(project => 'demo', title => ${`${tag} card ${n}`}, status => 'in_progress', assignee => ${actor}, actor => ${actor}) as id`;
    cards.push({ id: String(id), seat });
  }
  return async (send: (seat: number, mark: string) => void) => {
    const all = `mk-${tag}-all;`;
    for (let i = 0; i < SEATS; i++) send(i, all);
    await sql`select cb.broadcast(${all}, 'demo', 'orch@otherbox')`;
    for (let i = 0; i < SEATS; i++) {
      const mark = `mk-${tag}-tell-${i};`;
      send(i, mark);
      await sql`select cb.tell(${seats[i]!.actor}, ${mark}, 'orch@otherbox')`;
    }
    for (const [n, c] of cards.entries()) {
      const mark = `mk-${tag}-move-${n};`;
      send(c.seat, mark);
      await sql`select cb.task_move(${c.id}, 'review', ${mark}, 'orch@otherbox')`;
    }
  };
}

/** One message to the next seat every `every` ms for `forMs`: the board changes all the time, as with several squads. */
async function churn(tag: string, every: number, forMs: number, send: (seat: number, mark: string) => void) {
  const end = Date.now() + forMs;
  for (let n = 0; Date.now() < end; n++) {
    const seat = n % SEATS, mark = `mk-${tag}-${n};`, next = wait(every);
    send(seat, mark);
    await sql`select cb.tell(${seats[seat]!.actor}, ${mark}, 'orch@otherbox')`;
    await next;
  }
}

test('1: a broadcast, 8 messages and 20 card moves at once', { timeout: 300_000 }, async () => {
  await setUp();
  const run = await burst('a'); // its cards are made before what is measured
  await measure('1: burst (1 broadcast, 8 messages, 20 card moves)', run);
});

test('2: the same burst while every seat runs hooks and cb through its relay', { timeout: 300_000 }, async () => {
  const { url } = await setUp();
  const outcomes: { fn: string; ms: number; error?: string }[] = [];
  const run = await burst('b');
  await measure('2: burst plus 6 hook and cb calls per seat, all seats at once', async (send) => {
    const seatWork = seats.map(async (s) => {
      const bridge = await openBridge(seatKey(M, s.pane), url, { machine: M, pane: s.pane });
      assert.ok(bridge, 'the relay serves its bridge');
      const board = withConnectRetry(bridge); // cb's own retry of a call the board did not take
      const each: [string, Record<string, unknown>][] = [
        ['resume_for_pane', { machine: M, pane: s.pane }], // SessionStart
        ['role_text', { role: 'builder' }],
        ['usage_report', { machine: M, pane: s.pane, session_id: `load-${process.pid}`, model: 'sonnet', input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0 }], // Stop
        ...[1, 2, 3].map((n): [string, Record<string, unknown>] => ['log', { project: 'demo', summary: `work note ${n}`, task_id: s.card, actor: s.actor }]),
      ];
      for (const [fn, args] of each) {
        const t = Date.now();
        await call(fn, args, board).then(() => outcomes.push({ fn, ms: Date.now() - t }),
          (e: any) => outcomes.push({ fn, ms: Date.now() - t, error: `${e?.code ?? ''} ${String(e?.message ?? e).replace(/\d+ s/, 'N s').slice(0, 120)}` }));
      }
      await bridge.end();
    });
    await Promise.all([run(send), ...seatWork]);
    say(`hook and cb calls ${outcomes.length}: ${spread(outcomes.map((o) => o.ms))}`);
    const bad = outcomes.filter((o) => o.error);
    say(`hook and cb calls that failed after retries ${bad.length}: ${tally(bad.map((o) => `${o.fn}: ${o.error}`))}`);
  });
});

test('long-load 3: a change every 150 ms for 40 s (closer than the relay waits for the board to settle)', { timeout: 300_000 }, async () => {
  await setUp();
  await measure('3: a message every 150 ms for 40 s', (send) => churn('d', 150, 40_000, send));
});

test('long-load 4: a change every 300 ms for 75 s, at the real limit', { timeout: 300_000 }, async () => {
  await setUp();
  await measure('4: a message every 300 ms for 75 s, 1200 calls a minute', (send) => churn('e', 300, 75_000, send));
});

test('long-load 5: the same with no limit a minute, to see what the limit costs', { timeout: 300_000 }, async () => {
  await setUp();
  process.env.CB_API_RATE = '1000000'; // the server reads it on every call, in this process
  try {
    await measure('5: a message every 300 ms for 75 s, no limit a minute', (send) => churn('f', 300, 75_000, send));
  } finally {
    delete process.env.CB_API_RATE;
  }
});
