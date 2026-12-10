// #3222 slice S5: the supervisor's lease, in place of a session advisory lock: one supervisor anywhere. A row on the board
// (cb.leases), taken for 180 s and renewed by its token, so it needs no database session of its own and works the same
// over an API. Renewed on its own timer, on a thread of its own, apart from the tick.
import { Worker } from 'node:worker_threads';
import { connect } from '../server/db.ts';
import { apiBoard, call } from './board.ts';
import { DeadlineError, withDeadline } from './deadline.ts';
import type { Runner } from './squad-up.ts';
import { chooseTransport, type Transport } from './transport.ts';

/** A maker of the supervisor's board connections, as every worker reaches the board (cli/transport.ts): the worker API
 *  with this machine's supervisor key, or the database. app is cb-supervisor/<version>: it names a database connection,
 *  and the API is told the version. */
export const supervisorBoard = (via: Transport, app: string) => (): any =>
  via.mode === 'db' ? connect(undefined, { app, max: 1 })
    : apiBoard({ url: via.url, keyFile: via.keyFile, code: app.slice(app.indexOf('/') + 1), kind: 'supervisor' });

export const RENEW_MS = 30_000;
// how long after the last renewal the lease is still counted on: the board gives 180 s, less room for a late answer
export const SURE_MS = 150_000;
const ANSWER_MS = 20_000;
// the two numbers the renewal thread shares with the main thread: counted on until (ms since 1970); 1 once refused
export const UNTIL = 0, REFUSED = 1;
const msg = (e: unknown) => ((e as Error)?.message ?? String(e)).trim();

/** A process of this machine is running: signal 0 only asks. EPERM is a process that exists but is not ours. */
export const pidAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; }
};

/** The holder a refused take names ("<machine> pid <n>") is a process of THIS machine (the one that holds mine) and is gone: its lease
 *  is of no use to anyone, and waiting out its 180 s only keeps the next start refused (#6356). Any other shape, or another machine's
 *  holder, is never judged here: a process table says nothing about them. A pid that was reused reads as alive: it waits, as before. */
export function holderGone(theirs: string, mine: string, alive: (pid: number) => boolean): boolean {
  const t = /^(.+) pid (\d+)$/.exec(theirs), m = /^(.+) pid \d+$/.exec(mine);
  return !!t && !!m && t[1] === m[1] && !alive(Number(t[2]));
}

export type Lease = {
  /** null: held now (taken or renewed); else why it is not ours. Throws when the board does not answer. */
  keep: () => Promise<string | null>;
  holds: () => boolean;
  /** the held lease's token, for the thread that renews it; null when not held */
  token: () => string | null;
  /** renewed lately enough that no other can have taken it */
  sure: () => boolean;
  /** until when that holds, ms since 1970 */
  sureUntil: () => number;
  /** null: given back (or not ours any more); else why the board could not be asked: the lease then runs out by itself */
  release: () => Promise<string | null>;
};

