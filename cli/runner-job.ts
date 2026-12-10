// One runner job (#3600): re-check the row, bring the slot's clone to the sha, install when the lockfile changed, run
// the recipe's steps and finally steps, and build the board summary. The daemon (cli/runner.ts) claims and finishes.
import { spawn, type ChildProcess } from 'node:child_process';
import {
  closeSync, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync, writeSync,
} from 'node:fs';
import { tmpdir, uptime } from 'node:os';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { pgCtl } from '../db/pg.ts';
import type { Board } from './runner-board.ts';
import { checkParams, expand, jobCwd, jobEnv, missingPaths, recipeFolder, relPaths, REVIEW, type Review, type RunnerConfig } from './recipes.ts';
import { agentPrompt, agentsJson, AGENT_MAX, dropSecretFiles, claudeCommand, claudeReviewArgs, DIFF_FILE, DIFF_MAX, FILE_MAX, readAnswer, reviewAsk, reviewNote } from './runner-review.ts';
import { childEnv, SECRET } from './triage-agent.ts';
import { dropLinks } from './slot-links.ts';
import { afterCounts, cut, mask, nothingRan, summarize, TestCounts } from './summary.ts';
import { retryEbusy } from './test-retry.ts';
import { processOutput, PROCESS_INSPECT_MS } from './process-output.ts';
import { reapWindows, stopOwnedWindows, type ReapRoot } from './runner-reap.ts';
import { FETCH_WAITS_MS, fetchOrigin, mergeOnMain, onOriginBranch, pullMissing } from './runner-merge.ts';

const WIN = process.platform === 'win32';
const SHA = /^[0-9a-f]{7,40}$/;
const GIT_MS = 600_000, FINALLY_MS = 300_000, DOCKER_MS = 60_000, TAIL = 1_048_576;

// #6186: one lock per project/repo cache, so slots that start together on a runner with no clone of the repo make ONE network
// clone (the cache) and the rest wait, then clone from it locally. Before, each full-cloned a big repo from origin at the same
// moment: the clones starved one another, every job ended "could not fetch from origin", and each freed slot started another.
// In memory: a runner is one process, and its slots are this process's callers.
const cacheLocks = new Map<string, Promise<unknown>>();
// #6210: the one-time clone of a big repo may take longer than any other git call (GIT_MS), and a slot that finds it has just
// failed is told so at once: each slot trying the same cold clone again under the lock made slot k wait ~k x GIT_MS for the
// same failure. A stop (a cancel, a drain's second signal) is not a failure of origin and is never held against the next slot.
const CACHE_CLONE_MS = 3_600_000, CACHE_RETRY_MS = 180_000;
const cacheFailed = new Map<string, { at: number; git: string; ran: Ran; limit: string }>(); // at: performance.now() (monotonic) // by origin too: a runner.json fixed after a failure is tried at once
async function underLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const mine = (cacheLocks.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  cacheLocks.set(key, mine);
  try { return await mine; } finally { if (cacheLocks.get(key) === mine) cacheLocks.delete(key); }
}

export type JobRow = { id: number; project: unknown; repo?: unknown; recipe: unknown; sha: unknown; params: unknown; pr?: unknown; fresh?: unknown; ref?: unknown; train?: unknown };
// #6648: a branch name as the board checks it (cb.schedule_add): the runner reads it as refs/remotes/origin/<ref> only
const REF = /^(?!.*\.\.)(?![-/])(?!.*(?:^|\/)\.)(?!.*\/\/)(?!.*\/$)(?!.*\.lock$)[A-Za-z0-9._/-]{1,200}$/;
// requeue (#6368): the job's DB lane could not start its test stack because a host port is taken; the runner hands the job back
// to the queue (job_requeue) and sets the lane aside. state and summary are what an older board would be told (an error).
// requeue.docker (#6745): the Docker engine did not answer, before the recipe ran or after a step failed: the machine's fault, not the
// job's. The runner hands the job back and claims no DB job until Docker answers (cli/runner-docker.ts); no lane is set aside.
// superseded (#6430): the board already ended the job (cb.job_supersede answered 'superseded': a newer job covers its sha) and it was
// not run; there is nothing to finish
// note (#6654): a review job's findings, for the card (cb.job_note) before the job is finished
// memory (#6673): handed back because free memory was under runner.json's minFreeMb at its stack turn; its lane is not at fault
// requeue.origin (#7420): origin did not answer a fetch, tried again after each wait: the network's fault, not the job's. Handed back,
// counted toward the board's cap, so another runner (or this one later) takes it
export type Requeue = { lane: number; port: string | null; memory?: true } | { docker: true } | { origin: true };
export type Result = { state: 'passed' | 'failed' | 'error'; exit_code: number | null; summary: string; nothing_ran?: true; requeue?: Requeue; superseded?: true; note?: string };
// #6745: what a Docker hand-back says. The summary is the end an older board, or the 4th hand-back, gives the job; the reason is what
// the queued job shows meanwhile
export const DOCKER_DOWN = 'error: Docker is not running on the runner machine. Start Docker there, then run the job again';
export const DOCKER_REQUEUED = 'Docker was not running on the runner machine: the job waits in the queue until Docker answers';
type Ran = { code: number | null; out: string; timedOut: boolean; startFailed: boolean; stopped: boolean };
// a job's log fd, its slot's pid record (<home>/state/slot-<n>.pids: the commands running now, pid → program) and the
// `$ argv` lines written to its log; reset puts the slot clone's .git/config back
type Io = { fd: number; pids: string; nostart: string; live: Map<number, string>; headers: { start: number; end: number }[]; reset?: () => void };

// The record holds only live roots: rewritten on every spawn and exit, gone when none runs (one job per slot).
function record(io: Io) {
  try {
    if (io.live.size) writeFileSync(io.pids, [...io.live].map(([pid, img]) => `${pid} ${img}\n`).join(''));
    else rmSync(io.pids, { force: true });
  } catch {}
}

/** Kills a process and everything it started. */
export function treeKill(child: ChildProcess, mark: string, at?: number) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (!WIN) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} return; }
  const fallback = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await stopOwnedWindows(child.pid!, Number.isFinite(at) ? at! : Date.now());
    try { child.kill('SIGKILL'); } catch {} // last resort through the original ChildProcess handle
  };
  if (!Number.isFinite(at)) { void fallback(); return; }
  // 'killed' is a settled answer (#6434): the exit event may still be on its way, and the fallback would stop a gone process again
  void reapWindows([{ index: 0, pid: child.pid, at: at!, mark }]).then((s) => s.get(0) === 'killed' ? undefined : fallback(), fallback);
}

const image = (cmd: string) => { const b = basename(cmd); return WIN && !extname(b) ? `${b}.exe` : b; };

// pid → command line, for the pids still running; null when they cannot be read. Windows: one CIM query
// ((Get-Process).CommandLine comes back empty on the PC). POSIX: /proc, else ps.
async function commandLines(pids: string[]): Promise<Map<string, string> | null> {
  const out = new Map<string, string>();
  try {
    if (WIN) {
      const q = `Get-CimInstance Win32_Process -Filter "${pids.map((p) => `ProcessId=${p}`).join(' OR ')}" -ErrorAction Stop | ForEach-Object { "$($_.ProcessId)\`t$($_.CommandLine)" }`;
      const text = await processOutput('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', q], PROCESS_INSPECT_MS);
      for (const m of text.matchAll(/^(\d+)\t(.*)$/gm)) out.set(m[1]!, m[2]!.trim());
    } else {
      for (const p of pids) {
        try { out.set(p, readFileSync(`/proc/${p}/cmdline`, 'utf8').split('\0').join(' ').trim()); } catch {
          try { out.set(p, (await processOutput('ps', ['-o', 'args=', '-p', p], 10_000)).trim()); } catch {}
        }
      }
    }
  } catch { return null; }
  return out;
}

/** POSIX: whether a command line is the recorded program, as the first word or, behind a shebang (`node /x/pnpm i`), the second. */
export const rootMatches = (cmd: string, img: string) => {
  const [a = '', b = ''] = cmd.split(' ');
  return basename(a) === img || (['node', 'sh', 'bash', 'env'].includes(basename(a)) && basename(b) === img);
};

/** Kills what a runner that died left running: every pid recorded in <stateDir>/*.pids, then forgets judged records. A pid
 *  may have been reused since, so a record is acted on only when written since the last boot and while the pid still
 *  runs that root: on Windows, a retained handle whose start predates the record and argv holds the slot's .nostart path (every root there is node.exe, as
 *  are agent sessions and relays); on POSIX, the recorded program. OS queries and tree stops yield to the event loop. */
