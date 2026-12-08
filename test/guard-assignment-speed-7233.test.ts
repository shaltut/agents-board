import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';
import { cpuNow, machineBudget } from './guard-timing.ts';

test('#7233: 200 KB of same-line assignments stay within the pre-558 CPU budget', () => {
  const pair = 'x=git; $x status; ';
  const command = pair.repeat(Math.ceil(200000 / pair.length));
  // The bisect measured 268 ms before #558 and 692 ms after it on the 1000 ms reference machine.
  const budget = machineBudget() / 2;
  const samples = [];
  for (let again = 0; again < 3; again++) {
    const request = { tool: 'shell', command: command + ' '.repeat(again), role: 'builder', protectedBranches: ['development'] };
    const start = cpuNow();
    evaluate(request);
    samples.push(cpuNow() - start);
  }
  console.log({ samples, budget });
  assert.ok(Math.min(...samples) < budget, `CPU samples ${samples} ms, budget ${budget} ms`);
});
