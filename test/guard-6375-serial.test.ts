import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';
const cases: [string, (k: number) => string][] = [
  ['many sets', k => 'set -- a; '.repeat(8000 * k) + 'echo $1'],
  ['apostrophes', k => 'echo "' + "it's $(date) ".repeat(10000 * k) + '"'],
];
for (const [name, make] of cases) test(name, () => {
  const time = (text: string) => {
    const start = performance.now();
    evaluate({ tool: 'shell', role: 'builder', command: text, protectedBranches: ['main'] });
    return performance.now() - start;
  };
  for (let trial = 1; trial <= 4; trial++) {
    const one = time(make(1)), two = time(make(2));
    console.log(name, trial, Math.round(one), Math.round(two));
  }
});