export async function reap(stateDir: string, say: (m: string) => void = () => {}): Promise<number> {
  const boot = Date.now() - uptime() * 1000;
  const recs: (ReapRoot & { img: string })[] = [];
  const saved: { file: string; text: string; at: number; indexes: number[] }[] = [];
  let files: string[] = [];
  try { files = readdirSync(stateDir).filter((f) => f.endsWith('.pids')); } catch {}
  for (const f of files) {
    const file = join(stateDir, f);
    try {
      const at = statSync(file).mtimeMs, text = readFileSync(file, 'utf8'), indexes: number[] = [];
      saved.push({ file, text, at, indexes });
      if (at >= boot) {
        // a pid over uint32 (or 0) would make the CIM query below fail for every record
        for (const m of text.matchAll(/^(\d{1,10}) (.+)$/gm)) if (Number(m[1]) > 0 && Number(m[1]) <= 4294967295) {
          const index = recs.length; indexes.push(index);
          recs.push({ index, pid: Number(m[1]), img: m[2]!.trim(), at, mark: file.replace(/\.pids$/, '.nostart') });
        }
      }
    } catch {}
  }
  const judged = new Set<number>();
  let n = 0;
  if (WIN) {
    const statuses = await reapWindows(recs);
    for (const r of recs) {
      const status = statuses.get(r.index);
      if (!status || status === 'unknown') continue;
      judged.add(r.index);
      if (status === 'killed') n++;
      if (status === 'reused') say(`skipped reused pid ${r.pid}: process started later than its record`);
      if (status === 'different') say(`skipped pid ${r.pid}: a different process holds it`);
    }
  } else {
    const cmds = await commandLines(recs.map((r) => String(r.pid)));
    if (cmds) for (const r of recs) {
      const cmd = cmds.get(String(r.pid));
      if (cmd === undefined || !rootMatches(cmd, r.img)) { judged.add(r.index); continue; }
      try { process.kill(-r.pid, 'SIGKILL'); n++; judged.add(r.index); }
      catch (e: any) { if (e?.code === 'ESRCH') judged.add(r.index); }
    }
  }
  for (const s of saved) if (s.indexes.every((index) => judged.has(index))) {
    // Never erase a newer record that changed while this batch was inspecting the old one.
    try { if (statSync(s.file).mtimeMs === s.at && readFileSync(s.file, 'utf8') === s.text) rmSync(s.file, { force: true }); } catch {}
  }
  const left = recs.length - judged.size;
  if (left) say(`cleanup unconfirmed for ${left} recorded process(es); records kept for retry`);
  return n;
}

/** Whether a postmaster's command line serves exactly this data folder (Windows paths: either slash, any case). A
 *  cluster started with a relative -D does not match, and is left alone. */
export const servesFolder = (cmd: string, dir: string): boolean => {
  const plain = (t: string) => t.replace(/\\/g, '/').toLowerCase();
  return plain(cmd).includes(`-d "${plain(dir)}"`);
};

// The pid of a Postgres a job left running from this data folder, or undefined. The pid file is the job's to write, and
// a stale one (after a crash) may name a pid another cluster runs on now: only a process whose own command line names
// this folder counts.
async function leftPostmaster(pgdata: string): Promise<string | undefined> {
  let pid = '';
  try { pid = readFileSync(join(pgdata, 'postmaster.pid'), 'utf8').split(/\r?\n/)[0]!.trim(); } catch { return; }
  if (!/^[1-9]\d{0,9}$/.test(pid) || Number(pid) > 4294967295) return;
  return servesFolder((await commandLines([pid]))?.get(pid) ?? '', pgdata) ? pid : undefined;
}

// A `$ argv` line, always on a line of its own (the last command may have ended without a newline).
function header(io: Io, text: string) {
  let start = fstatSync(io.fd).size;
  const last = Buffer.alloc(1);
  if (start && readSync(io.fd, last, 0, 1, start - 1) === 1 && last[0] !== 10) start += writeSync(io.fd, '\n');
  const end = start + writeSync(io.fd, `$ ${text}\n`);
  io.headers.push({ start, end });
}

// Skip exact header bytes, even when an argument spans lines or the tail starts inside a header.
function* outputChunks(io: Io, from: number, end = fstatSync(io.fd).size) {
  for (const header of [...io.headers, { start: end, end }]) {
    const until = Math.min(header.start, end);
    while (from < until) {
      const buf = Buffer.allocUnsafe(Math.min(until - from, 65_536));
      const n = readSync(io.fd, buf, 0, buf.length, from);
      if (!n) return;
      from += n;
      yield buf.subarray(0, n);
    }
    from = Math.max(from, header.end);
    if (from >= end) break;
  }
}

// A load error may be far before the log's summary tail. Scan the whole step without keeping its output in memory.
function* logLines(io: Io, from: number) {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  for (const chunk of outputChunks(io, from)) {
    pending += decoder.write(chunk);
    let end: number;
    while ((end = pending.indexOf('\n')) >= 0) {
      yield pending.slice(0, Math.min(end, 8192));
      pending = pending.slice(end + 1);
    }
    pending = pending.slice(0, 8192);
  }
  if (pending) yield pending;
}

// Windows launcher, `node -e LAUNCH -- <nostart file> <argv...>`: starts the command without a shell, hidden, with the
// launcher's handles, forwards its exit code, and marks a command that cannot start (ENOENT, EINVAL for a .cmd) by
// creating the nostart file (an exit code cannot say it: a real one may be anything).
const LAUNCH = "const{spawn}=require('child_process'),fs=require('fs');const[mark,cmd,...args]=process.argv.slice(1);"
  + "const no=()=>{fs.writeFileSync(mark,'');process.exit(1)};let c;"
  + "try{c=spawn(cmd,args,{stdio:'inherit',windowsHide:true})}catch{no()}"
  + "c.on('error',no);c.on('exit',(code)=>process.exit(code??1))";

// One command, no shell, output appended to the job log (stdout captured instead when asked). Ends on exit, on its
// time cap or when `stop` fires; both kill the whole tree. The recorded root must outlive a runner crash, so the next
// runner's reap can walk its live tree. POSIX: the command itself, detached (its own process group). Windows: a
// non-detached child sits in libuv's kill-on-close job and dies with the runner, while what it started through a
// non-libuv program (cmd, the pnpm shim, git, docker) lives on under a dead parent no tree kill reaches; a detached
// command has no console, so such grandchildren get a console of their own and their output never reaches the log.
// So Windows runs a detached launcher (the root) that starts the command non-detached and hidden.
function run(argv: string[], o: { cwd: string; env: NodeJS.ProcessEnv; io: Io; ms: number; stop?: AbortSignal; capture?: boolean; show?: string }): Promise<Ran> {
  header(o.io, o.show ?? argv.join(' '));
  const r: Ran = { code: null, out: '', timedOut: false, startFailed: false, stopped: false };
  const [file, args] = WIN ? [process.execPath, ['-e', LAUNCH, '--', o.io.nostart, ...argv]] : [argv[0]!, argv.slice(1)];
  if (WIN) rmSync(o.io.nostart, { force: true });
  return new Promise((done) => {
    let child: ChildProcess;
    try {
      child = spawn(file, args, {
        cwd: o.cwd, env: o.env, shell: false, windowsHide: true, detached: true,
        stdio: ['ignore', o.capture ? 'pipe' : o.io.fd, o.io.fd],
      });
    } catch { // a .cmd / .bat without a shell throws EINVAL here (POSIX: never; Windows: inside the launcher)
      r.startFailed = true;
      return done(r);
    }
    // the record a restarted runner kills from, should this runner die first
    const pid = child.pid;
    if (pid) { o.io.live.set(pid, image(file)); record(o.io); }
    let recordedAt: number | undefined;
    try { recordedAt = statSync(o.io.pids).mtimeMs; } catch {}
    let over = false;
    let treeStopping = false;
    const stopTree = () => { if (!treeStopping) { treeStopping = true; treeKill(child, o.io.nostart, recordedAt); } };
    const timer = setTimeout(() => { r.timedOut = true; stopTree(); }, o.ms);
    const onStop = () => { r.stopped = true; stopTree(); };
    o.stop?.addEventListener('abort', onStop, { once: true });
    const end = () => {
      if (over) return;
      over = true;
      if (pid && o.io.live.delete(pid)) record(o.io);
      clearTimeout(timer);
      o.stop?.removeEventListener('abort', onStop);
      done(r);
    };
    child.stdout?.on('data', (b) => { r.out += b; });
    child.on('error', () => { r.startFailed = true; end(); }); // ENOENT: missing program
    child.on('close', (code) => {
      if (WIN && existsSync(o.io.nostart)) { r.startFailed = true; rmSync(o.io.nostart, { force: true }); }
      r.code = code === null ? null : code | 0; // | 0: a Windows crash code (0xC0000409) fits the board's int
      end();
    });
    if (o.stop?.aborted) onStop();
  });
}

// Every *.lock under a slot clone's .git (objects aside), files or folders. Links are removed, never followed: Node's
// recursive readdir would walk into a junction.
function dropLocks(d: string, skip: string) {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    const f = join(d, e.name);
    if (e.name.endsWith('.lock')) rmSync(f, { recursive: true, force: true });
    else if (e.isDirectory() && f !== skip) dropLocks(f, skip);
  }
}

// whether a slot clone's .git holds a link (removed on the way: the slot starts over anyway); unreadable counts as one
const linkedGit = (gitDir: string) => { try { return dropLinks(gitDir, new Set()).length > 0; } catch { return true; } };

const isLists = (v: unknown): v is Record<string, string[]> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.values(v).every((a) => Array.isArray(a) && a.every((x) => typeof x === 'string'));

type Draft = (Omit<Result, 'summary'> & { text: string }) | null; // null: cancelled
const err = (text: string): Draft => ({ state: 'error', exit_code: null, text });

