// How the seat's relay reaches the board (#3222 S3 part 2b, page 3222 3.4 and 3.8): the database as before, or the
// worker API with this machine's key, where it opens no database connection and never falls back to one. A file of its
// own: relay.ts runs on import.
import { apiBoard } from './board.ts';
import { afterRefusal, withConnectRetry, type RetryOpts } from './connect-retry.ts';
import { chooseTransport, type Transport } from './transport.ts';
import { connect, databaseUrl } from '../server/db.ts';

// #5190: polls/marks must settle before the OS's dead-socket timeout. The server stops a blocked statement first;
// the client deadline also bounds a lost reply. Neither applies to the long-lived LISTEN connection.
export const RELAY_STATEMENT_TIMEOUT_MS = 15_000;
export const RELAY_QUERY_TIMEOUT_MS = 20_000;

/** board: what the relay's own calls run on. marks: the calls that record a push. forward: where the bridge sends cb's
 *  calls, with no retry of its own (cb has one). url: the address cb names to the bridge, so the two are on one board.
 *  db or api, never both. */
export function openRelayBoard(via: Transport, o: { app: string; code: string; queryTimeoutMs?: number; statementTimeoutMs?: number } & Pick<RetryOpts, 'sleep' | 'now' | 'random'>) {
  if (via.mode === 'db') {
    const listener = connect(undefined, { app: o.app, max: 1 });
    let queryDb: ReturnType<typeof connect> | undefined;
    const queries = { async unsafe(text: string, values: any[] = [], options: any = {}) {
      const db = queryDb ??= connect(undefined, { app: o.app, max: 1,
        statementTimeoutMs: o.statementTimeoutMs ?? RELAY_STATEMENT_TIMEOUT_MS });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([db.unsafe(text, values, options), new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            if (queryDb === db) queryDb = undefined;
            // Reject/retire this connection, never replay its query: a write may have committed before its reply was lost.
            void db.end({ timeout: 0 }).catch(() => {});
            reject(Object.assign(new Error('relay query reply timed out; outcome unknown'), { code: 'CB_NO_ANSWER' }));
          }, o.queryTimeoutMs ?? RELAY_QUERY_TIMEOUT_MS);
        })]);
      } finally { clearTimeout(timer); }
    } };
    const db = { listen: listener.listen.bind(listener),
      end: async (options?: { timeout?: number }) => { await Promise.allSettled([listener.end(options), queryDb?.end(options)]); } };
    return { board: queries as any, marks: queries as any, forward: queries as any, url: databaseUrl(), db, api: null };
  }
  const api = apiBoard({ url: via.url, keyFile: via.keyFile, code: o.code, replyTimeoutMs: RELAY_QUERY_TIMEOUT_MS });
  // a call the board did not take (too many at once from this machine's key, a restart) is sent again. A mark that is
  // lost has the same lines pushed again, so it is tried past the per-minute limit's window
  // (#6669: after its Retry-After plus a random spread, so a machine's relays refused together do not come back together)
  const again = (budgetMs: number) => withConnectRetry(api, { budgetMs, sleep: o.sleep, now: o.now, random: o.random });
  return { board: again(10_000), marks: again(75_000), forward: api as any, url: via.url, db: null, api };
}

/** #6669: when a check that failed reads again. A 429 that said when (Retry-After): then, plus the spread of afterRefusal;
 *  anything else 2, 4, 8 or 16 s after the 1st to 4th failure in a row (#4942). */
export function nextRead(e: any, failed: number, random: () => number = Math.random): number {
  return e?.code === 'CB_NOT_RUN' && e.retryAfter > 0 ? afterRefusal(e.retryAfter, random) : 1000 * 2 ** failed;
}

/** #6713: the board's "come back at" for a delivery receipt's marks, kept across flushes. A 429 that said when (Retry-After)
 *  closes the gate until then plus the spread of afterRefusal; every wakeup asks left() before its first call to the board, so
 *  a timer that fires sooner (check's 2 s retry) makes no call. close() is false for any other error. */
