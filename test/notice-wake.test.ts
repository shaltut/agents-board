// #4935 & #3219: when the relay reads after board notices (debounce, floor, jitter, project filter). Pure: node's mock clock, no database.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { JITTER_MS, noticeForProject, noticeWake, tableOf } from '../cli/notice-wake.ts';

/** A notice at each of `at` (ms from the start), run to `until`: when the reads started. */
function reads(t: TestContext, at: number[], until: number, opts: { jitterMs?: number; random?: () => number } = { jitterMs: 0 }) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const started: number[] = [];
  const wake = noticeWake(() => started.push(Date.now() - 1_000_000), opts);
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

test('default jitter spreads wakes across 0-500 ms and preserves the 1 s floor (#3219)', (t) => {
  assert.equal(JITTER_MS, 500);
  near(reads(t, [0], 3000, { random: () => 0 }), [250]);
  t.mock.timers.reset();
  near(reads(t, [0], 3000, { random: () => 0.5 }), [500]);
  t.mock.timers.reset();
  near(reads(t, [0], 3000, { random: () => 0.9999 }), [750]);
  t.mock.timers.reset();
  // burst uses one jitter value for the whole cycle (monotonic, collapses to 1 read)
  near(reads(t, [0, 100, 200], 3000, { random: () => 0.6 }), [750]);
  t.mock.timers.reset();
  // floor >= 1000 ms even when cycle 1 rolls max jitter (500) and cycle 2 rolls 0
  const seq = [0.9999, 0];
  let idx = 0;
  const got = reads(t, [0, 800], 4000, { random: () => seq[idx++] ?? 0 });
  near(got, [750, 1750]);
  assert.ok(got[1]! - got[0]! >= 1000);
  t.mock.timers.reset();
  // steady stream with max jitter still delivers every <= 1500 ms and reads the last notice
  const at = every(100, 4000);
  const steady = reads(t, at, 8000, { random: () => 0.9999 });
  assert.ok(Math.min(...gaps(steady)) >= 998);
  assert.ok(steady.some((r) => r >= at.at(-1)! && r <= at.at(-1)! + 1502));
  t.mock.timers.reset();
  // 11 relays waking on the same notice spread out across the window instead of firing on one ms
  const spreads = Array.from({ length: 11 }, (_, i) => {
    const r = reads(t, [0], 2000, { random: () => i / 11 })[0]!;
    t.mock.timers.reset();
    return r;
  });
  assert.equal(new Set(spreads).size, 11);
  assert.ok(Math.min(...spreads) >= 250 && Math.max(...spreads) <= 750);
});

test('noticeForProject skips only mismatched project payloads and always fails open (#3219)', () => {
  // exact match wakes; other project skips
  assert.equal(noticeForProject('events:claude-board', 'claude-board'), true);
  assert.equal(noticeForProject('tasks:claude-board', 'claude-board'), true);
  assert.equal(noticeForProject('memories:claude-board', 'claude-board'), true);
  assert.equal(noticeForProject('events:ihop-squad', 'claude-board'), false);
  assert.equal(noticeForProject('tasks:ihop-squad', 'claude-board'), false);
  // unbound / unknown / invalidated binding: NEVER skips
  for (const proj of [null, undefined, '']) {
    assert.equal(noticeForProject('events:ihop-squad', proj), true, `myProject=${String(proj)}`);
  }
  // untargeted bare table, wildcard, empty or malformed/unknown-table colon payload: NEVER skips
  for (const payload of [
    'events', 'tasks', 'questions', 'asks', 'projects', 'memories', 'settings', 'test', 'listen',
    'events:*', 'events:', '', null, undefined, 42,
    ':beta', 'events:alpha:beta', 'events:beta:extra', 'unknown-table:beta',
    'questions:beta', 'asks:beta', 'events: beta', 'events:beta ', 'events:BETA',
  ]) {
    assert.equal(noticeForProject(payload, 'claude-board'), true, `payload=${String(payload)}`);
  }
});

test('tableOf strips :project only on recognized scoped payloads so web SSE and Telegram stay safe (#3219)', () => {
  assert.equal(tableOf('events:claude-board'), 'events');
  assert.equal(tableOf('tasks:ihop-squad'), 'tasks');
  assert.equal(tableOf('memories:my_proj.v2'), 'memories');
  assert.equal(tableOf('questions'), 'questions');
  assert.equal(tableOf('listen'), 'listen');
  assert.equal(tableOf(''), '');
  assert.equal(tableOf(':beta'), ':beta');
  assert.equal(tableOf('events:alpha:beta'), 'events:alpha:beta');
  assert.equal(tableOf('unknown-table:beta'), 'unknown-table:beta');
});
