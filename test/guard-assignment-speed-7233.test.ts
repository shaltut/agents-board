import assert from 'node:assert/strict';
import { test } from 'node:test';
import { psCodeStrings } from '../kit/guard/core.mjs';
import { cpuNow, machineBudget } from './guard-timing.ts';

test('#7233: reading 200 KB of same-line assignments scans the text once for IFS', () => {
  const pair = 'x=git; $x status; ';
  const count = Math.ceil(200000 / pair.length);
  const command = pair.repeat(count);
  const expected = 'x=git; git status; '.repeat(count);
  // Isolate variable resolution so unrelated guard rules cannot mask this regression.
  const budget = machineBudget() / 5;
  const samples = [];
  for (let again = 0; again < 3; again++) {
    const start = cpuNow();
    const resolved = psCodeStrings(command);
    samples.push(cpuNow() - start);
    assert.equal(resolved, expected);
    if (samples[again] < budget) break;
  }
  console.log({ samples, budget });
  assert.ok(Math.min(...samples) < budget, `CPU samples ${samples} ms, budget ${budget} ms`);
});
