import { test } from 'node:test';
import { machineBudget, timeFreshGuard } from './guard-timing.ts';

const printf = (kb: number) => ["$(printf '%s ", '$(echo -n -n '].map(s => s.repeat(Math.ceil(kb * 1000 / s.length))).join('');
const budget = machineBudget();
for (let i = 1; i <= 8; i++) {
  test(`fresh printf timing trial ${i}`, () => {
    timeFreshGuard('#4737, 200 KB of open printf formats', printf(200), printf(50), 'development', budget);
  });
}
