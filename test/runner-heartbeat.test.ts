import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBeatWatch } from '../cli/runner-beat.ts';

test('a runner exits after three minutes without a successful beat', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  let stale = 0;
  const watch = createBeatWatch({ staleMs: 180_000, onStale: () => stale++ });
  t.mock.timers.tick(179_999);
  assert.equal(stale, 0);
  t.mock.timers.tick(1);
  assert.equal(stale, 1);
  t.mock.timers.tick(60_000);
  assert.equal(stale, 1, 'the stale callback runs only once');
  watch.stop();
});

test('a successful beat resets the three-minute deadline', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  let stale = 0;
  const watch = createBeatWatch({ staleMs: 180_000, onStale: () => stale++ });
  t.mock.timers.tick(120_000);
  watch.beat();
  t.mock.timers.tick(179_999);
  assert.equal(stale, 0);
  t.mock.timers.tick(1);
  assert.equal(stale, 1);
  watch.stop();
});