/** #4710: a DB recipe's first step brings its test stack up (claims-integration.mjs up: compose up --wait, then
 *  provisioning). Postgres containers that initialise together miss compose's health deadline (9 lanes claimed at
 *  once after a restart: all 9 died unhealthy before any test ran), so one runner's stack starts are spaced gapMs
 *  apart: each caller takes the next free start time and waits for it. A gap, not "one stack-up at a time": the step
 *  ends only after provisioning, minutes later, and Postgres's own start is not visible to the runner. Resolves with
 *  the ms waited; a stop ends the wait at once. */
export type StackTurn = (stop: AbortSignal) => Promise<number>;
export function stackGate(gapMs: number, now: () => number = Date.now,
  wait: (ms: number, stop: AbortSignal) => Promise<void> = pause): StackTurn {
  let next = 0;
  return async (stop) => {
    const t = now(), at = Math.max(t, next);
    next = at + gapMs;
    if (at > t) await wait(at - t, stop);
    return at - t;
  };
}
const pause = (ms: number, stop: AbortSignal) => new Promise<void>((ok) => {
  const done = () => { clearTimeout(timer); stop.removeEventListener('abort', done); ok(); };
  const timer = setTimeout(done, ms);
  stop.addEventListener('abort', done, { once: true });
});

/** A stack-up step that failed only because a container stayed unhealthy (the stack, not the tests). */
export const STACK_UNHEALTHY = /container \S+ is unhealthy/;
export const STACK_RETRIED = 'The test stack was slow to start and was retried once.';

/** Whether a lane env value publishes the host port taken. A value is the port (25451), host:container (25451:5432), addr:host
 *  (127.0.0.1:25451) or addr:host:container (127.0.0.1:25451:5432), each with an optional /proto: only the host segment counts, so a
 *  container port of 5432 does not make a lane the owner of a taken host 5432. */
export function laneOwns(value: string | undefined, port: string): boolean {
  const parts = (value ?? '').replace(/\/\w+$/, '').split(':');
  const host = parts.length === 3 ? parts[1] : parts.length === 2 ? (/^\d+$/.test(parts[0]!) ? parts[0] : parts[1]) : parts[0];
  return host === port;
}

/** #6368: a stack-up that failed because docker could not bind a host port another process holds (the port a lane's stack
 *  publishes, e.g. 5544<lane>): the lane, not the job, is at fault, and no retry in the same lane mends it. Reads docker's own
 *  words (Linux "Bind for 0.0.0.0:P failed: port is already allocated", Docker 28+ on Linux "failed to bind host port 0.0.0.0:P/tcp:
 *  address already in use", Windows "listen tcp 0.0.0.0:P: bind: Only one usage of each socket address" or "An attempt was made to
 *  access a socket in a way forbidden"); a bare "address already in use" is not one (a test prints it too). The port when the text names it. */
export function takenPort(out: string): { port: string | null } | null {
  const named = /Bind for \S*?:(\d+) failed: port is already allocated/.exec(out)
    ?? /listen tcp[46]? \S*?:(\d+): bind: (?:address already in use|Only one usage of each socket address|An attempt was made to access a socket in a way forbidden)/i.exec(out)
    ?? /failed to bind host port \S*?:(\d+)\/tcp: address already in use/i.exec(out); // Docker 28+ on Linux
  if (named) return { port: named[1]! };
  return /port is already allocated/.test(out) ? { port: null } : null;
}
type Step = { code: number | null; stopped: boolean; timedOut: boolean; startFailed: boolean };

/** Runs the stack-up step; when it fails with an unhealthy container, takes the stack down (the recipe's finally
 *  steps), waits for a stack turn and runs the step once more. Anything else (a stop, a timeout, a provisioning or test
 *  failure) is never run again. up returns the step's result and its own output. */
export async function stackUp<R extends Step>(up: () => Promise<{ r: R; out: string }>, down: () => Promise<void>,
  turn: () => Promise<unknown>, stopped: () => boolean): Promise<{ r: R; retried: boolean }> {
  const first = await up();
  const { r } = first;
  if (r.code === 0 || r.code === null || r.stopped || r.timedOut || r.startFailed || !STACK_UNHEALTHY.test(first.out)) return { r, retried: false };
  await down();
  if (!stopped()) await turn();
  if (stopped()) return { r: { ...r, stopped: true }, retried: true };
  return { r: (await up()).r, retried: true };
}

/** Runs one claimed job. Returns its result, or null when it was cancelled (the board already holds its end). */
// cacheCloneMs / cacheRetryMs: the limits below, for a test to shorten
// dockerInfo: the Docker-is-running probe, for a test with no Docker
// fetchWaitsMs (#7420): the waits before a failed fetch from origin is tried again, for a test to shorten; name: the runner's name, for
// the words of a job handed back because origin did not answer
// supersede (#6430): asks the board to end a job whose branch moved on: 'superseded' when it did (a newer job covers the sha), else
// the job runs. Absent (a test, a runner without a board call): the job runs.
// memHeld (#6673): why no DB stack may start now (free memory under the minimum), or null; absent: no memory check
// recordMerge (#6652): tells the board the default branch's tip and the PR head a PR job's merge was built from, before the recipe runs. It never
// throws (the caller logs a failure): the job runs on, and a job with none recorded is no proof for merge-on-green
type RunOpts = { cfg: RunnerConfig; home: string; slot: number; lane?: number; stop: AbortSignal; stackTurn?: StackTurn; cacheCloneMs?: number; cacheRetryMs?: number; dockerInfo?: string[];
  fetchWaitsMs?: readonly number[]; name?: string;
  resolved?: (sha: string) => Promise<void>;
  memHeld?: () => string | null;
  supersede?: (branch: string, tip: string) => Promise<'superseded' | 'run' | 'gone'>; recordMerge?: (base: string, head: string) => Promise<void> };
export async function runJob(j: JobRow, o: RunOpts): Promise<Result | null> {
  const log = join(o.home, 'logs', `${j.id}.log`);
  const io: Io = { fd: -1, pids: join(o.home, 'state', `slot-${o.slot}.pids`), nostart: join(o.home, 'state', `slot-${o.slot}.nostart`), live: new Map(), headers: [] };
  try {
    mkdirSync(join(o.home, 'logs'), { recursive: true });
    mkdirSync(join(o.home, 'state'), { recursive: true });
    io.fd = openSync(log, 'a+');
    const note = { text: '' }; // #6388: a PR job's merge and parents, first in whatever the job says
    const d = await steps(j, o, io, note);
    // mask can lengthen the text and the board refuses over 1000: cut last
    if (!d) return null;
    const { text, ...result } = d;
    return { ...result, summary: cut(mask((note.text + text).replaceAll('\0', ''))) }; // Postgres text refuses NUL
  } catch (e: any) {
    if (io.fd >= 0) try { writeSync(io.fd, `runner: ${e?.message ?? e}\n`); } catch {}
    return { state: 'error', exit_code: null, summary: `error: runner fault: see cb job log ${j.id}` };
  } finally {
    if (io.fd >= 0) try { closeSync(io.fd); } catch {}
    try { rmSync(io.pids, { force: true }); } catch {}
    try { io.reset?.(); } catch {}
  }
}

