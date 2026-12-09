// #5227: the guard's timing rows, shared by every guard test file that times evaluate(): CPU time, a budget from this
// machine's own pace, the load beside a slow run, and growth against the same case at a quarter of the size.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluate } from '../kit/guard/core.mjs';

// A fail-closed hook has one way left to fail open: running past its timeout. Each case below is a path that reads more
// than its own word (most took seconds to minutes before #4002's fix rounds); the rules it reaches are now linear in the
// command's length, or bounded per word (the kill scan's 64-word window; at most 16 git/gh/az commands per segment).
// #4402: the budget is this machine's. A fixed piece of plain JS work (no guard code: a guard regression must not raise
// its own budget) sets the pace: 25 times its best of 5, never under 1 s. A machine that runs it in under 40 ms (the PC)
// keeps the 1 s budget; the VPS's slower cores (about 70 ms) get about 1.7 s. The margin is thin: with review #5's
// unbounded open( scan put back, its case took 1.9 s on the PC against the 1 s budget (the review of #4402). So the
// multiplier must not be raised: a slower machine gets more time only through the reference.
// #5227: the timing rows measure CPU time, not the wall clock. evaluate() is synchronous work of one
// thread, so its CPU time is the same on a busy machine and a quiet one up to cache effects, while the wall clock also
// counts every wait for a core that a loaded PC (seats, review agents, a release suite) makes. A linear-time regression
// still shows (the work itself grows), a busy machine no longer does. Milliseconds of user plus system time.
// The main thread's own CPU time (Node 23.9+): process.cpuUsage also counts the garbage collector's helper threads, which read
// 30% above the wall clock on the PC runner (job 18228) and move with the load. The fallback is the process's.
export const cpuNow = () => { const u = typeof process.threadCpuUsage === 'function' ? process.threadCpuUsage() : process.cpuUsage(); return (u.user + u.system) / 1000; };
export function machineBudget() {
  const s = 'a line of notes\n'.repeat(37500);
  let best = Infinity, n = 0;
  for (let i = 0; i < 6; i++) {
    const t = cpuNow();
    for (let k = 0; k < 5; k++) n += s.split('\n').map((l) => l.trim()).join(' ').replace(/\s+/g, ' ').length + (s.match(/notes/g)?.length ?? 0);
    if (i > 0) best = Math.min(best, cpuNow() - t); // the first round warms up
  }
  assert.ok(n > 0);
  return Math.max(1000, Math.round(best * 25));
}

// #4832: a busy runner slows every core for as long as other jobs run, so reruns alone do not help, and the budget above
// is set once, from a reference too short to show it. A run over that budget is held to the load beside it: the same plain
// work, six rounds of it, timed right after the run. The budget is 8 times that, never under the machine's own and never
// over twice it. The quietest reading seen on the PC runner was 139 ms (1.1 s of 1 s), the busiest 275 ms (the cap of
// 2 s), so a regression under twice the budget can pass while the runner is busy; a quiet run still fails it
export function loadReference() {
  const s = 'a line of notes\n'.repeat(37500);
  let n = 0;
  const from = cpuNow();
  for (let k = 0; k < 30; k++) n += s.split('\n').map((l) => l.trim()).join(' ').replace(/\s+/g, ' ').length + (s.match(/notes/g)?.length ?? 0);
  assert.ok(n > 0);
  return cpuNow() - from;
}
export const loadBudget = (base: number, reference: number) => Math.min(2 * base, Math.max(base, Math.round(8 * reference)));

// #4807: one slow run of a case on a busy machine is no regression. A case over budget runs again, twice at most, and the
// run furthest inside its budget counts: a real slowdown is over every time. The guard keeps its last stripped text and
// its HOME answers between calls, so a rerun gets `again` to change its text by, after a small command
export function bestRun(run: (again: number) => unknown, base: number, now = cpuNow, reference = loadReference) {
  let best = { ms: Infinity, budget: base, load: 0 };
  for (let again = 0; again < 3 && best.ms >= best.budget; again++) {
    if (again > 0) evaluate({ tool: 'shell', command: 'ls', role: 'builder' });
    const from = now();
    run(again);
    const ms = now() - from;
    const load = ms < base ? 0 : reference();
    const budget = loadBudget(base, load);
    if (ms - budget < best.ms - best.budget) best = { ms, budget, load };
  }
  return best;
}

// the one timing assertion: a case that needed the load's allowance says so in the job log
export function withinBudget(name: string, run: (again: number) => unknown, base: number) {
  const { ms, budget, load } = bestRun(run, base);
  const said = `${name} took ${Math.round(ms)} ms at best (budget ${budget} ms; this machine's own ${base} ms, load reference ${Math.round(load)} ms)`;
  if (ms >= base) console.log(`over this machine's own budget: ${said}`);
  assert.ok(ms < budget, said);
}

