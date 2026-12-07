// #6745: the runner claims a DB job only while the Docker engine answers. With Docker Desktop not running, a runner that claimed
// DB jobs ended each one "Docker is not running" within seconds and took the next: a whole queue of DB jobs lost. The gate asks
// Docker before a claim that may take a DB job, keeps the answer a few seconds (no probe per claim under load), and while Docker is
// down: says so once in the pane and once to the board, asks again with backoff (a timer wakes a claim pass, so a queued DB job
// starts once Docker answers, without waiting for a notice), and says so again when Docker answers. Plain jobs claim on throughout.
import { execFile } from 'node:child_process';

export type DockerGate = {
  /** May this runner claim a DB job now? The cached answer while fresh, else one probe (shared by callers at once). */
  ok(): Promise<boolean>;
  /** A job found Docker gone: close the gate now, without a probe (once per down stretch). */
  lost(): void;
};

type Opts = {
  probe: () => Promise<boolean>;
  say: (m: string) => void;
  /** Tells the board (cb.runner_docker): false once a stretch starts, true once it ends. A failure is said, never thrown. */
  tell: (up: boolean) => Promise<void>;
  /** A claim pass: called when a retry is due. */
  wake: () => void;
  now?: () => number;
  timer?: (f: () => void, ms: number) => void;
  okMs?: number;
  backoffMs?: number[];
};

export function dockerGate(o: Opts): DockerGate {
  const now = o.now ?? Date.now;
  const timer = o.timer ?? ((f, ms) => { setTimeout(f, ms).unref(); });
  const okMs = o.okMs ?? 10_000;
  const backoff = o.backoffMs ?? [5_000, 10_000, 20_000, 40_000, 60_000];
  let up: boolean | null = null; // null: not asked yet
  let until = 0, tries = 0;
  let asking: Promise<boolean> | null = null;
  const tell = (v: boolean) => {
    void Promise.resolve().then(() => o.tell(v))
      .catch((e: any) => o.say(`could not tell the board that Docker is ${v ? 'answering again' : 'not running'} (${e?.message ?? e}); the Runners page may not show it`));
  };
  const settle = (answer: boolean) => {
    if (answer) {
      if (up === false) { o.say('Docker answers again: DB jobs are claimed again'); tell(true); }
      up = true; tries = 0; until = now() + okMs;
      return;
    }
    const delay = backoff[Math.min(tries, backoff.length - 1)]!;
    tries++;
    until = now() + delay;
    if (up !== false) {
      o.say(`DB lanes paused: Docker is not running. Other jobs still run; DB jobs stay queued. Asking Docker again in ${delay / 1000} s, then less often (at most every ${backoff.at(-1)! / 1000} s)`);
      tell(false);
    }
    up = false;
    timer(o.wake, delay); // the next claim pass after the window asks again
  };
  return {
    ok() {
      if (up !== null && now() < until) return Promise.resolve(up);
      if (asking) return asking;
      asking = o.probe().catch(() => false).then((a) => { settle(a); return a; }).finally(() => { asking = null; });
      return asking;
    },
    lost() {
      if (up !== false) settle(false);
    },
  };
}

/** The probe: argv (`docker version`) exits 0 within ms. A program that is not there, a non-zero exit or a hang is down. */
export function dockerProbe(argv: string[], ms = 30_000, cwd?: string): () => Promise<boolean> {
  return () => new Promise((ok) => {
    try {
      execFile(argv[0]!, argv.slice(1), { timeout: ms, windowsHide: true, cwd, maxBuffer: 4 * 1024 * 1024 }, (e) => ok(!e));
    } catch { ok(false); }
  });
}