async function steps(j: JobRow, o: RunOpts, io: Io, note: { text: string }): Promise<Draft> {
  const { cfg, home, slot, stop } = o;
  // 1. trust nothing in the row: sha shape, project, repo and recipe from this PC's own config, params a map of string
  // lists. A row without a repo (a board before #3703) is main.
  const proj = typeof j.project === 'string' && Object.hasOwn(cfg.projects, j.project) ? cfg.projects[j.project]! : undefined;
  const repo = j.repo ?? 'main';
  const p = proj && typeof repo === 'string' && Object.hasOwn(proj.repos, repo) ? { ...proj.repos[repo]!, base: proj.base } : undefined;
  // a repo name the board let through but this PC lacks is named (the shape of a runner.json name only: it reaches the requester)
  if (proj && !p && typeof repo === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(repo)) return err(`error: bad job row: no repo ${repo} for ${j.project} on this PC`);
  const recipe = p && typeof j.recipe === 'string' && Object.hasOwn(p.recipes, j.recipe) ? p.recipes[j.recipe]! : undefined;
  if (typeof j.sha !== 'string' || !SHA.test(j.sha) || !p || !recipe || !isLists(j.params)) return err('error: bad job row');
  const pr = j.pr === undefined || j.pr === null ? null : Number.isSafeInteger(j.pr) && (j.pr as number) > 0 ? (j.pr as number) : undefined;
  if (pr === undefined) return err('error: bad job row');
  // #6647: a train is 2 to 10 distinct PR numbers and no single pr (the board's own rule, checked again: the row is not trusted)
  const train = j.train === undefined || j.train === null ? null
    : Array.isArray(j.train) && j.train.length >= 2 && j.train.length <= 10 && j.train.every((n) => Number.isSafeInteger(n) && n > 0)
      && new Set(j.train).size === j.train.length && pr === null ? (j.train as number[]) : undefined;
  if (train === undefined) return err('error: bad job row');
  const ref = j.ref === undefined || j.ref === null ? null : typeof j.ref === 'string' && REF.test(j.ref) && pr === null && train === null ? j.ref : undefined;
  if (ref === undefined) return err('error: bad job row');
  // #4338: a path given from the repo root counts as the same path from the recipe's folder
  const params = relPaths(recipe, j.params);
  const bad = checkParams(recipe, params);
  if (bad) return err(bad);
  // a DB job runs in the lane the claim gave it (its own test stack and ports): without one it could share another's
  if (recipe.db && o.lane === undefined) return err('error: a DB job got no DB lane');

  // the summary reads the log from `from` on (the commands that matter), at most its last 1 MB, without the `$ argv`
  // lines: the commands never leave the PC
  const tail = (from: number) => {
    try {
      const end = fstatSync(io.fd).size;
      return Buffer.concat([...outputChunks(io, Math.max(from, end - TAIL), end)]).toString('utf8');
    } catch { return ''; }
  };
  const summary = (from: number) => summarize(tail(from)).text;
  // #7420: a failed fetch from origin's lines in the log, the waits before its next tries, and the end of a job origin never answered:
  // handed back to the queue for another runner (or this one, later)
  const say = (line: string) => { writeSync(io.fd, line); };
  const waits = o.fetchWaitsMs ?? FETCH_WAITS_MS;
  const unreachable = (): Draft => ({ state: 'error', exit_code: null, text: `error: origin could not be reached from ${o.name ?? 'this runner'}`, requeue: { origin: true } });

  // 2. the slot clone at the sha. Git and docker run with the job's base env (the user's profile, so git's
  // credentials, but never the runner's CB_* or database URL) and no prompts.
  // one clone per project, repo and slot: main keeps the one-repo name (<project>-<slot>), others <project>-<repo>-<slot>
  const stem = `${repo === 'main' ? j.project : `${j.project}-${repo}`}-${slot}`;
  const dir = join(p.base, stem);
  const lockState = join(home, 'state', `${stem}.lock`);
  const genv = jobEnv(process.env, cfg, { env: { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_NO_REPLACE_OBJECTS: '1' } });
  // Job code owns the clone's worktree and .git between our git calls: no hook (lefthook's included) or fsmonitor runs,
  // and .git/config goes back to the saved copy (no planted filter, credential helper, sshCommand, url rewrite,
  // include) before each job's first git call and after each job. The copy is saved at clone time and again each job,
  // right after the runner sets runner.json's git URL in it.
  const G = ['git', '-c', `core.hooksPath=${WIN ? 'NUL' : '/dev/null'}`, '-c', 'core.fsmonitor=false'];
  const git = (args: string[], capture = false) => run([...G, ...args], { cwd: dir, env: genv, io, ms: GIT_MS, stop, capture });
  const saved = join(home, 'state', `${stem}.gitconfig`);
  const gitDir = join(dir, '.git');
  io.reset = () => {
    // a .git a job swapped for a link is left alone (the next job starts the slot over): nothing outside the clone goes
    if (lstatSync(gitDir, { throwIfNoEntry: false })?.isDirectory()) {
      rmSync(join(gitDir, 'config'), { recursive: true, force: true }); // a planted link goes, not what it points at
      copyFileSync(saved, join(gitDir, 'config'));
      rmSync(join(gitDir, 'commondir'), { force: true }); // would point git at another config
      dropLocks(gitDir, join(gitDir, 'objects')); // a planted config.lock, index.lock, HEAD.lock or ref lock would fail the next git call
    }
    if (WIN) rmSync('\\\\?\\' + resolve(dir, 'NUL'), { recursive: true, force: true }); // core.hooksPath=NUL is relative: a job's NUL folder would break every git call
  };
  // #6186: the slot's clone comes from the runner's cache of this project and repo (a bare clone in the runner's own state
  // folder, where no job runs), made once from origin under a lock per project and repo; slots that start together wait for it.
  // Same flags as before (--no-local: only what branches reach; --no-tags). The cache notes the URL it came from: a moved origin
  // (runner.json) starts it over. A cache that cannot be cloned from is dropped and the slot clones from origin, as it always did.
  const cache = join(home, 'state', `${repo === 'main' ? j.project : `${j.project}-${repo}`}.cache`);
  const cloneSlot = (): Promise<Ran> => underLock(cache, async (): Promise<Ran> => {
    const cloneFlags = ['clone', '--no-local', '--no-tags'];
    const origin = () => run([...G, ...cloneFlags, '--no-checkout', p.git, dir], { cwd: p.base, env: genv, io, ms: GIT_MS, stop, show: 'git clone --no-checkout --no-local --no-tags <origin>' });
    const noted = join(cache, 'cb-origin');
    const notedUrl = () => { try { return readFileSync(noted, 'utf8').trim(); } catch { return ''; } };
    let have = existsSync(join(cache, 'HEAD')) && notedUrl() === p.git;
    if (!have) {
      // (#6312) performance.now(), not Date.now(): a clock stepped back must not stretch the no-retry window
      const failed = cacheFailed.get(cache), retryMs = o.cacheRetryMs ?? CACHE_RETRY_MS, cloneMs = o.cacheCloneMs ?? CACHE_CLONE_MS;
      const limit = cloneMs >= 60_000 ? `${Math.round(cloneMs / 60_000)} min` : `${cloneMs} ms`;
      if (failed && failed.git === p.git && performance.now() - failed.at < retryMs) {
        writeSync(io.fd, `runner: the cache clone failed ${Math.round((performance.now() - failed.at) / 1000)} s ago${failed.ran.timedOut ? ` (stopped at its limit of ${failed.limit})` : ''}: not tried again for ${Math.round(retryMs / 1000)} s\n`);
        return failed.ran;
      }
      rmSync(cache, { recursive: true, force: true });
      const m = await run([...G, ...cloneFlags, '--bare', p.git, cache], { cwd: p.base, env: genv, io, ms: cloneMs, stop, show: 'git clone --bare --no-local --no-tags <origin> <cache>' });
      if (stop.aborted || m.timedOut || m.code !== 0) { // timed out counts though git raced the kill to a clean exit: the cache is cut off
        rmSync(cache, { recursive: true, force: true });
        if (!stop.aborted) {
          cacheFailed.set(cache, { at: performance.now(), git: p.git, ran: m, limit });
          // the job's own words stay "could not fetch from origin" (the slots waiting on this clone get them too): say here what stopped it
          if (m.timedOut) writeSync(io.fd, `runner: the cache clone was stopped at its limit of ${limit} (CACHE_CLONE_MS): origin is slow or the repo is large; the slots waiting on it fail too, and it is not tried again for ${Math.round(retryMs / 1000)} s\n`);
        }
        return m;
      }
      cacheFailed.delete(cache);
      writeFileSync(noted, `${p.git}\n`);
      have = true;
    } else {
      // brings the cache up to date, so a new slot's own fetch is small; a failure leaves the cache as it was
      await run([...G, 'fetch', '--prune', '--no-tags', p.git, '+refs/heads/*:refs/heads/*'], { cwd: cache, env: genv, io, ms: GIT_MS, stop, show: 'git fetch <origin> into <cache>' });
      if (stop.aborted) return { code: null, out: '', timedOut: false, startFailed: false, stopped: true };
    }
    const s = await run([...G, ...cloneFlags, '--no-checkout', cache, dir], { cwd: p.base, env: genv, io, ms: GIT_MS, stop, show: 'git clone --no-checkout --no-local --no-tags <cache>' });
    if (stop.aborted || s.code === 0) return s;
    rmSync(dir, { recursive: true, force: true });
    rmSync(cache, { recursive: true, force: true });
    return origin();
  });
  // A fetch that fails in an existing clone while origin answers (a job may have left garbage under .git, e.g. a non-ref
  // file in refs) starts the slot over once: a fresh clone, then the fetch again. rmSync removes links, never what they point at.
  for (let again = false; ; again = true) {
    // #4412: a link under .git (a junction at .git/refs/remotes/origin/x) let the fetch's --prune delete ref-shaped files
    // in its target, outside the slot, and git's own cleanup works in .git/objects: a .git holding any link, or a folder
    // there the walk cannot read, starts over
    if (!again && lstatSync(gitDir, { throwIfNoEntry: false })?.isDirectory() && linkedGit(gitDir)) {
      writeSync(io.fd, 'runner: a job left a link under .git: the slot starts over\n');
      again = true;
    }
    if (again || !lstatSync(gitDir, { throwIfNoEntry: false })?.isDirectory() || !existsSync(saved)) { // missing, or a link: start over
      rmSync(dir, { recursive: true, force: true });
      rmSync(lockState, { force: true });
      rmSync(saved, { force: true });
      mkdirSync(p.base, { recursive: true });
      // --no-local: a local-path origin would otherwise hand over every object it holds, not only what branches reach;
      // --no-tags: branches only, never a tag-only commit
      const c = await cloneSlot();
      if (stop.aborted) return null;
      if (c.timedOut || c.code !== 0) {
        rmSync(dir, { recursive: true, force: true });
        return err('error: could not fetch from origin');
      }
      copyFileSync(join(gitDir, 'config'), saved);
      again = true; // a fresh clone gets no second start-over
    }
    io.reset();
    // runner.json's git URL wins over the one saved at clone time (a moved origin reaches existing slot clones); a clone
    // git no longer reads (a job emptied .git/HEAD) fails here like a failed fetch
    const u = await run([...G, 'config', 'remote.origin.url', p.git], { cwd: dir, env: genv, io, ms: GIT_MS, stop, show: 'git config remote.origin.url <origin>' });
    if (stop.aborted) return null;
    // #7420: the fetch is tried again in place after each wait. Origin may list its refs while a fetch's transfer fails, so
    // whether it answers is asked only after the last try
    let fetched = false;
    if (u.code === 0) {
      copyFileSync(join(gitDir, 'config'), saved);
      const f = await fetchOrigin(git, ['fetch', '--write-commit-graph', '--prune', '--no-tags', 'origin', '+refs/heads/*:refs/remotes/origin/*'], stop, say, waits);
      if (stop.aborted) return null;
      fetched = f.code === 0;
    }
    if (fetched) break;
    // start over only when origin answers (the clone is what broke); an outside problem (network, credentials) keeps
    // the slot and its install, and hands the job back (#7420). Asked outside the clone, which may be what broke.
    // --exit-code: 2 = origin answered with no HEAD (a bare origin's unborn default branch)
    const ls = await run([...G, 'ls-remote', '--exit-code', p.git, 'HEAD'], { cwd: p.base, env: genv, io, ms: GIT_MS, stop, capture: true, show: 'git ls-remote --exit-code <origin> HEAD' });
    if (stop.aborted) return null;
    if (ls.code !== 0 && ls.code !== 2) return unreachable();
    if (again) return err('error: could not fetch from origin');
  }
  let full: string;
  let review: Target | null = null;
  if (j.recipe === REVIEW) {
    // #6654: the review job: no merge ref, no install, no steps. The PR head is checked out below as any job's commit is
    if (!p.review || pr === null) return err('error: a review job needs a PR (cb run review --pr) and a review block for the repo in runner.json');
    const t = await reviewTarget(git, stop, pr, params.agent![0]!, p.review, { waits, log: say });
    if (t === null) return null;
    if ('error' in t) return t.unreachable ? unreachable() : err(t.error);
    review = t;
    full = t.head;
  } else if (train) {
    const t = await mergeOnMain(git, train, stop, { waits, log: say });
    if (t === null) return null;
    if ('error' in t) return t.unreachable ? unreachable() : err(t.error);
    full = t.merge;
    note.text = t.note;
  } else if (ref !== null) {
    // #6648: a scheduled job runs the branch's commit as it is now (the fetch above brought every branch of origin, and only
    // refs/remotes/origin/ counts, as below). It is on that branch by construction, and is the tip: nothing supersedes it
    const rv = await git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${ref}^{commit}`], true);
    if (stop.aborted) return null;
    if (rv.code !== 0 || !/^[0-9a-f]{40}$/.test(rv.out.trim())) return err(`error: no branch ${ref} on origin`);
    full = rv.out.trim();
    note.text = `${ref} at ${full.slice(0, 12)}. `;
    await o.resolved?.(full);
    if (stop.aborted) return null;
  } else if (pr === null) {
    const rv = await git(['rev-parse', '--verify', '--quiet', `${j.sha}^{commit}`], true);
    if (stop.aborted) return null;
    if (rv.code !== 0) return err('error: push it first');
    full = rv.out.trim();
    // refs/remotes/origin/ alone (#6388): the fetch prunes only origin, so a ref an earlier job's code planted under another remote's
    // name in this clone must not count as a branch of origin
    // (#6430: every branch holding it, named without refs/remotes/origin/, as the superseded check below reads them)
    const br = await git(['for-each-ref', '--contains', full, '--format=%(refname:lstrip=3)', 'refs/remotes/origin/'], true);
    if (stop.aborted) return null;
    if (br.code !== 0 || !br.out.trim()) return err('error: not on a branch of origin');
    // #6430: the branch that held this sha has moved on: ask the board whether a newer job covers it, and when it does not run this one
    if (o.supersede) {
      const held = br.out.split('\n').map((l) => l.trim()).filter((l) => l && l !== 'HEAD');
      const known = await originBranches(git);
      if (stop.aborted) return null;
      if (known) {
        const sup = supersededBy(full, held, known.tips, known.dflt);
        const answer = sup ? await o.supersede(sup.branch, sup.tip) : 'run';
        if (answer === 'gone') return null; // the board no longer holds this job as running here: start nothing
        if (sup && answer === 'superseded') {
          writeSync(io.fd, `runner: superseded: branch ${sup.branch} is now at ${sup.tip.slice(0, 7)} and a newer job covers it; this job at ${full.slice(0, 7)} is not run\n`);
          return { state: 'error', exit_code: null, text: `superseded: branch ${sup.branch} is now at ${sup.tip}`, superseded: true };
        }
      }
    }
  } else {
    // #6652: the PR head merged on the current origin main, built in the runner (mergeOnMain, a train of one, #6647). GitHub's
    // refs/pull/<n>/merge is never read: GitHub makes it when it gets to it, and one sat on a main 234 files behind while gh still said
    // MERGEABLE. The head must be on a branch of origin (#6388: a fork's is on none); main was fetched just above. Commits only: the
    // link drop, checkout and clean below then bring the slot to the merge
    const t = await mergeOnMain(git, [pr], stop, { waits, log: say });
    if (t === null) return null;
    if ('error' in t) return t.unreachable ? unreachable() : err(t.error);
    full = t.merge;
    const head = t.heads[0]!.sha;
    writeSync(io.fd, `runner: PR #${pr}: head ${head}, origin/${t.branch} ${t.base}, merge ${full}\n`);
    // all three in full (#6438): a result cites them, and 12 characters name no commit a reader can check out
    const asked = SHA.test(j.sha) && !/^0+$/.test(j.sha) && !head.startsWith(j.sha.toLowerCase());
    note.text = `PR #${pr} merge ${full} = base ${t.base} + head ${head} (the head merged on origin/${t.branch} by the runner)${asked ? ` (the PR head moved since it was queued at ${j.sha})` : ''}. `;
    await o.recordMerge?.(t.base, head);
    if (stop.aborted) return null;
  }
  // #3776: a link a job left in the worktree (a junction over a tracked folder survives checkout --force on Windows) would
  // let the clean delete what it points at, outside the slot. Every link goes first; the checkout puts tracked ones back.
  const links = dropLinks(dir);
  // the log stays on the PC (the summary is read from after the steps start)
  if (links.length) {
    writeSync(io.fd, `runner: removed ${links.length} link(s) a job left in the slot: ${links.slice(0, 5).join(', ')}${links.length > 5 ? ', ...' : ''}\n`);
    // a dropped link may have been the install (node_modules swapped for one): the record must not outlive it (review I1)
    rmSync(lockState, { force: true });
  }
  // #4756: a Postgres a job left running in the slot is no child of the job (pg_ctl starts it outside the tree, so no
  // tree kill reaches it) and holds .pgdata/server.log open: git clean deleted the cluster's other files under it, then
  // failed on that one. Stop it first. After dropLinks: a linked .pgdata never points pg_ctl outside the slot.
  const pgdata = join(dir, '.pgdata');
  const postmaster = WIN ? await leftPostmaster(pgdata) : undefined;
  if (stop.aborted) return null;
  if (postmaster) {
    writeSync(io.fd, 'runner: a job left Postgres running in the slot: stopping it\n');
    await run([pgCtl, '-D', pgdata, 'stop', '-m', 'immediate', '-w'], { cwd: dir, env: genv, io, ms: DOCKER_MS, stop });
    if (stop.aborted) return null;
  }
  // #6862: .turbo is turbo's cache (root and per package); cleaned, every job of a turbo project rebuilt everything. A link there went with dropLinks
  for (const args of [['checkout', '--force', '--detach', full], ['clean', '-ffdx', '-e', 'node_modules', '-e', '.turbo']]) {
    const r = await git(args);
    if (stop.aborted) return null;
    if (r.code !== 0) throw new Error(`git ${args[0]} exited ${r.code}`);
  }
  // the clean keeps node_modules (the install), and with it every build cache inside: tsc's tsbuildinfo there describes a
  // dist the clean just wiped, so the next build would emit nothing (#3763). Drop node_modules/.cache beside each tracked
  // package.json, only when that node_modules really sits inside the slot: a link anywhere on its path (a job may plant
  // one pointing outside the slot) is skipped
  const pk = await git(['ls-files', '-z', '--', 'package.json', '*/package.json'], true);
  if (stop.aborted) return null;
  if (pk.code !== 0) throw new Error(`git ls-files exited ${pk.code}`);
  const root = realpathSync.native(dir) + sep;
  for (const f of pk.out.split('\0').filter(Boolean)) {
    const nm = join(dir, dirname(f), 'node_modules');
    let real: string;
    try { real = realpathSync.native(nm); } catch { continue; } // no install there
    if (real !== join(root, dirname(f), 'node_modules')) continue;
    rmSync(join(nm, '.cache'), { recursive: true, force: true, maxRetries: 3 });
  }
  // #6882: the clean keeps .turbo (#6862), so turbo's cache would only grow. Drop root .turbo/cache files not written in 14 days
  // (a hit does not refresh a file's time: a hot entry is rebuilt once a fortnight). Same rule as above: only a real folder in the slot
  try {
    const cache = join(dir, '.turbo', 'cache');
    if (realpathSync.native(cache) === join(root, '.turbo', 'cache')) {
      const cut = Date.now() - 14 * 86_400_000;
      for (const e of readdirSync(cache)) {
        const f = join(cache, e), st = lstatSync(f);
        if (st.isFile() && st.mtimeMs < cut) rmSync(f, { force: true });
      }
    }
  } catch { /* no turbo cache here, or one a job tampered with: leave it */ }
  if (review) return reviewRun(review, { dir, git, io, stop, review: p.review!, pr: pr!, job: j.id });

  // #4338: every path parameter names something in the recipe's folder at this sha (a test tool drops a name it cannot
  // find and passes on the rest, so a green job would not prove the named tests ran). Before the install: it is cheap.
  // git's tree at the sha, not the working tree (review M1): exact, case-sensitive, and no node_modules
  const folder = recipeFolder(recipe, params);
  let gone: string[] = [];
  if (Object.values(recipe.params).some((spec) => spec.paths)) {
    const ls = await git(['ls-tree', '-r', '-z', '--name-only', full, '--', folder], true);
    if (stop.aborted) return null;
    if (ls.code !== 0) throw new Error(`git ls-tree exited ${ls.code}`);
    const prefix = folder === '.' ? '' : `${folder}/`;
    gone = missingPaths(ls.out.split('\0').filter((f) => f && f.startsWith(prefix)).map((f) => f.slice(prefix.length)), recipe, params);
  }
  if (gone.length) return err(`error: not in the repo at ${full.slice(0, 12)}: ${gone.join(', ')} (paths are relative to the recipe's folder, ${folder})`);

  // 3. install when the lockfile's blob differs from this slot's last install, when the slot has no install record, and
  // always when the blob cannot be read (a lockfile missing at the sha, a wrong lockfile path)
  const env = jobEnv(process.env, cfg, recipe, recipe.db ? o.lane : undefined);
  const lb = await git(['rev-parse', `${full}:${p.lockfile}`], true);
  const blob = lb.code === 0 ? lb.out.trim() : '';
  if (stop.aborted) return null;
  if (!blob || !existsSync(lockState) || blob !== readFileSync(lockState, 'utf8')) {
    rmSync(lockState, { force: true }); // a half-done install must not count as the old one
    const from = fstatSync(io.fd).size;
    const r = await run(p.install, { cwd: dir, env, io, ms: p.installTimeout * 1000, stop });
    if (r.stopped) return null;
    if (r.startFailed) return err(`error: could not start ${p.install[0]}`);
    if (r.timedOut) return err(`error: timed out after ${Math.ceil(p.installTimeout / 60)} min`);
    if (r.code !== 0) return { state: 'failed', exit_code: r.code, text: summary(from) };
    writeFileSync(lockState, blob);
  }

  // 4. DB recipes need Docker. #6745: down is handed back (requeue.docker), never the job's failure: the runner stops claiming DB jobs
  const dockerUp = async (capture = false) => { // capture: keep its report out of the job log
    const d = await run(o.dockerInfo ?? ['docker', 'info'], { cwd: dir, env: genv, io, ms: DOCKER_MS, stop, capture });
    return !d.startFailed && d.code === 0;
  };
  const dockerDown = (): Draft => {
    writeSync(io.fd, '\nrunner: Docker is not running: handing the job back to the queue\n');
    return { state: 'error', exit_code: null, text: DOCKER_DOWN, requeue: { docker: true } };
  };
  if (recipe.db) {
    const up = await dockerUp();
    if (stop.aborted) return null;
    if (!up) return dockerDown();
  }

  // 5. steps under one deadline; 6. finally steps always run once steps have started, even after a throw
  const cwd = jobCwd(dir, recipe, params);
  // #4710: a DB job brings its stack up in its turn, before its deadline starts (the last of 9 lanes waits minutes)
  // #6913: a recipe whose first step only reuses the lane's running stack (and clones a template database) starts none:
  // its check says so, and it does not wait. The check's stdout is captured; its command line and stderr go to the log.
  // The check and the first step are not one step: a stack that stops between them is cold-started with no gap (rare:
  // one job per lane)
  const running = recipe.db && o.stackTurn && recipe.stackRunning
    ? await run(expand(recipe.stackRunning, params), { cwd, env, io, ms: DOCKER_MS, stop, capture: true }) : null;
  if (stop.aborted) return null;
  if (running && !running.startFailed && running.code === 0) writeSync(io.fd, "runner: this lane's test stack already runs: no stack gap\n");
  else if (recipe.db && o.stackTurn) {
    const waited = await o.stackTurn(stop);
    if (stop.aborted) return null;
    if (waited) writeSync(io.fd, `runner: waited ${Math.ceil(waited / 1000)} s so this runner's test stacks do not start together\n`);
  }
  // #6673: jobs claimed together all saw the same free memory at claim time, and a stack takes its memory only once it is up:
  // read it again in the job's turn, and hand the job back (its lane is not at fault) when another stack would go under the minimum
  const held = recipe.db && o.lane !== undefined ? o.memHeld?.() : null;
  if (held && o.lane !== undefined) {
    const text = `DB lane ${o.lane} did not start its test stack: ${held}`;
    writeSync(io.fd, `runner: ${text}; handed back for a runner with free memory\n`);
    return { state: 'error', exit_code: null, text, requeue: { lane: o.lane, port: null, memory: true } };
  }
  const down = async () => {
    for (const argv of recipe.finally) {
      try { await run(expand(argv, params), { cwd, env, io, ms: FINALLY_MS }); } catch {}
    }
  };
  const from = fstatSync(io.fd).size;
  const counts = new TestCounts();
  const deadline = Date.now() + recipe.timeout * 1000;
  let out: Draft | undefined, retried = false, view: string | undefined, testRetries = 0;
  // #6913: each step's time, to compare recipes step by step (its place and program only, as in the failure text); written
  // once the steps are over, so it is never in a step's own last lines
  const times: string[] = [];
  try {
    for (const [i, argv] of recipe.steps.entries()) {
      const a = expand(argv, params);
      const before = view ?? tail(from);
      let at = fstatSync(io.fd).size; // where this step's own output starts
      const stepAt = Date.now();
      const step = () => run(a, { cwd, env, io, ms: Math.max(0, deadline - Date.now()), stop });
      let r: Ran;
      if (i === 0 && recipe.db) { // the stack-up step: one more try when only a container's health check ran out
        const s = await stackUp(async () => { at = fstatSync(io.fd).size; const x = await step(); return { r: x, out: tail(at) }; },
          async () => { writeSync(io.fd, '\nrunner: the test stack was slow to start (a container stayed unhealthy): taking it down and starting it once more\n'); await down(); },
          () => o.stackTurn?.(stop) ?? Promise.resolve(), () => stop.aborted);
        r = s.r;
        retried = s.retried;
        // #6368: a taken host port is this lane's fault: hand the job back instead of failing it
        // only when the port is one of this lane's own (a laneEnv value after {lane} filled it): a fixed port in the compose file, or
        // a port the output does not name, is the recipe's or the host's and would set every lane aside in turn
        const taken = r.code !== 0 && r.code !== null && !r.stopped && !r.timedOut && !r.startFailed && o.lane !== undefined ? takenPort(tail(at)) : null;
        if (taken?.port && o.lane !== undefined && o.cfg.laneEnv.some((n) => laneOwns(env[n], taken.port!))) {
          const what = `host port ${taken.port} is already in use`;
          const text = `DB lane ${o.lane} cannot start its test stack: ${what}`;
          writeSync(io.fd, `\nrunner: ${text}\n`);
          out = { state: 'error', exit_code: null, text, requeue: { lane: o.lane, port: taken.port } };
          break;
        }
      } else r = await step();
      const ownOutput = tail(at);
      const tests = await retryEbusy({ r, out: ownOutput }, a, params.files ?? [], cwd, logLines(io, at), async (args, file) => {
        writeSync(io.fd, `\nrunner: load-time EBUSY in ${file}; retrying that file once\n`);
        const start = fstatSync(io.fd).size;
        const next = await run(args, { cwd, env, io, ms: Math.max(0, deadline - Date.now()), stop });
        return { r: next, out: tail(start) };
      }, () => stop.aborted);
      r = tests.r;
      testRetries += tests.retried.length;
      times.push(`${i + 1} (${basename(a[0]!)}) ${((Date.now() - stepAt) / 1000).toFixed(1)} s`);
      if (view !== undefined || tests.retried.length) view = (before + '\n' + tests.out).slice(-TAIL);
      if (r.stopped) { out = null; break; }
      if (r.startFailed) { out = err(`error: could not start ${a[0]}`); break; }
      if (r.timedOut) { out = err(`error: timed out after ${Math.ceil(recipe.timeout / 60)} min`); break; }
      const stepNoFiles = counts.readStep(tests.retried.length ? tests.out.split('\n') : logLines(io, at));
      if (r.code !== 0) {
        // counts that show nothing failing would hide why the step failed (#4417: 542 passed, 0 failed, exit 1): name the
        // step (its place and program's base name only: the command line stays on the PC) and its own last lines, ahead
        // of the counts, so the board's 1000-char cut takes the counts first. Also check for named failures without counts.
        const s = summarize(view ?? tail(from), counts);
        // #6697: vitest without passWithNoTests exits 1 when no file matched: say that, not "no test failed". #6730: only when THIS
        // step found no file and the job ran no test at all; an earlier step's "no test files found" never hides this step's failure
        const none = !s.ran && stepNoFiles ? nothingRan({ ran: 0, skipped: 0, none: true }) : null;
        const text = none ? `${none} ${s.text}` : s.failed === 0 && s.named === 0
          ? `step ${i + 1} of ${recipe.steps.length} (${basename(a[0]!)}) exited ${r.code}, but no test failed. Its last lines:\n${afterCounts(tail(at)) || '(no output)'}\n${s.text}`
          : s.text;
        out = { state: 'failed', exit_code: r.code, text, ...(none && { nothing_ran: true as const }) };
        // #6745: a DB step that failed because Docker died under it is handed back, not failed. One probe, on a failed DB step only,
        // after the summary is read: its own lines must not become the step's "last lines"
        if (recipe.db && !(await dockerUp(true))) out = stop.aborted ? null : dockerDown();
        break;
      }
    }
    if (out === undefined) {
      const s = summarize(view ?? tail(from), counts);
      // #6697: every test skipped (a DB test without DATABASE_URL), no test file found, or no test at all is not a pass, unless the
      // recipe says such a run is fine (runner.json passIfNothingRan)
      const none = recipe.passIfNothingRan ? null : nothingRan(s);
      // #6588: skipped cases among the rest, as the recipe says (runner.json skips); first in the text, ahead of the board's 1000-char cut
      const skipped = !none && s.skipped > 0 ? recipe.skips : 'pass';
      out = none ? { state: 'failed', exit_code: 0, text: `${none} ${s.text}`, nothing_ran: true }
        : skipped === 'fail' ? { state: 'failed', exit_code: 0, text: `${s.skipped} cases skipped: run them under a recipe that provides what they need (a database: itest). ${s.text}` }
        : { state: 'passed', exit_code: 0, text: skipped === 'warn' ? `PASSED WITH ${s.skipped} SKIPPED. ${s.text}` : s.text };
    }
  } finally {
    if (times.length) writeSync(io.fd, `runner: step times: ${times.join(', ')}\n`);
    await down();
  }
  if (out?.requeue) return stop.aborted ? null : out; // handed back untouched: the board's reason is its own text
  if (retried && out) out = { ...out, text: `${STACK_RETRIED} ${out.text}` }; // first: the board's 1000-char cut keeps it
  if (testRetries && out) out = { ...out, text: `Retried ${testRetries} test file(s) once after a load-time EBUSY. ${out.text}` };
  // #4922: a teardown that read a crash out of the test database's log prints this line; it explains the failures, so it
  // leads the summary (db/pg.ts databaseLost)
  const lost = /^database lost: .*$/m.exec(tail(from))?.[0];
  if (lost && out) out = { ...out, text: `${lost}\n${out.text}` };
  return stop.aborted ? null : out;
}

