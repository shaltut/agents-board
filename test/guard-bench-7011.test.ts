// #7011: the cases and budget calibration from main 9331e3cf, measured unchanged on every base.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';
import { Session } from 'node:inspector/promises';
const profiler = new Session();
test.before(async () => {
  profiler.connect();
  await profiler.post('Profiler.enable');
  await profiler.post('Profiler.start');
});
test.after(async () => {
  const { profile } = await profiler.post('Profiler.stop');
  const hits = new Map<string, number>();
  for (const node of profile.nodes) {
    const name = node.callFrame.functionName;
    hits.set(name, (hits.get(name) ?? 0) + (node.hitCount ?? 0));
  }
  console.log('CPU self samples', JSON.stringify([...hits].sort((a,b) => b[1] - a[1]).slice(0, 20)));
  const rows = profile.nodes.flatMap(node => (node.positionTicks ?? []).map(pos => ({
    name: node.callFrame.functionName, line: pos.line, ticks: pos.ticks,
  }))).sort((a, b) => b.ticks - a.ticks);
  console.log('CPU sample leaders', JSON.stringify(rows.slice(0, 15)));
  profiler.disconnect();
});

function machineBudget() {
  const s = 'a line of notes\n'.repeat(37500);
  let best = Infinity, n = 0;
  for (let i = 0; i < 6; i++) {
    const t = performance.now();
    for (let k = 0; k < 5; k++) n += s.split('\n').map((l) => l.trim()).join(' ').replace(/\s+/g, ' ').length + (s.match(/notes/g)?.length ?? 0);
    if (i > 0) best = Math.min(best, performance.now() - t); // the first round warms up
  }
  assert.ok(n > 0);
  return Math.max(1000, Math.round(best * 25));
}

// #4832: a busy runner slows every core for as long as other jobs run, so reruns alone do not help, and the budget above
// is set once, from a reference too short to show it. A run over that budget is held to the load beside it: the same plain
// work, six rounds of it, timed right after the run. The budget is 8 times that, never under the machine's own and never
// over twice it. The quietest reading seen on the PC runner was 139 ms (1.1 s of 1 s), the busiest 275 ms (the cap of
// 2 s), so a regression under twice the budget can pass while the runner is busy; a quiet run still fails it
function loadReference() {
  const s = 'a line of notes\n'.repeat(37500);
  let n = 0;
  const from = performance.now();
  for (let k = 0; k < 30; k++) n += s.split('\n').map((l) => l.trim()).join(' ').replace(/\s+/g, ' ').length + (s.match(/notes/g)?.length ?? 0);
  assert.ok(n > 0);
  return performance.now() - from;
}
const loadBudget = (base: number, reference: number) => Math.min(2 * base, Math.max(base, Math.round(8 * reference)));

test('#7011: the same-line assignment timing, best of three per case', () => {
  const budget = machineBudget();
  const asBuilder = (command: string) => (again = 0) => evaluate({ tool: 'shell', command: command + ' '.repeat(again), role: 'builder', protectedBranches: ['development'] });
  const kb200 = (s: string) => s.repeat(Math.ceil(200000 / s.length));
  const cases: [string, (again: number) => unknown][] = [
    ['#4737, 200 KB of same-line assignments and uses', asBuilder(kb200('x=git; $x status; '))],
  ];

  const failed: string[] = [];
  for (const [name, run] of cases) {
    const samples: number[] = [];
    let error = false;
    for (let again = 0; again < 3; again++) {
      if (again) evaluate({ tool: 'shell', command: 'ls', role: 'builder' });
      const from = performance.now();
      try {
        run(again);
        samples.push(performance.now() - from);
      } catch {
        error = true;
      }
    }
    const best = Math.min(...samples);
    const reference = best < budget ? 0 : loadReference();
    const limit = loadBudget(budget, reference);
    const pass = !error && best < limit;
    console.log(JSON.stringify({ name, samples_ms: samples.map(Math.round), best_ms: samples.length ? Math.round(best) : null,
      budget_ms: limit, base_ms: budget, reference_ms: Math.round(reference), pass }));
    if (!pass) failed.push(name);
  }
  assert.deepEqual(failed, [], 'timing cases over budget or unable to complete');
});
