import { test } from 'node:test';
import { PerformanceObserver, performance } from 'node:perf_hooks';
import { setImmediate } from 'node:timers/promises';
import { evaluate } from '../kit/guard/core.mjs';
import { bestRun, cpuNow, excused, grownLike, machineBudget, PAIRS, sized } from './guard-timing.ts';

test('observe the #4737 clock and growth on the existing runner', async () => {
  const gc: { start: number; duration: number }[] = [];
  const observer = new PerformanceObserver(list => {
    for (const e of list.getEntries()) gc.push({ start: e.startTime, duration: e.duration });
  });
  observer.observe({ entryTypes: ['gc'] });
  const allCpu = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; };
  const samples: { kb: number; begin: number; end: number; cpu: number; process: number }[] = [];
  function fixture(kb: number) {
    const make = (s: string) => s.repeat(Math.ceil(kb * 1000 / s.length));
    const command = make("$(printf '%s ") + make('$(echo -n -n ');
    return sized((again = 0) => {
      const request = { tool: 'shell', command: command + ' '.repeat(again), role: 'builder', protectedBranches: ['development'] };
      const begin = performance.now(), proc = allCpu(), cpu = cpuNow();
      evaluate(request);
      samples.push({ kb, begin, end: performance.now(), cpu: cpuNow() - cpu, process: allCpu() - proc });
    }, command);
  }
  const large = fixture(200), small = fixture(50), base = machineBudget();
  console.log('CLOCK', process.version, typeof process.threadCpuUsage, process.platform, base);
  try {
    for (let trial = 0; trial < 8; trial++) {
      const measured = bestRun(large, base);
      const growth = measured.ms >= measured.budget || trial === 0 ? grownLike(large, small, cpuNow, PAIRS) : undefined;
      const pass = measured.ms < measured.budget || !!growth && excused({ ms: measured.ms, fine: growth.fine }, measured.budget);
      console.log('TRIAL', JSON.stringify({ trial, measured, growth, pass }));
      for (let pair = 0; pair < 3; pair++) {
        for (const run of (trial + pair) % 2 ? [small, large] : [large, small]) {
          evaluate({ tool: 'shell', command: 'ls', role: 'builder' });
          run(1 + pair);
        }
      }
      await setImmediate();
      await setImmediate();
      console.log('SAMPLES', JSON.stringify(samples.map(s => [s.kb, Math.round(s.cpu), Math.round(s.process), Math.round(s.end - s.begin),
        Math.round(gc.filter(g => g.start >= s.begin && g.start < s.end).reduce((sum, g) => sum + g.duration, 0))])));
      samples.length = 0;
      gc.length = 0;
    }
  } finally { observer.disconnect(); }
});