// #6654: what a review job reviews, read in the slot clone after its fetch of origin's branches
type Target = { agent: string; head: string; base: string; main: string; tip: string; diff: string; cutAt: number | null; text: { description: string; prompt: string } };
type Git = (args: string[], capture?: boolean) => Promise<Ran>;
const AGENT_SETUP = /(?:^|\/)(?:\.claude\/|CLAUDE(?:\.local)?\.md$)/i;

/** The PR head (refs/pull/<n>/head, kept outside refs/remotes), which must be on a branch of origin (a fork's is on none, as for
 *  PR jobs); the main tip and its merge base with the head (not GitHub's merge ref: it goes stale); the diff between them; the
 *  agent's text from the main tip, so a PR cannot rewrite its own reviewer. null: stopped. */
export async function reviewTarget(git: Git, stop: AbortSignal, pr: number, agent: string, cfg: Review, retry: { waits: readonly number[]; log: (line: string) => void }): Promise<Target | { error: string; unreachable?: true } | null> {
  if (!cfg.agents.includes(agent)) return { error: `error: ${agent} is not one of the reviewers runner.json allows here` };
  const out = async (args: string[]) => { const r = await git(args, true); return stop.aborted ? null : r.code === 0 ? r.out : ''; };
  // #7420: tried again while it fails; "no head" only when origin answered so, else origin could not be reached
  let answered: boolean | null = null;
  const hf = await fetchOrigin(git, ['fetch', '--no-tags', 'origin', `+refs/pull/${pr}/head:refs/cb-review/${pr}`], stop, retry.log, retry.waits,
    async () => (answered = await pullMissing(git, pr)) === true);
  if (stop.aborted) return null;
  if (hf.missing) return { error: `error: PR #${pr} has no head on origin (a wrong number, or GitHub has not made it yet)` };
  if (hf.code !== 0) return answered === null ? { error: `error: PR #${pr}: origin could not be reached`, unreachable: true } : { error: `error: PR #${pr}: its head could not be fetched from origin` };
  const head = (await out(['rev-parse', '--verify', '--quiet', `refs/cb-review/${pr}^{commit}`]))?.trim();
  if (head === undefined) return null;
  if (!/^[0-9a-f]{40}$/.test(head)) return { error: `error: PR #${pr} has no head on origin` };
  const on = await onOriginBranch(git, head, stop, retry); // #7436: a push in between is fetched, not refused
  if (on === null) return null;
  if (on === 'unreachable') return { error: `error: PR #${pr}: origin could not be reached`, unreachable: true };
  if (on === 'failed') return { error: `error: PR #${pr}: could not tell whether its head is on a branch of origin: see the job log` };
  if (on === 'fork') return { error: `error: PR #${pr} is not from a branch of this repo (its head is on no branch of origin: a fork, or a deleted branch): it is not reviewed` };
  // the default branch as origin says it now: the slot's own refs/remotes/origin/HEAD is never refreshed, and an earlier job's
  // code could point it at its branch, whose agent text would then be "main's". The branch ref itself the fetch above forced
  const sym = await out(['ls-remote', '--symref', 'origin', 'HEAD']);
  if (sym === null) return null;
  let main = /^ref: refs\/heads\/([A-Za-z0-9._/-]{1,200})\tHEAD$/m.exec(sym)?.[1] ?? '', tip = '';
  if (main.split('/').includes('..')) main = '';
  for (const n of main ? [main] : ['main', 'master']) {
    const t = await out(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${n}^{commit}`]);
    if (t === null) return null;
    if (/^[0-9a-f]{40}$/.test(t.trim())) { main = n; tip = t.trim(); break; }
  }
  if (!tip) return { error: 'error: origin has no main branch to review against' };
  const base = (await out(['merge-base', tip, head]))?.trim();
  if (base === undefined) return null;
  if (!/^[0-9a-f]{40}$/.test(base)) return { error: `error: PR #${pr} shares no history with ${main}` };
  const file = `.claude/agents/${agent}.md`;
  const af = await git(['cat-file', 'blob', `${tip}:${file}`], true);
  if (stop.aborted) return null;
  if (af.code !== 0) return { error: `error: no ${file} on ${main} at ${tip.slice(0, 12)}: the reviewer must be merged before it reviews` };
  const text = af.out.length <= AGENT_MAX ? agentPrompt(af.out) : null;
  if (!text) return { error: `error: ${file} on ${main} at ${tip.slice(0, 12)} is empty or too large to be a prompt` };
  // no external diff or textconv: a repo's .gitattributes must not run a program here
  const whole = await out(['diff', '--no-color', '--no-ext-diff', '--no-textconv', base, head]);
  if (whole === null) return null;
  const diff = dropSecretFiles(whole); // the copy leaves those files out: their changes stay out of the diff too
  const cutAt = diff.length > DIFF_MAX ? DIFF_MAX : null;
  return { agent, head, base, main, tip, text, cutAt, diff: cutAt ? `${diff.slice(0, DIFF_MAX)}\n[the diff is cut here at ${DIFF_MAX} characters]\n` : diff };
}

/** Runs the reviewer agent once in a copy of the head's tracked files (no .git, no install, no secret-shaped names, no links), with
 *  the diff beside them; claude gets an allow-listed env (no CB_*, no tokens, no database URL), read-only tools, no settings and no
 *  MCP server. The copy goes afterwards. */
async function reviewRun(t: Target, o: { dir: string; git: Git; io: Io; stop: AbortSignal; review: Review; pr: number; job: number }): Promise<Draft> {
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'cb-review-')));
  try {
    const tree = join(tmp, 'tree');
    mkdirSync(tree);
    const ls = await o.git(['ls-tree', '-r', '-l', '-z', t.head], true);
    if (o.stop.aborted) return null;
    if (ls.code !== 0) throw new Error(`git ls-tree exited ${ls.code}`);
    const root = realpathSync.native(o.dir) + sep;
    let skipped = 0;
    for (const e of ls.out.split('\0')) {
      const m = /^(\d{6}) (\w+) [0-9a-f]+ +(-|\d+)\t([^]+)$/.exec(e);
      // regular files only: never a link (120000) or a submodule (160000)
      if (!m || m[2] !== 'blob' || (m[1] !== '100644' && m[1] !== '100755')) continue;
      const f = m[4]!;
      // the PR's own agent setup (.claude/, CLAUDE.md) stays out too: claude runs with no settings, but a PR must not be able to
      // define agents or memory for the run that reviews it. The diff still shows any change to them
      if (SECRET.test(f) || AGENT_SETUP.test(f) || f === DIFF_FILE || Number(m[3]) > FILE_MAX) { skipped++; continue; }
      try {
        const src = join(o.dir, f);
        if (!lstatSync(src).isFile()) continue;
        const real = realpathSync.native(src);
        if (!real.startsWith(root)) continue;
        mkdirSync(dirname(join(tree, f)), { recursive: true });
        copyFileSync(real, join(tree, f));
      } catch {}
    }
    writeFileSync(join(tree, DIFF_FILE), t.diff);
    const agents = join(tmp, 'agents.json'), mcp = join(tmp, 'mcp.json');
    writeFileSync(agents, agentsJson(t.agent, t.text));
    writeFileSync(mcp, '{ "mcpServers": {} }\n');
    if (skipped) writeSync(o.io.fd, `runner: ${skipped} file(s) not copied for the reviewer (secret-shaped names, agent setup, or over ${FILE_MAX} bytes)\n`);
    const env = childEnv();
    const claude = claudeCommand(env);
    if (!claude) return err('error: claude is not installed for the runner\'s user (not on its PATH, nor in ~/.local/bin): install Claude Code there, signed in');
    const args = claudeReviewArgs({ ask: reviewAsk(t, t.cutAt), model: o.review.model, budgetUsd: o.review.budgetUsd, agents, agent: t.agent, mcp });
    const r = await run([...claude, ...args], { cwd: tree, env, io: o.io, ms: o.review.timeout * 1000, stop: o.stop, capture: true,
      show: `claude -p <review of PR #${o.pr}> --agent ${t.agent} --model ${o.review.model} --max-budget-usd ${o.review.budgetUsd.toFixed(2)} --tools Read,Grep,Glob` });
    if (r.stopped || o.stop.aborted) return null;
    if (r.startFailed) return err('error: could not start claude: install Claude Code for the runner\'s user, signed in');
    if (r.timedOut) return err(`error: the reviewer did not finish within ${o.review.timeout} s`);
    const a = readAnswer(r.out, r.code);
    writeSync(o.io.fd, `runner: reviewer ${t.agent} ${a.ok ? 'answered' : 'stopped'}${a.cost !== null ? ` (cost $${a.cost.toFixed(2)})` : ''}\n`);
    if (!a.ok) return err(`error: ${a.why}`);
    const findings = mask(a.text);
    writeSync(o.io.fd, `runner: review findings:\n${findings}\n`);
    const note = reviewNote({ agent: t.agent, pr: o.pr, head: t.head, base: t.base, main: t.main, tip: t.tip, job: o.job, cost: a.cost }, a.text);
    return { state: 'passed', exit_code: 0, text: `${t.agent} reviewed PR #${o.pr}: ${findings.replace(/\s+/g, ' ').trim().slice(0, 600)}`, note };
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch (e: any) { writeSync(o.io.fd, `runner: could not remove the reviewer's copy ${tmp} (${e?.code ?? e})\n`); }
  }
}

