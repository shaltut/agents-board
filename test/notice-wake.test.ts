// #4935: when the relay reads after board notices. Pure: node's mock clock, no database.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { noticeWake } from '../cli/notice-wake.ts';

/** A notice at each of `at` (ms from the start), run to `until`: when the reads started. */
function reads(t: TestContext, at: number[], until: number) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const started: number[] = [];
  const wake = noticeWake(() => started.push(Date.now() - 1_000_000));
  for (let ms = 0; ms <= until; ms++) {
    for (const a of at) if (a === ms) wake();
    t.mock.timers.tick(1);
  }
  return started;
}
const every = (step: number, forMs: number) => Array.from({ length: Math.ceil(forMs / step) }, (_, i) => i * step);
const gaps = (xs: number[]) => xs.slice(1).map((x, i) => x - xs[i]!);
const near = (got: number[], want: number[]) => {
  assert.equal(got.length, want.length, `reads at ${got.join(', ')}; wanted about ${want.join(', ')}`);
  for (const [i, w] of want.entries()) assert.ok(Math.abs(got[i]! - w) <= 2, `read ${i + 1} at ${got[i]}, wanted about ${w}`);
};

test('one notice is read a quarter second later, as before', (t) => {
  near(reads(t, [0], 3000), [250]);
});

test('a short burst is one read, a quarter second after its last notice', (t) => {
  near(reads(t, [0, 100, 200], 3000), [450]);
});

test('notices every 100 ms are read about once a second, not only when they stop', (t) => {
  const at = every(100, 10_000), got = reads(t, at, 13_000);
  assert.ok(got[0]! <= 1002, `the first read waited ${got[0]} ms`);
  const during = got.filter((r) => r <= 10_000);
  assert.ok(during.length >= 8, `${during.length} reads in 10 s of notices`);
  assert.ok(Math.max(...gaps(got)) <= 1102, `reads ${Math.max(...gaps(got))} ms apart`);
});

// the rate that ran a squad's key into the worker API's limit (#4931): each notice was a read
test('two notice reads start at least a second apart, however the notices fall', (t) => {
  const got = reads(t, every(300, 10_000), 13_000);
  assert.ok(Math.min(...gaps(got)) >= 998, `reads ${Math.min(...gaps(got))} ms apart`);
  assert.ok(got.length >= 8 && got.length <= 12, `${got.length} reads`);
});

test('the last notice is always read, at most a second later', (t) => {
  for (const [step, forMs] of [[100, 3050], [300, 3000], [900, 4000]] as const) {
    const at = every(step, forMs), got = reads(t, at, 8000), last = at.at(-1)!;
    assert.ok(got.some((r) => r >= last && r <= last + 1002), `last notice at ${last}, reads at ${got.join(', ')}`);
    t.mock.timers.reset();
  }
});

test('after a quiet second a notice is read at once again; one right after a read waits out the second', (t) => {
  near(reads(t, [0, 300, 5000], 8000), [250, 1250, 5250]);
});
