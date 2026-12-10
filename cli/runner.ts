// The PC job runner daemon (#3600): `node cli/runner.ts`, started by `cb runner`. One per machine (the log server's
// port is the guard). It publishes this PC's recipe names to the board, claims queued jobs into its slots, runs them
// (cli/runner-job.ts), finishes them on the board and serves their logs to the peers in runner.json.
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, totalmem } from 'node:os';
import { join } from 'node:path';
import { connect, machine } from '../server/db.ts';
import { allAsideNote, excludedLanes, freeLane, LaneBench, loadConfig, type RunnerConfig } from './recipes.ts';
import { boardHello, boardStartSettings, startupCall, type Board } from './runner-board.ts';
import { apiBoard, call } from './board.ts';
import { chooseTransport, type Transport } from './transport.ts';
import { logTail } from './summary.ts';
import { finish, handBack, reap, runJob, stackGate } from './runner-job.ts';
import { isNetworkError, survive } from './survive.ts';
import { createDrain, drainFile } from './runner-drain.ts';
import { settleOrphans } from './runner-settle.ts';
import { freeMemoryMb, gb, memoryHeld, minFreeMbFor, needMb } from './free-memory.ts';
import { fillSlots } from './runner-claim.ts';
import { dockerGate, dockerProbe } from './runner-docker.ts';
import { createBeatWatch, RUNNER_BEAT_MS, RUNNER_BEAT_STALE_MS } from './runner-beat.ts';

const say = (m: string) => console.log(`${new Date().toISOString()} ${m}`);
// #3902: once up, a dropped board connection is logged and outlived, not an exit (anything else still exits); before
// ready() (runner_hello, listen) it still exits, so the supervisor restarts the runner
const survival = survive(say);
const CONFIG = process.env.CB_RUNNER_CONFIG || join(homedir(), '.claude-board', 'runner.json');
const HOME = process.env.CB_RUNNER_HOME || join(homedir(), '.claude-board', 'runner');
const LOGS = join(HOME, 'logs');
const KEEP_MS = 7 * 86_400_000;

let cfg: RunnerConfig, configText = '';
try { configText = readFileSync(CONFIG, 'utf8'); cfg = loadConfig(configText); } catch (e: any) {
  console.error(`runner config ${CONFIG}: ${e?.message ?? e}`);
  process.exit(1);
}
const NAME = cfg.name ?? machine();
// Windows: a program started by name is never taken from the cwd (a slot clone's committed git.exe) before PATH
process.env.NoDefaultCurrentDirectoryInExePath = '1';
mkdirSync(LOGS, { recursive: true });
mkdirSync(join(HOME, 'state'), { recursive: true }); // slot install state and pid records