// #5227: a row that sits near its absolute budget even on a quiet machine (an 800 KB run of backslashes takes 1.6 s of a 2 s cap)
// cannot be judged by that budget under load: it is judged by growth instead. The same case at a quarter of the size is timed
// the same way, and the time must grow like the text: 4 times the text may take at most 8 times as long (linear is 4,
// quadratic 16). The smaller run must really be smaller (the case's text shrinks with it), so a case of fixed size gets no pass
// "Really smaller" is read off the text, not the clock: a case registers the length of its text (sized), and one that did not,
// or whose smaller form is not at most a third of it, is judged by its budget alone
// Growth excuses a row only a little: up to GROWTH_CEILING times its load budget (a row that took 2.5 s against a 1.9 s budget is
// near the 8 s hook limit when the work runs three times, and is not excused whatever its ratio), and only when 4 times the text
// took under GROWTH_BOUND times as long (linear reads 3.9-4.7 on the runner, quadratic 16: a ratio of 5 has room for noise and
// still fails a quadratic scan that adds a third to a linear run)
export const GROWTH_BOUND = 5, GROWTH_CEILING = 1.5;
export const textLength = new WeakMap<object, number>();
export const sized = <T extends (again: number) => unknown>(run: T, command: string): T => (textLength.set(run, command.length), run);
function shrinks(full: object, quarter: object) {
  const big = textLength.get(full), small = textLength.get(quarter);
  return big !== undefined && small !== undefined && small * 3 <= big;
}

// For two-size rows, a full run under 300 ms already meets the assertion.
export function slowGrowth(make: (size: number) => string, time: (command: string) => number, attempts: number) {
  const full = make(2);
  let big = time(full);
  if (big < 300) return null;
  const half = make(1);
  let small = time(half);
  for (let again = 1; again < attempts && big >= 300 && big / Math.max(small, 20) > 3.2; again++) {
    const suffix = ' '.repeat(again);
    small = Math.min(small, time(half + suffix));
    big = Math.min(big, time(full + suffix));
  }
  return big < 300 || big / Math.max(small, 20) <= 3.2 ? null : `${Math.round(small)} ms, ${Math.round(big)} ms at twice the size`;
}
// The CPU clock moves in steps (15.6 ms on Windows). A reading of a few steps is mostly rounding, so a pair whose smaller run is
// under MIN_STEPS steps is not measurable and is never excused: the ratio of two such readings ranged from 3.0 to 6.0 for the same
// linear work. The step is measured, not assumed: spin until the clock moves, then time the next move.
export const MIN_STEPS = 20;
export const steps = new Map<() => number, number>();
export function clockStep(now: () => number) {
  let step = steps.get(now);
  if (step === undefined) {
    let a = now();
    while (now() === a) { /* spin to the start of a step */ }
    a = now();
    let b = now();
    while ((b = now()) === a) { /* and through the next one */ }
    step = b - a;
    steps.set(now, step);
  }
  return step;
}
// A row over its budget is read as the median of three pairs (the ratio of one pair ranged 2.6-5.05 under the load of a busy
// day, for linear work; the median of three has under a one in fifty chance of passing 5)
// The smaller run is repeated back to back until the window is MIN_STEPS steps long, and the window divided by its repeats: the 200 KB
// quarter of the 800 KB backslash row took 234-515 ms across loaded runs, and under 20 steps (312 ms) it was never excused. At most
// MAX_REPEATS repeats: a run of a few microseconds does not become a measurement by repeating it a million times.
export const MAX_REPEATS = 16;
// #5227 (lead, option d): growth is the median of PAIRS pairs. Three pairs still read 5.1-5.5 for linear rows on the loaded
// runner (job 39614); the median of five needs three of five pairs over the bound, with the bound unchanged
export const PAIRS = 5;
export function bestWindow(run: (again: number) => unknown, now: () => number) {
  const first = bestRun(run, 1, now, () => 0);
  const need = MIN_STEPS * clockStep(now);
  if (first.ms >= need) return first;
  // runs are added until the window itself reaches 20 steps (never a count worked out from an estimate), then the window is divided
  // by the runs it took; the best of three windows counts. A window that hits MAX_REPEATS short of 20 steps is not measurable.
  let best = Infinity, bestRuns = 1, again = 8;
  for (let w = 0; w < 3; w++) {
    const from = now();
    let runs = 0, spent = 0;
    do { run(again++); runs++; spent = now() - from; } while (spent < need && runs < MAX_REPEATS);
    if (spent / runs < best / bestRuns) { best = spent; bestRuns = runs; }
  }
  return { ms: best / bestRuns, window: best, budget: 1, load: 0 };
}
export function grownLike(full: (again: number) => unknown, quarter: (again: number) => unknown, now = cpuNow, pairs = 1) {
  const seen = Array.from({ length: pairs }, () => ({ a: bestRun(full, 1, now, () => 0), b: bestWindow(quarter, now) }))
    .sort((x, y) => x.a.ms / Math.max(x.b.ms, 1) - y.a.ms / Math.max(y.b.ms, 1));
  const { a, b } = seen[seen.length >> 1];
  const ratio = a.ms / Math.max(b.ms, 1);
  const measurable = ('window' in b ? b.window : b.ms) >= MIN_STEPS * clockStep(now);
  const shrunk = shrinks(full, quarter);
  return { big: a.ms, small: b.ms, ratio, measurable, shrunk, fine: measurable && shrunk && ratio < GROWTH_BOUND };
}
// the verdict for a row over its budget, as a pure function of what was measured (the proof rows feed it the mutations)
export const excused = (g: { ms: number; fine: boolean }, budget: number) => g.fine && g.ms <= GROWTH_CEILING * budget;
export function withinBudgetOrGrowth(name: string, run: (again: number) => unknown, quarter: ((again: number) => unknown) | undefined, base: number) {
  const { ms, budget, load } = bestRun(run, base);
  const said = `${name} took ${Math.round(ms)} ms at best (budget ${budget} ms; this machine's own ${base} ms, load reference ${Math.round(load)} ms)`;
  if (ms >= base) console.log(`over this machine's own budget: ${said}`);
  if (ms < budget) return;
  assert.ok(quarter && shrinks(run, quarter), `${said}; no sufficiently smaller registered input`);
  assert.ok(ms <= GROWTH_CEILING * budget, `${said}; exceeds the growth ceiling ${Math.round(GROWTH_CEILING * budget)} ms`);
  const g = grownLike(run, quarter, cpuNow, PAIRS);
  if (g && !g.measurable) console.log(`over budget and not measurable by growth: ${name}: the quarter-size run took ${Math.round(g.small)} ms, under ${MIN_STEPS} steps of the CPU clock`);
  console.log(`over budget, judged by growth: ${name}: ${g ? `${Math.round(g.big)} ms against ${Math.round(g.small)} ms at a quarter of the size (ratio ${g.ratio.toFixed(1)}; ceiling ${Math.round(GROWTH_CEILING * budget)} ms)` : 'no smaller form'}`);
  assert.ok(g && excused({ ms, fine: g.fine }, budget), `${said}; and it is not excused by growth${g ? ` (${Math.round(g.big)} ms against ${Math.round(g.small)} ms at a quarter of the size, ratio ${g.ratio.toFixed(1)}; excused only up to ${Math.round(GROWTH_CEILING * budget)} ms and under a ratio of ${GROWTH_BOUND})` : ''}`);
}