export function busyGate(now: () => number = Date.now, random: () => number = Math.random) {
  let until = 0;
  const left = () => Math.max(0, until - now());
  return {
    close(e: any): boolean {
      if (e?.code !== 'CB_NOT_RUN' || !(e.retryAfter > 0)) return false;
      until = Math.max(until, now() + afterRefusal(e.retryAfter, random));
      return true;
    },
    left,
    /** True while closed, after running save: the local write of a pending receipt needs no board, so it is never held back. */
    hold(save: () => void): boolean {
      if (left() <= 0) return false;
      save();
      return true;
    },
  };
}

/** #6669: the log line for a check the worker API refused for load (a 429): the board is busy, which is not a failure of the
 *  relay. null for any other error (logged as a failed check). */
export function refusedWords(e: any, waitMs: number): string | null {
  if (e?.code !== 'CB_NOT_RUN' || !(e.retryAfter > 0)) return null;
  const why = /\(429: ([^:)]+)/.exec(String(e.message))?.[1]?.trim();
  return `board busy (429${why ? `, ${why}` : ''}): reading again in ${Math.round(waitMs / 1000)} s`;
}

/** Why the running relay should restart, why it must not although new code waits, or null. It restarts for new code or
 *  for another way to the board that can be used (page 3222 3.8). Never into one that cannot (a board address with no
 *  key): the new relay would exit and leave the seat with none. */
export function restartFor(was: Transport, newCode: boolean, choose: () => Transport = () => chooseTransport('machine')):
  { restart: string } | { stay: string } | null {
  let now: Transport;
  try { now = choose(); } catch (e: any) { return newCode ? { stay: String(e?.message ?? e) } : null; }
  if (newCode) return { restart: 'relay code changed' };
  return JSON.stringify(now) === JSON.stringify(was) ? null : { restart: 'the way to the board changed' };
}

/** #3256: what an inbox read said of the seat's binding is kept only once the ping that read sent comes back. The two
 *  travel on different connections and either may be first: over the worker API the ping usually is. */
export function pingVouch<T>(vouched: (read: T) => void) {
  const waiting = new Map<number, { read?: T; heard?: true }>(); // by the read's number
  const settle = (n: number) => {
    const w = waiting.get(n);
    if (!w?.heard || w.read === undefined) return;
    for (const k of waiting.keys()) if (k <= n) waiting.delete(k); // older reads: superseded
    vouched(w.read);
  };
  return {
    sent(n: number) {
      waiting.set(n, {});
      for (const k of waiting.keys()) if (k <= n - 20) waiting.delete(k); // a failed read or a lost ping
    },
    read(n: number, value: T) { const w = waiting.get(n); if (w) { w.read = value; settle(n); } },
    heard(n: number) { const w = waiting.get(n); if (w) { w.heard = true; settle(n); } },
  };
}

/** cb._actor_ok for a machine key: over the worker API a delivery can be marked only for a name@<this machine>. */
export const ownSeatName = (name: string, machine: string) => /^[^\s@]+@[^\s@]+$/.test(name) && name.split('@')[1] === machine;

type Streams = Pick<ReturnType<typeof apiBoard>, 'events'>;

/** The board's notices for as long as the relay runs. Never awaited: a proxy may fail or buffer /w/v1/events while
 *  calls work, and the relay's 30 s read then still delivers; the client retries without a word, so it is said here. A
 *  stream the board refuses is tried again, so a replaced key needs no restart. */
export function followStream(api: Streams, channels: string[], on: (channel: string, data: string) => void,
  say: (m: string) => void, o: { quietMs?: number; againMs?: number } = {}) {
  const quietMs = o.quietMs ?? 10_000, againMs = o.againMs ?? 30_000;
  let opened = false, stream: { close: () => void }, later: NodeJS.Timeout | undefined;
  const open = () => {
    stream = api.events(channels, (channel, data) => { if (channel === 'listen') opened = true; on(channel, data); }, {
      refused: (e) => {
        say(`the board refused the notice stream (${e.message}): trying again in ${againMs / 1000} s`);
        later = setTimeout(open, againMs);
      },
    });
  };
  open();
  const quiet = setTimeout(() => {
    if (!opened) say(`the board's notice stream has not opened in ${quietMs / 1000} s: reading every 30 s, and still trying it. If this stays, check CB_BOARD_URL and the key with cb key check, and that the proxy passes /w/v1/events unbuffered`);
  }, quietMs);
  return { close: () => { clearTimeout(quiet); clearTimeout(later); stream.close(); } };
}
