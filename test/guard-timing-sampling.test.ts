import assert from 'node:assert/strict';
import test from 'node:test';
import { sized, slowGrowth, withinBudgetOrGrowth } from './guard-timing.ts';

test('#7302: a fixed-size case that exceeds its budget never needs growth samples', () => {
  let full = 0, quarter = 0;
  assert.throws(() => withinBudgetOrGrowth('fixed size', sized(() => ++full, 'aaaa'), sized(() => ++quarter, 'bbbb'), 0), /no sufficiently smaller registered input/);
  assert.equal(full, 3);
  assert.equal(quarter, 0);
});

test('#7302: a fast full input runs once; growth retries reuse the two inputs', () => {
  const built: number[] = [], timed: string[] = [];
  const make = (size: number) => { built.push(size); return 'x'.repeat(size); };
  assert.equal(slowGrowth(make, () => 299, 3), null);
  assert.deepEqual(built, [2]);
  built.length = 0;
  assert.ok(slowGrowth(make, (s) => { timed.push(s); return s.trim().length === 2 ? 400 : 100; }, 3));
  assert.deepEqual(built, [2, 1]);
  assert.deepEqual(timed, ['xx', 'x', 'x ', 'xx ', 'x  ', 'xx  ']);
});