// Log server: GET /jobs/<id>/log[?tail=n], for the peers in runner.json only. Nothing else.
const server = http.createServer((req, res) => {
  const send = (code: number, body: string) => { res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8' }); res.end(body); };
  try { serve(req, res, send); } catch { // a malformed target, or a log pruned mid-read: never the daemon's end
    if (res.headersSent) res.destroy(); else send(404, 'not found\n');
  }
});
function serve(req: http.IncomingMessage, res: http.ServerResponse, send: (code: number, body: string) => void) {
  const peer = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
  if (!cfg.log.peers.includes(peer)) return send(403, 'this machine may not read job logs\n');
  const url = URL.parse(req.url ?? '/', 'http://runner');
  const id = url && /^\/jobs\/(\d+)\/log$/.exec(url.pathname)?.[1];
  const file = url && id ? join(LOGS, `${id}.log`) : '';
  if (req.method !== 'GET' || !file || !existsSync(file)) return send(404, 'not found\n');
  const tail = url!.searchParams.get('tail');
  if (tail !== null) {
    const n = Number(tail);
    if (!Number.isInteger(n) || n < 0) return send(400, 'tail must be a whole number\n');
    // ponytail: tail reads the log's last 1 MB, so a tail longer than that comes back short
    const lines = logTail(file).replace(/\r?\n$/, '').split(/\r?\n/);
    return send(200, n ? lines.slice(-n).join('\n') + '\n' : '');
  }
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
  createReadStream(file).on('error', () => res.destroy()).pipe(res);
}
await new Promise<void>((ok) => {
  server.once('error', (e: any) => {
    console.error(e?.code === 'EADDRINUSE' ? 'a runner is already running on this machine' : `log server: ${e?.message ?? e}`);
    process.exit(1);
  });
  server.listen(cfg.log.port, cfg.log.host, ok);
});

// Before any job: kill what a runner that died left running in the slots (git, installs, steps), so nothing races the
// next job in the same slot. On a signal, owned jobs finish their own cleanup through the child handles instead.
const STATE = join(HOME, 'state');
// Set before asynchronous signal cleanup: no new job may start while the old roots are being reaped.
let stopping = false, beatStale = false;
// slot number → job; a DB job also holds one of this runner's private lanes.
const slots = new Map<number, { id: number; lane?: number; stop: AbortController }>();
let claiming = false, again = false, lostClaim = false, asideSaid = false;
// #6233: the processes of jobs a stop aborted may still be dying at the first start after it, so look again for a while
const unreaped = () => readdirSync(STATE).some((name) => name.endsWith('.pids'));
const settled = await settleOrphans({ reap: () => reap(STATE, say), left: unreaped, say, waitMs: 30_000, everyMs: 3_000 });
if (settled.reaped) say(`killed ${settled.reaped} process(es) the last run left behind`);
if (settled.unsettled) {
  say('orphan cleanup unconfirmed after 30 s; records kept and no jobs started. Retry: cb runner');
  process.exit(1);
}
// #6233: a first signal, or a drain request (cb runner --drain), stops claiming and lets the running jobs finish; a second
// signal stops them, as the first one used to. No job is cut by a restart for a runner.json change or a release.
const DRAIN = drainFile(HOME);
rmSync(DRAIN, { force: true }); // a request left from before this start is not for it

// the version covers all of the runner's own code
const VERSION = createHash('sha1')
  .update([import.meta.filename, ...['runner-job.ts', 'runner-docker.ts', 'runner-reap.ts', 'process-output.ts', 'recipes.ts', 'summary.ts', 'runner-board.ts', 'board.ts', 'transport.ts', 'free-memory.ts', 'runner-claim.ts', 'runner-beat.ts'].map((f) => join(import.meta.dirname, f))].map((f) => readFileSync(f, 'utf8')).join('\0'))
  .digest('hex').slice(0, 7);
// #3222 S4: a board address with this machine's runner key (cli/transport.ts) puts the runner on the worker API, and
// then it opens no database connection; else it connects to the database as before. The job env never gets either.
let via: Transport;
try { via = chooseTransport('runner'); } catch (e: any) {
  console.error(e?.message ?? e);
  process.exit(1);
}
const sql = via.mode === 'db' ? connect(undefined, { app: `cb-runner/${VERSION}`, max: 4 }) : null;
const api = via.mode === 'api' ? apiBoard({ url: via.url, keyFile: via.keyFile, code: VERSION, kind: 'runner' }) : null;
const board: Board = (fn, args) => call(fn, args, api ?? sql); // every read and write
const beatWatch = createBeatWatch({ onStale: () => {
  beatStale = stopping = true;
  say(`no successful board heartbeat for ${RUNNER_BEAT_STALE_MS / 60_000} minutes; stopping jobs and exiting for restart`);
  for (const slot of slots.values()) slot.stop.abort();
  if (!slots.size && !claiming) process.exit(1);
  setTimeout(() => process.exit(1), 15_000);
} });
if (api) {
  // the board holds every call to the key's runner: say so now, not as a refusal of every claim
  const who = await startupCall(api.hello());
  if (who.kind !== 'runner' || who.runner !== NAME) {
    console.error(`this machine's runner key is ${who.kind === 'runner' ? `runner ${who.runner}'s` : `a ${who.kind} key`}, and this runner is ${NAME}: install the key the owner issued for it (cb key install runner)`);
    process.exit(1);
  }
}
// #4527: Ahmed's slot setting on the board wins over runner.json's, read once here: a higher one takes this restart (a new
// slot's first job clones it fresh); a lower one cb.job_claim applies at once. The counts run go back in runner_hello
// (cli/runner-board.ts: a setting runner.json cannot take, or a board older than this runner, keeps runner.json's).
const hello = await boardHello(board, NAME, `http://${cfg.log.host}:${cfg.log.port}`, configText, cfg, say);
cfg = hello.cfg;
const { fromBoard, started } = hello;
setInterval(() => {
  board('runner_beat', { runner: NAME }).then(() => beatWatch.beat()).catch((e: any) => say(`beat failed: ${e?.message ?? e}`));
}, RUNNER_BEAT_MS);
// #6673: no DB-lane job starts while free memory is under this (runner.json minFreeMb; else 16 GB, or a quarter of the
// machine's memory when that is less; 0: no check, as for a runner with no DB recipe). Read at each claim that could take a DB
// job, and again in its stack turn
const offersDb = Object.values(cfg.projects).some((p) => Object.values(p.repos).some((r) => Object.values(r.recipes).some((x) => x.db)));
const MIN_FREE_MB = offersDb ? minFreeMbFor(cfg.minFreeMb, totalmem()) : 0;
const memHeld = () => memoryHeld(freeMemoryMb(), MIN_FREE_MB);
if (hello.ended) say(`${hello.ended} job(s) left running by the last run ended as runner restarted`);
// #4710: this runner's DB test stacks start at least this many seconds apart (the board's stack_gap_set, else 30)
const { stackGap } = await boardStartSettings(board, NAME, say);
let exiting = false, drainReported = false, reportingDrain = false;
async function reportDrain(finished: boolean) {
  if (!started || (!finished && (reportingDrain || drainReported))) return;
  if (!finished) reportingDrain = true;
  try {
    await board('runner_drain', { runner: NAME, started, finished });
    drainReported = true;
  } catch (e: any) {
    say(`could not report runner ${finished ? 'exit' : 'drain'}: ${e?.message ?? e}`);
  } finally {
    if (!finished) reportingDrain = false;
  }
}
const drain = createDrain({
  running: () => slots.size + (claiming ? 1 : 0), // a claim in flight may still return a job
  abortAll: () => { for (const slot of slots.values()) slot.stop.abort(); },
  exit: (code) => {
    if (exiting) return;
    exiting = true;
    // An unreachable board must not hold up a restart after the jobs finish.
    setTimeout(() => process.exit(code), 3_000).unref();
    void reportDrain(true).finally(() => process.exit(code));
  },
  say,
  begin: () => { stopping = true; void reportDrain(false); },
});
for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => drain.ask(s));
setInterval(() => { if (existsSync(DRAIN)) drain.request('drain requested'); }, 2_000);
const stackTurn = stackGate(stackGap * 1000);
// #6424: a DB lane whose host port Windows keeps out of reach (an excluded port range, often reserved by Hyper-V at boot) gets
// no job in this run: docker could never bind it. Read once; a range that appears later is #6368's taken port (set aside a while)
const shut = process.platform !== 'win32' ? [] : excludedLanes(cfg, (() => {
  try { return spawnSync('netsh', ['int', 'ipv4', 'show', 'excludedportrange', 'protocol=tcp'], { encoding: 'utf8', timeout: 10_000, windowsHide: true }).stdout ?? ''; } catch { return ''; }
})());
for (const x of shut) say(`DB lane ${x.lane} is set aside for this run: its port ${x.port} is in a Windows excluded port range (${x.range}; netsh int ipv4 show excludedportrange protocol=tcp)`);

const prune = () => {
  try {
    for (const f of readdirSync(LOGS)) {
      try { const p = join(LOGS, f); if (statSync(p).mtimeMs < Date.now() - KEEP_MS) rmSync(p); } catch {}
    }
  } catch (e: any) { say(`log cleanup failed: ${e?.message ?? e}`); }
};
prune();
setInterval(prune, 86_400_000);

// #6368: a DB lane whose host port another process holds is not given a job for this long (in memory: a restart forgets it)
const LANE_ASIDE_MS = 10 * 60_000;
const bench = new LaneBench(LANE_ASIDE_MS);
// #6745: a claim that may take a DB job asks Docker first (cached, backed off while down); a runner with no DB recipe never asks
const hasDb = Object.values(cfg.projects).some((p) => Object.values(p.repos).some((r) => Object.values(r.recipes).some((x) => x.db)));
const docker = dockerGate({
  // docker version asks the engine for its version only: about 0.2 s against docker info's 1 s, and exits 1 when the engine does not answer
  probe: dockerProbe(['docker', 'version', '--format', '{{.Server.Version}}'], 15_000, HOME),
  say,
  tell: async (up) => { await board('runner_docker', { runner: NAME, up }); },
  wake: () => { claim(); },
});

function start(slot: number, j: any, lane: number | undefined) {
  const stop = new AbortController();
  slots.set(slot, { id: Number(j.id), lane, stop });
  say(`job #${j.id} started in slot ${slot}${lane === undefined ? '' : `, DB lane ${lane}`}`);
  // #6430: the board decides whether a newer job covers a job whose branch moved on. Any failure (a board from before job_supersede
  // answers 42883, a refusal, the network) runs the job as it always did: never a lost claim or a misleading end
  const supersede = async (branch: string, tip: string): Promise<'superseded' | 'run' | 'gone'> => {
    try {
      const a = await board('job_supersede', { id: Number(j.id), runner: NAME, branch, tip, claim_no: Number(j.claim_no) });
      return a === 'superseded' || a === 'gone' ? a : 'run'; // gone: the board already ended or moved the job: nothing to start
    } catch (e: any) {
      say(`job #${j.id}: could not ask the board whether a newer job covers it (${e?.message ?? e}); running it`);
      return 'run';
    }
  };
  // #6652: the base and head a PR job's merge was built from, for merge-on-green. A failure (a board from before job_set_merge, the
  // network) is said and the job runs on: a job with none recorded is simply no proof of a merge
  const recordMerge = async (base: string, head: string) => {
    try {
      if (await board('job_set_merge', { id: Number(j.id), runner: NAME, base, head, claim_no: Number(j.claim_no) }) !== true) say(`job #${j.id}: the board did not record its merge (the job is no longer running here)`);
    } catch (e: any) { say(`job #${j.id}: could not record its merge on the board (${e?.message ?? e}); running it`); }
  };
  // #6676: a ref job's commit, recorded for the page and the result. Best effort: a board from before job_resolved, or a refusal,
  // only leaves the zeros showing; the job runs either way
  const resolved = async (sha: string) => {
    try { await board('job_resolved', { id: Number(j.id), runner: NAME, sha, claim_no: Number(j.claim_no) }); }
    catch (e: any) { if (e?.code !== '42883') say(`job #${j.id}: could not record the commit it runs (${e?.message ?? e})`); }
  };
  const work = runJob(j, { cfg, home: HOME, slot, lane, stop: stop.signal, stackTurn, supersede, resolved, recordMerge, memHeld: MIN_FREE_MB > 0 ? memHeld : undefined, name: NAME });
  work
    .then(async (r) => {
      if (!r) return say(`job #${j.id} cancelled`);
      if (r.superseded) return say(`job #${j.id} superseded: ${r.summary}; the board ended it, nothing was run`); // #6430: the board holds its end
      if (r.requeue) {
        if ('docker' in r.requeue) docker.lost(); // #6745: Docker is down: claim no DB job until it answers, and queue this one again
        else if ('origin' in r.requeue) { /* #7420: origin did not answer: queue it again for another runner; no lane is at fault */ }
        // #6673: held from now on, so DB jobs start again only 1 GB over the minimum (rv455); too little free memory is the
        // machine's, not the lane's: the claim's memory check holds DB jobs instead
        else if (r.requeue.memory) memSaid = true;
        else { // #6368: its lane's host port is taken: set the lane aside, and queue the job again for another lane
          bench.add(r.requeue.lane);
          setTimeout(claim, LANE_ASIDE_MS + 1000); // the lane is offered again then, even when no notice, beat or job end asks before
        }
        if (await handBack(board, NAME, Number(j.id), Number(j.claim_no), r, say)) return;
      }
      const done = await finish(board, NAME, Number(j.id), Number(j.claim_no), r, say);
      if (done === 'gave-up') lostClaim = true; // its end did not reach the board: the next claim loop ends it (I1)
      say(`job #${j.id} ${r.superseded ? 'superseded' : r.state}${r.exit_code === null ? '' : ` (exit ${r.exit_code})`}${done === 'gone' ? '; the job had already ended on the board' : done === 'gave-up' ? '; the board did not take its end, the next start ends it' : ''}`);
    })
    .catch((e) => say(`job #${j.id}: ${e?.message ?? e}`))
    .finally(() => {
      slots.delete(slot); drain.ended(); claim();
      if (beatStale && !slots.size && !claiming) process.exit(1);
    });
}

// One claim loop at a time: a notice, the beat and a job's end can all ask at once.
// #6673: whether DB jobs are held for memory (said once per stretch), what the board last took (whole GB, so a few MB up or
// down is no news) and the last error telling it (said once: a board from before cb.runner_memory refuses every call)
let memSaid = false, memTold: string | null = null, memErr = '';
async function tellMemory(free: number | null, need: number) {
  const key = free === null ? null : `${Math.round(free / 1024)}/${need}`;
  if (key === memTold) return;
  try {
    await board('runner_memory', { runner: NAME, free_mb: free, min_mb: free === null ? null : need });
    memTold = key; memErr = '';
  } catch (e: any) {
    const m = String(e?.message ?? e);
    if (m !== memErr) say(`could not tell the board why DB jobs wait (runner_memory: ${m}); the runner still holds them`);
    memErr = m;
  }
}
async function claim() {
  if (stopping) return;
  if (claiming) { again = true; return; }
  claiming = true;
  try {
    // a claim that failed on the network may have committed: end what no slot holds (review I1), before claiming more
    if (lostClaim) {
      const n = await board('runner_reconcile_held', { runner: NAME, held: [...slots.values()].map((s) => s.id) });
      lostClaim = false;
      if (n) say(`${n} job(s) claimed while the board connection dropped ended: no slot was running them`);
    }
    const round = { db: false }; // #6673: one DB job a round while the memory check is on (cli/runner-claim.ts)
    do {
      again = false;
      // #6673: a DB job is left for another runner while free memory is under the minimum (1 GB over it once held). Read once a
      // pass whatever the slots and lanes, so what the board shows stays true when none is free (rv455)
      let dbOk = true;
      if (MIN_FREE_MB > 0) {
        const freeMb = freeMemoryMb(), held = memoryHeld(freeMb, MIN_FREE_MB, memSaid);
        if (!!held !== memSaid) say(held ? `${held}: no DB job starts here until it frees; other runners take them` : 'free memory is back over the minimum: DB jobs start again');
        memSaid = !!held;
        await tellMemory(held ? freeMb : null, freeMb < MIN_FREE_MB ? MIN_FREE_MB : needMb(MIN_FREE_MB, true));
        dbOk = !held;
      }
      await fillSlots({
        freeSlot: () => Array.from({ length: cfg.slots }, (_, i) => i + 1).find((s) => !slots.has(s)),
        freeLane: () => {
          const aside = [...new Set([...bench.lanes(), ...shut.map((x) => x.lane)])];
          const why = allAsideNote(aside, cfg.dbLanes, LANE_ASIDE_MS / 60_000);
          if (why && !asideSaid) say(why);
          asideSaid = why !== null; // once per stretch of every lane being set aside, not on every claim
          return freeLane([...slots.values()].flatMap((s) => s.lane === undefined ? [] : [s.lane]), cfg.dbLanes, aside);
        },
        dbOk, onePerRound: MIN_FREE_MB > 0, stopping: () => stopping,
        // #6745: Docker is asked only for a claim that may otherwise take a DB job
        claim: async (allowDb) => board('job_claim', { runner: NAME, allow_db: allowDb && hasDb && await docker.ok() }),
        start,
      }, round);
    } while (again);
  } catch (e: any) {
    say(`claim failed: ${e?.message ?? e}`); // the next notice or beat retries
    if (isNetworkError(e)) lostClaim = true;
  } finally {
    claiming = false;
    drain.ended();
    if (beatStale && !slots.size) process.exit(1);
  }
}

async function cancels() {
  const ids = [...slots.values()].map((s) => s.id);
  if (!ids.length) return;
  try {
    for (const { id } of await board('jobs_cancelled', { ids })) {
      for (const s of slots.values()) if (s.id === Number(id)) s.stop.abort();
    }
  } catch (e: any) {
    say(`cancel check failed: ${e?.message ?? e}`);
  }
}

const tick = () => { cancels(); claim(); };
// Both tick on every notice, and again each time they (re)connect, when notices may have been missed. A stream the
// board refuses (the key revoked) is tried again: the key file is read for every request, so a new key needs no restart.
const follow = (listening: () => void) => {
  api!.events(['cb_jobs'], () => { listening(); tick(); }, { refused: (e) => {
    say(`the board refused the notice stream (${e.message}): trying again in 30 s`);
    setTimeout(() => follow(listening), 30_000);
  } });
};
if (sql) {
  // A black-holed LISTEN must not keep the runner from installing its heartbeat loop.
  void sql.listen('cb_jobs', tick, tick).catch((e: any) => say(`notice listener failed: ${e?.message ?? e}; polling continues`));
}
else {
  // Never waited for: a proxy may fail or buffer /w/v1/events while every call works, and the runner then still beats
  // and looks for work every 30 s. The client retries without a word, so say it here.
  let opened = false;
  follow(() => { opened = true; });
  setTimeout(() => {
    if (!opened) say('the board\'s notice stream has not opened in 10 s: looking for work every 30 s, and still trying it. If this stays, check that the proxy passes /w/v1/events unbuffered');
  }, 10_000);
}
setInterval(() => {
  if (stopping && !exiting) void reportDrain(false);
  tick();
}, RUNNER_BEAT_MS);
say(`runner ${NAME} up (cb-runner/${VERSION}${api ? ', on the worker API' : ''}), ${cfg.slots} slots and ${cfg.dbLanes} DB lane(s)${fromBoard ? ' (the board\'s setting)' : ''}, test stacks ${stackGap} s apart, ${MIN_FREE_MB > 0 ? `DB jobs start while ${gb(MIN_FREE_MB)} GB of memory is free` : 'no free-memory check for DB jobs'}, logs on http://${cfg.log.host}:${cfg.log.port}`);
survival.ready();