/** #6430: the branches of origin as the superseded check reads them: every branch's tip by name
 *  (without refs/remotes/origin/; refs/remotes/origin/ alone, so a ref an earlier job planted under another remote's name never counts),
 *  and the default branch (main, else master; null: neither). Never origin/HEAD: a job's code owns the slot's .git between the runner's
 *  calls and the fetch never rewrites that symref, so a job could repoint it. null when the branches cannot be listed. */
export async function originBranches(git: (args: string[], capture?: boolean) => Promise<{ code: number | null; out: string }>): Promise<{ tips: Map<string, string>; dflt: string | null } | null> {
  const list = await git(['for-each-ref', '--format=%(objectname) %(refname:lstrip=3)', 'refs/remotes/origin/'], true);
  if (list.code !== 0) return null;
  const tips = new Map(list.out.split('\n').map((l) => l.trim().split(' ')).filter((w) => w.length === 2 && w[1] !== 'HEAD').map(([sha, name]) => [name!, sha!] as [string, string]));
  const dflt = ['main', 'master'].find((n) => tips.has(n)) ?? null;
  return { tips, dflt };
}

/** #6368: hands a job whose lane's port is taken (#6745: or that found Docker down; #6673: or that met too little free memory, not counted) back to the queue. True when the board queued it again; false when the caller
 *  ends it as an error (the 4th hand-back, a job that ended meanwhile, a refusal, a board from before job_requeue). */
