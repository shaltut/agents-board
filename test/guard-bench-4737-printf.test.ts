import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';
import { cpuNow, excused, grownLike, loadBudget, loadReference, machineBudget, PAIRS, sized } from './guard-timing.ts';

test('#4737: isolated open printf formats at both main fixture sizes', () => {
  const base = machineBudget();
  function build(kb: number) {
    const kb200 = (s: string) => s.repeat(Math.ceil(kb * 1000 / s.length));
    const command = kb200("$(printf '%s ") + kb200('$(echo -n -n ');
    return sized((again = 0) => evaluate({ tool: 'shell', command: command + ' '.repeat(again), role: 'builder', protectedBranches: ['development'] }), command);
  }
  function measure(run: ReturnType<typeof build>) {
    const samples = [];
    for (let again = 0; again < 3; again++) {
      if (again) evaluate({ tool: 'shell', command: 'ls', role: 'builder' });
      const start = cpuNow();
      run(again);
      const ms = cpuNow() - start;
      const load = ms < base ? 0 : loadReference();
      samples.push({ ms, load, budget: loadBudget(base, load) });
    }
    // main selects the sample furthest inside its own budget and stops on the first pass.
    const best = samples.reduce((a, b) => a.ms < a.budget || a.ms - a.budget <= b.ms - b.budget ? a : b);
    return { samples, best_ms: Math.min(...samples.map(s => s.ms)), judged: best };
  }
  const full = build(200), quarter = build(50);
  const large = measure(full), small = measure(quarter);
  const growth = grownLike(full, quarter, cpuNow, PAIRS);
  const { ms, budget } = large.judged;
  const passesGrowth = excused({ ms, fine: growth.fine }, budget);
  console.log(JSON.stringify({ base, large, small, growth, passesGrowth, effective_budget_ms: budget }));
  assert.ok(ms < budget || passesGrowth);
});
