// The board's worker API for a test of a worker process: the real server in the test's own process, behind a proxy the
// test can make lose a reply or cut the notice streams. The key is made by the test database and thrown away with it.
import { TEST_URL } from './helpers.ts'; // first: it names the test database, which cli/transport.ts's import below reads
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import { chooseTransport, installKey, type Kind } from '../cli/transport.ts';

const port = (s: any) => new Promise<number>((ok) => {
  const at = () => (s.address() as AddressInfo).port;
  if (s.listening) ok(at()); else s.once('listening', () => ok(at()));
});

export async function apiBoardFor() {
  const { app } = await import('../server/main.ts');
  const { sql: serverSql } = await import('../server/db.ts');
  const { closeWorker } = await import('../server/worker.ts');
  // #4942: server/db.ts fixes its pool's address when it is first imported. A test that imports server code above
  // ./helpers.ts gets the default board database, so say so here, before anything is served from it
  const at = serverSql.options, want = new URL(TEST_URL);
  assert.deepEqual([String(at.port[0]), at.database], [want.port, want.pathname.slice(1)],
    'the in-process server\'s pool is not the test database: import ./helpers.ts before anything that imports server code');
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  const inner = await port(server);

  let lose: ((fn: string, result: unknown) => boolean) | null = null, cut = false, bad = false, busy = '', gone = false;
  const streams = new Set<http.ServerResponse>(), live = new Set<http.ServerResponse>();
  const seen: string[] = []; // the function of each call, as it arrived
  // each call with when it arrived and how it was answered (a 429 keeps the board's words), for the load test (#4931)
  const calls: { fn: string; at: number; status: number; error?: string }[] = [];
  type Hold = { fn: string; claimed: boolean; released: boolean; resume?: () => void };
  const holds: Hold[] = [], requests: Hold[] = [];
  const holdOnce = (list: Hold[], fn: string) => {
    const h: Hold = { fn, claimed: false, released: false };
    list.push(h);
    return { waiting: () => !!h.resume, release: () => {
      if (h.released) return;
      h.released = true;
      const at = list.indexOf(h);
      if (at >= 0) list.splice(at, 1);
      h.resume?.();
    } };
  };
  let inFlight = 0, peak = 0;
  const proxy = http.createServer(async (req, res) => {
    const fn = /^\/w\/v1\/call\/(\w+)$/.exec(req.url ?? '')?.[1];
    const stream = req.url!.startsWith('/w/v1/events');
    // the proxy's own 502, with none of the board's headers: what it answers while the board's container is recreated
    if (gone) { req.resume(); return void res.writeHead(502).end('bad gateway\n'); }
    if (stream && cut) return void req.socket.destroy();
    if (stream && bad) return void res.writeHead(502).end('bad gateway\n');
    if (fn) seen.push(fn);
    const record = fn ? { fn, at: Date.now(), status: 0 } as (typeof calls)[number] : null;
    if (record) {
      calls.push(record);
      peak = Math.max(peak, ++inFlight);
      res.on('close', () => inFlight--);
    }
    if (fn && fn === busy) {
      busy = '';
      req.resume();
      return void res.writeHead(429, { 'x-cb-proto': '1' }).end(JSON.stringify({ ok: false, error: 'too many calls in flight' }));
    }
    const pending = requests.find((h) => h.fn === fn && !h.claimed);
    if (pending) {
      pending.claimed = true;
      // No backend request exists yet: even SQL that changes a session has not run.
      await new Promise<void>((resume) => { pending.resume = resume; });
      if (req.destroyed || res.destroyed) return;
    }
    const forward = http.request({ host: '127.0.0.1', port: inner, path: req.url, method: req.method, headers: req.headers }, (back) => {
      if (record) record.status = back.statusCode!;
      if (record && back.statusCode === 429) {
        let words = '';
        back.on('data', (d) => { words += d; });
        back.on('end', () => { try { record.error = JSON.parse(words).error; } catch {} });
      }
      const hold = holds.find((h) => h.fn === fn && !h.claimed);
      if (hold) hold.claimed = true;
      if (fn && (lose || hold)) {
        let text = '';
        back.on('data', (d) => { text += d; });
        back.on('end', () => {
          // the board has done the call; the worker never hears it
          if (lose?.(fn, JSON.parse(text).result)) { lose = null; return void req.socket.destroy(); }
          const reply = () => { res.writeHead(back.statusCode!, back.headers).end(text); };
          if (hold && !hold.released) hold.resume = reply;
          else reply();
        });
        return;
      }
      if (stream && back.statusCode === 200) {
        live.add(res);
        res.on('close', () => live.delete(res));
      }
      res.writeHead(back.statusCode!, back.headers);
      back.pipe(res);
    });
    forward.on('error', () => res.destroy());
    if (stream) {
      streams.add(res);
      res.on('close', () => { streams.delete(res); forward.destroy(); });
    }
    req.pipe(forward);
  });
  proxy.listen(0, '127.0.0.1');
  const outer = await port(proxy);

  return {
    seen,
    calls,
    /** The most calls the workers had out at once, those the board refused too, since resetPeak. */
    peakInFlight: () => peak,
    resetPeak: () => { peak = inFlight; },
    url: `http://127.0.0.1:${outer}`,
    /** The next call of this function is refused as one too many (429): the board does not run it. */
    refuseOnce: (fn: string) => { busy = fn; },
    /** How many notice streams the board has open now. */
    liveStreams: () => live.size,
    /** The reply of the next call this says yes to is lost, after the board has run it. */
    loseReply: (which: (fn: string, result: unknown) => boolean) => { lose = which; },
    /** The next reply of this function waits after the board ran it, until release. Other calls still work. */
    holdReply: (fn: string) => holdOnce(holds, fn),
    /** The next request of this function waits before reaching the board or executing any SQL, until release. */
    holdRequest: (fn: string) => holdOnce(requests, fn),
    /** Ends every open stream and refuses new ones, until restoreStreams. */
    cutStreams: () => { cut = true; for (const s of streams) s.destroy(); },
    /** Answers every notice stream 502, as a proxy that cannot pass it does, until restoreStreams. Calls still work. */
    failStreams: () => { bad = true; for (const s of streams) s.destroy(); },
    restoreStreams: () => { cut = bad = false; },
    /** Every call and stream is answered 502, as while the board restarts behind its proxy, until up. */
    down: () => { gone = true; for (const s of streams) s.destroy(); },
    up: () => { gone = false; },
    /** The environment of a worker process on this board, with `key` installed in dir. It names no database. */
    env(key: string, dir: string, kind: Kind = 'runner'): Record<string, string | undefined> {
      installKey(kind, key, `http://127.0.0.1:${outer}`, { CB_KEY_DIR: dir });
      const env = { CB_BOARD_URL: `http://127.0.0.1:${outer}`, CB_KEY_DIR: dir, CB_DATABASE_URL: undefined };
      // before any process starts with it: a worker that fell back to a database could reach one that is not the test's
      assert.equal(chooseTransport(kind, env, () => undefined).mode, 'api');
      return env;
    },
    async close() {
      proxy.closeAllConnections();
      proxy.close();
      (server as http.Server).closeAllConnections();
      server.close();
      await closeWorker();
      await serverSql.end();
    },
  };
}