// Seat hooks load the guard per command. Keep unrelated rows' JIT history out of this row's CPU measurements.
// #7464: the row goes in a temp file the worker is given by path, not on stdin: on the MacBook a worker stood in its blocking read
// of stdin for 7 minutes, the end of the input never reaching it. And the worker has a timeout: a row's worst honest path is 18
// full-size runs (3 in bestRun, 3 in each of PAIRS growth pairs), each at most GROWTH_CEILING times a budget of at most 2 base,
// so 60 base and 30 s for Node's start leave room on a loaded runner, while a hang is a red row in minutes, not a lost hour.
// worker and timeoutMs: for the test of this (guard-timing-hang-7464)
export function runTimingRow(row: TimingRow, o: { worker?: string; timeoutMs?: number } = {}) {
  const worker = o.worker ?? fileURLToPath(new URL('./guard-timing-worker.ts', import.meta.url));
  const timeoutMs = o.timeoutMs ?? 60 * row.base + 30_000;
  const dir = mkdtempSync(join(tmpdir(), 'cb-timing-row-'));
  try {
    const file = join(dir, 'row.json');
    writeFileSync(file, JSON.stringify(row));
    const child = spawnSync(process.execPath, [worker, file], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL' });
    if ((child.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') {
      if (child.stdout) process.stdout.write(child.stdout);
      throw new Error(`${row.name}: the timing worker did not end within ${timeoutMs} ms and was killed${child.stderr ? `: ${child.stderr}` : ''}`);
    }
    if (child.error) throw child.error;
    if (child.stdout) process.stdout.write(child.stdout);
    assert.equal(child.status, 0, child.stderr || `${row.name} timing child exited with ${child.signal ?? child.status}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export type TimingRow = { name: string; base: number } & (
  { kind: 'long' } |
  { kind: 'shell'; full: string | string[]; quarter: string | string[]; branch?: string; freshBash?: true }
);

export function timeFreshGuard(name: string, full: string | string[], quarter: string | string[], branch: string | undefined, base: number) {
  runTimingRow({ kind: 'shell', name, full, quarter, branch, base });
}