export async function handBack(board: Board, runner: string, id: number, claimNo: number, r: Result, say: (m: string) => void): Promise<boolean> {
  const q = r.requeue;
  const docker = !!q && 'docker' in q;
  const memory = !!q && 'lane' in q && !!q.memory;
  const origin = !!q && 'origin' in q; // #7420: counted, so an origin no runner reaches ends the job after the cap
  const words = r.summary.replace(/^error: /, '');
  try {
    // #6673: a memory hand-back is not counted toward the cap (rv455); a port or Docker hand-back sends the 3 arguments an older board takes
    const reason = docker ? DOCKER_REQUEUED : origin ? `${words}: the job waits in the queue for another try` : r.summary;
    const answer = await board('job_requeue', { id, runner, reason, ...(memory ? { counted: false } : {}), claim_no: claimNo });
    if (answer === 'queued') {
      say(`job #${id}: ${docker ? 'Docker is not running; back in the queue until it answers'
        : origin ? `${words}; back in the queue`
        : memory ? `${r.summary}; back in the queue, for a runner with free memory`
        : `${r.summary}; back in the queue, DB lane ${q && 'lane' in q ? q.lane : '?'} set aside for a while`}`);
      return true;
    }
    if (answer === 'cap') say(`job #${id}: handed back 3 times already (cap): ending it as an error`);
    else say(`job #${id}: not handed back (it is no longer this runner's running job)`);
  } catch (e: any) {
    say(`job #${id}: the board did not take it back (job_requeue: ${e?.message ?? e}); ending it as an error`);
  }
  return false;
}