/** token: a lease just taken elsewhere (the renewal thread is given the main thread's). */
export function supervisorLease(o: { connect: () => any; holder: string; clock?: () => number; token?: string; sureMs?: number;
  alive?: (pid: number) => boolean; tookOver?: (from: string) => void }): Lease {
  const clock = o.clock ?? Date.now, sureMs = o.sureMs ?? SURE_MS;
  let sql = o.connect(), token: string | null = o.token ?? null, sureFrom = o.token ? clock() : -Infinity, givenBack = false;
  const ask = async (query: (s: any) => PromiseLike<any>) => {
    try { return await withDeadline(Promise.resolve(query(sql)), ANSWER_MS, 'the supervisor lease'); }
    catch (e) { // #4261: a query that hangs means a connection that may never error: drop it, ask on a fresh one
      if (e instanceof DeadlineError) { const old = sql; sql = o.connect(); old.end({ timeout: 0 }).catch(() => {}); }
      throw e;
    }
  };
  return {
    async keep() {
      if (givenBack) throw new Error('the supervisor lease was given back: this supervisor is stopping');
      const asked = clock(); // from before the question: the board's 180 s starts no earlier
      try {
        if (token) {
          if (!await ask((s) => call('lease_renew', { name: 'supervisor', token }, s))) return "the supervisor lease is no longer this supervisor's: another took it";
        } else {
          let r = await ask((s) => call('lease_take', { name: 'supervisor', holder: o.holder }, s));
          if (!r.token && holderGone(String(r.holder), o.holder, o.alive ?? pidAlive)) { // #6356: the holder's process is gone: take over
            const gone = String(r.holder);
            const again = await ask((s) => call('lease_take', { name: 'supervisor', holder: o.holder, gone }, s));
            if (again.token) { r = again; o.tookOver?.(gone); }
          }
          if (!r.token) return `another supervisor is running: ${r.holder} holds the lease, for ${r.left_s} s more unless it renews it`;
          token = r.token;
        }
      } catch (e: any) {
        // #4969: the board refused the supervisor key (401): end like a lost lease instead of retrying every 30 s
        if (e?.code === 'CB_KEY_REFUSED') return msg(e);
        throw e;
      }
      sureFrom = asked;
      return null;
    },
    holds: () => token !== null,
    token: () => token,
    sure: () => clock() < sureFrom + sureMs,
    sureUntil: () => sureFrom + sureMs,
    async release() { // at exit: the next start need not wait the lease out. A board that is away: it runs out by itself
      const mine = token;
      givenBack = true; token = null; // at once: neither the timer nor the loop asks for it while it goes
      let why: string | null = null;
      if (mine) await ask((s) => call('lease_release', { name: 'supervisor', token: mine }, s)).catch((e) => { why = msg(e); });
      await sql.end({ timeout: 5 }).catch(() => {});
      return why;
    },
  };
}

/** The renewal on its own timer. The board saying the lease is not ours: the tick is aborted, then lost (which exits). A
 *  board that does not answer is not that (a restart, a deploy): asked again next time, and the tick is aborted once the
 *  lease can no longer be counted on. Answers the function that stops it. */
export function keepAlive(lease: Lease, o: { every?: number; silent?: () => boolean; kept?: () => void; abort: () => void; lost: (why: string) => void; say: (line: string) => void }) {
  const every = o.every ?? RENEW_MS;
  let asking = false, quiet = false, failing = false; // failing: the outage that was said (#7332: said once, and again when it ends)
  const timer = setInterval(async () => {
    if (asking || !lease.holds()) return;
    if (o.silent?.()) { // the one it renews for is hung: the lease runs out, so another can take over
      if (!quiet) { o.say("nothing from the supervisor's main thread for too long: the lease is not renewed until it speaks again"); o.abort(); }
      quiet = true;
      return;
    }
    quiet = false;
    asking = true;
    try {
      const why = await lease.keep();
      if (why) { clearInterval(timer); o.abort(); o.lost(why); } else { o.kept?.(); if (failing) { failing = false; o.say('the supervisor lease is renewed again'); } }
    } catch (e) {
      if (!failing) o.say(`the supervisor lease was not renewed (${msg(e)}): trying again in ${Math.round(every / 1000)} s`);
      failing = true;
      if (!lease.sure()) o.abort();
    } finally { asking = false; }
  }, every);
  return () => clearInterval(timer);
}

/** keepAlive on a thread of its own, for a held lease's token. A seat's start holds the main thread (its herdr calls and
 *  pauses are synchronous), longer than the lease lasts when the first prompt stalls. It renews only while the main
 *  thread speaks (beat(), which gets through even from a thread about to be held): after silentMs with no word it stops,
 *  until the next one. What the thread reports is acted on when the main thread is free again. A thread that fails or
 *  ends is a lease nobody renews: abort, then lost. After stop() nothing is reported. */
