// #6233: stopping the runner (to load a runner.json change or a release) used to abort every running job, which the board
// then ended "runner restarted". A first signal, or a request (cb runner --drain), now drains: no new job is claimed, the
// running ones finish and report, and the runner exits when none runs. A second signal stops them, as the first one did.
// Pure state, so a test reaches it: runner.ts runs on import.
import net from 'node:net';
import { join } from 'node:path';

/** Whether something answers on host:port within 3 s: a runner's log server, for the supervisor (is the port still held?) and
 *  for `cb runner --drain` (does a runner run here at all?). */
export const portHeld = (host: string, port: number) => new Promise<boolean>((ok) => {
  const s = net.connect({ host, port, timeout: 3_000 });
  s.once('connect', () => { s.destroy(); ok(true); });
  s.once('timeout', () => { s.destroy(); ok(false); });
  s.once('error', () => ok(false));
});

/** The file `cb runner --drain` writes in the runner's home: the running runner drains when it sees it. */
export const drainFile = (home: string) => join(home, 'drain');

export type DrainOps = {
  running: () => number; // jobs a slot still holds (its end is on the board once the slot is free)
  abortAll: () => void;
  exit: (code: number) => void;
  say: (m: string) => void;
  begin: () => void; // no claim from here on
};

export function createDrain(o: DrainOps) {
  let draining = false, aborting = false;
  const check = () => { if (draining && o.running() === 0) o.exit(0); };
  const begin = (why: string) => {
    draining = true;
    o.begin();
    const n = o.running();
    o.say(n ? `${why}: draining: no new jobs; ${n} running job(s) finish first (signal again to stop them now)` : `${why}: no job running, exiting`);
    check();
  };
  return {
    get draining() { return draining; },
    /** A signal: the first drains, the next stops the running jobs. */
    ask(why: string) {
      if (!draining) return begin(why);
      if (aborting) return;
      aborting = true;
      o.say(`${why}: stopping the running job(s) now`);
      o.abortAll();
      check();
    },
    /** A request (the drain file): drains once, and is never the second signal that stops the jobs. */
    request(why: string) { if (!draining) begin(why); },
    /** A slot was freed: the exit may be due. */
    ended: check,
  };
}