/** #6430: is the sha one a branch has moved past? `held` is every origin branch holding it, tips every origin branch's head (both
 *  by branch name, without refs/remotes/origin/), base the default branch (null: unknown). Not superseded when any branch tip is
 *  the sha (it is current somewhere), or when the default branch holds it (a main commit, or a merged one, is run on purpose: main
 *  always moves and every feature branch holds the main commits it grew from). Else the first holder by name, with its tip. */
export function supersededBy(sha: string, held: string[], tips: Map<string, string>, base: string | null): { branch: string; tip: string } | null {
  for (const t of tips.values()) if (t === sha) return null;
  if (base !== null && held.includes(base)) return null;
  const n = [...held].sort()[0];
  const tip = n === undefined ? undefined : tips.get(n);
  return n !== undefined && tip !== undefined ? { branch: n, tip } : null;
}

/** job_finish. A board that cannot be reached, or answers with anything but a refusal (too many connections, a
 *  restart: a connection, serialization, resource, operator or transaction-state SQLSTATE: classes 08 40 53 57 25), is retried every 30 s until the finish lands or the job is no longer this runner's
 *  running job ('gone': it ended on the board, e.g. cancelled just before). A refusal (a `raise`, P0001) gets one resend: the summary becomes a pointer to the log (and the
 *  exit code is dropped unless the refusal was the summary's `looks like`); a second refusal is logged and given up ('gave-up'), so
 *  the slot frees. Any other board error (a missing function, no permission) is logged and given up the same way. */
export async function finish(board: Board, runner: string, id: number, claimNo: number, r: Result, say: (m: string) => void, wait = 30_000): Promise<'done' | 'gone' | 'gave-up'> {
  const withheld = `summary withheld: see cb job log ${id}`;
  let { exit_code, summary } = r;
  // #6654: a review's findings go on its card first, while the job is still this runner's running job (job_note checks that).
  // A refusal (a sensitive-looking text, P0001) is final; a connection or load error is tried 3 times, as the run is paid for.
  // What does not land is said in the summary and the runner log
  if (r.note) {
    let why: string | null = null;
    for (let k = 1; ; k++) {
      try { why = await board('job_note', { id, runner, note: r.note, claim_no: claimNo }) === true ? null : 'the board no longer holds the job'; break; } catch (e: any) {
        why = e?.message ?? String(e);
        const transient = e?.name !== 'PostgresError' || /^(08|40|53|57|25)/.test(e.code ?? ''); // as the finish loop below reads them
        if (!transient || k >= 3) break;
        await new Promise((ok) => setTimeout(ok, wait));
      }
    }
    if (why) {
      say(`job #${id}: the review note did not reach the card (${why})`);
      summary = cut(`The findings did not reach the card (see cb job log ${id}). ${summary}`, 1000);
    }
  }
  for (;;) {
    try {
      const diagnostic = r.nothing_ran && summary === r.summary ? { nothing_ran: true } : {};
      return await board('job_finish', { id, runner, state: r.state, exit_code, summary, claim_no: claimNo, ...diagnostic }) === true ? 'done' : 'gone';
    } catch (e: any) {
      if (e?.name === 'PostgresError' && e.code !== 'P0001' && !/^(08|40|53|57|25)/.test(e.code ?? '')) {
        say(`job #${id}: the board cannot take its end (${e.message}); giving up, it stays running until the next runner start`);
        return 'gave-up';
      }
      if (e?.name !== 'PostgresError' || e.code !== 'P0001') {
        say(`job #${id}: the board did not take its end (${e?.message ?? e}); retrying in ${wait / 1000} s`);
        await new Promise((ok) => setTimeout(ok, wait));
        continue;
      }
      if (summary === withheld) {
        say(`job #${id}: the board refused its end (${e.message}); giving up, it stays running until the next runner start`);
        return 'gave-up';
      }
      if (!/looks like/.test(e.message)) {
        say(`job #${id}: the board refused its end (${e.message}); sending it again without the summary`);
        exit_code = null;
      }
      summary = withheld;
    }
  }
}