export function keepAliveApart(token: string, o: { app: string; via?: Transport; every?: number; silentMs: number; sureMs?: number; abort: () => void; lost: (why: string) => void; say: (line: string) => void }) {
  const via = o.via ?? chooseTransport('supervisor'); // here, so that no key fails the caller, not the thread
  const shared = new BigInt64Array(new SharedArrayBuffer(2 * BigInt64Array.BYTES_PER_ELEMENT));
  Atomics.store(shared, UNTIL, BigInt(Date.now() + (o.sureMs ?? SURE_MS))); // the lease was taken just now
  const thread = new Worker(new URL('./lease-worker.ts', import.meta.url),
    { workerData: { token, app: o.app, via, every: o.every, silentMs: o.silentMs, sureMs: o.sureMs, shared } }); // via names the key's file, never the key
  let over = false;
  const gone = (why: string) => { if (over) return; over = true; o.abort(); o.lost(why); };
  thread.on('message', ([what, line]: [string, string]) => {
    if (over) return;
    if (what === 'abort') o.abort();
    else if (what === 'say') o.say(line);
    else { over = true; o.lost(line); }
  });
  thread.on('error', (e) => gone(`the lease renewal thread failed: ${msg(e)}`));
  thread.on('exit', (code) => gone(`the lease renewal thread ended (${code})`));
  return {
    beat: () => { thread.postMessage('beat'); },
    // read from the memory the thread writes, so it answers while this thread is held. Until-times only move with a
    // renewal that answered, and run out before the board lets another take the lease
    sure: () => !over && Atomics.load(shared, REFUSED) === 0n && Date.now() < Number(Atomics.load(shared, UNTIL)),
    stop: async () => { over = true; await thread.terminate(); },
  };
}

/** Every herdr call of the supervisor goes through this: a word to the renewal thread, then the question whether the
 *  lease still stands. While a seat's start holds the main thread, what the thread reports waits in the queue, so each
 *  call asks for itself. One made per tick: once refused, it stays refused, so a tick that was stopped does not go on
 *  half done when the lease comes back. A call already running is not cut off. No renewal (a dry run): as it is. */
export function fenced(run: Runner, renewal: () => { beat(): void; sure(): boolean } | undefined): Runner {
  let refused = false;
  return (m, args, timeout) => {
    const r = renewal();
    if (r) {
      r.beat();
      refused ||= !r.sure();
      if (refused) throw new Error('the supervisor lease cannot be counted on: no herdr call is made');
    }
    return run(m, args, timeout);
  };
}

/** Stopped by hand (Ctrl-C, SIGTERM, a closed pane): the tick is aborted and the lease given back, so the next start need not wait it
 *  out. The handler stays: a second Ctrl-C while the lease is going back (the pane's prompt may already be back) used to meet a
 *  once-handler that was spent, and Node's default ended the process before the release landed (#6356). A release that fails is said,
 *  and one that hangs is cut at capMs: the process ends either way. */
export function stopOnSignals(o: { proc: { on: (sig: any, fn: () => void) => unknown }; giveBack: () => Promise<string | null>; abort: () => void;
  say: (line: string) => void; exit: (code: number) => void; capMs?: number; signals?: string[] }) {
  let stopping = false;
  const onStop = () => {
    if (stopping) { o.say('still giving the lease back: one moment'); return; }
    stopping = true;
    o.say('stopping: giving the lease back');
    o.abort();
    const cap = o.capMs ?? 25_000;
    const timer = setTimeout(() => { o.say(`giving the lease back did not finish within ${Math.round(cap / 1000)} s: it runs out by itself`); o.exit(1); }, cap);
    timer.unref?.();
    o.giveBack().then((why) => {
      if (why) o.say(`could not give the lease back (${why}): the next start takes it over once this process is gone, or when it runs out`);
    }, (e) => o.say(`could not give the lease back (${msg(e)}): the next start takes it over once this process is gone, or when it runs out`))
      .finally(() => { clearTimeout(timer); o.exit(0); });
  };
  for (const sig of o.signals ?? ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) o.proc.on(sig, onStop);
}
