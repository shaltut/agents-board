import assert from 'node:assert/strict';
import test from 'node:test';
import { sized, withinBudgetOrGrowth } from './guard-timing.ts';

test('#7302: a fixed-size case that exceeds its budget never needs growth samples', () => {
  let full = 0, quarter = 0;
  assert.throws(() => withinBudgetOrGrowth('fixed size', sized(() => ++full, 'aaaa'), sized(() => ++quarter, 'bbbb'), 0));
  assert.equal(full, 3);
  assert.equal(quarter, 0);
});
