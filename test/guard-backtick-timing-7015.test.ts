import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

test('200 KB of backtick escapes and quotes naming .env', () => {
  const fragment = '"`"|`;\' ';
  const command = 'ls .env ' + fragment.repeat(Math.ceil(200000 / fragment.length));
  const times = [];
  for (let again = 0; again < 4; again++) {
    const start = performance.now();
    const verdict = evaluate({ tool: 'shell', command: command + ' '.repeat(again), role: 'builder', protectedBranches: ['development'] });
    times.push(Math.round(performance.now() - start));
    console.log('trial', again, times.at(-1), 'ms, allow', verdict.allow);
  }
  assert.ok(Math.min(...times) < 2000, JSON.stringify(times));
});
