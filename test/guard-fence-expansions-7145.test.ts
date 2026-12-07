import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

test('#7145: expanded fixture paths receive the same fence decision as literal operands', () => {
  const mismatches: string[] = [];
  for (const shell of [undefined, 'bash']) {
    const fenced = (command: string) => /^the fence/.test(evaluate({ tool: 'shell', role: 'builder', shell, command }).reason ?? '');
    for (const path of ['.codex/fixture.toml', 'out/fixture.toml']) {
      for (const form of ['${label/*/PATH}', '${label//x/PATH}', '${!reference}']) {
        const operand = form.replace('PATH', path);
        for (const program of ['cp --help fixture-source', 'cat --help']) {
          const literal = fenced(`${program} "${path}"`);
          const expanded = fenced(`label=x; fixture=${path}; reference=fixture; ${program} "${operand}"`);
          if (literal !== expanded) mismatches.push(`${shell} ${program} ${form} ${path}`);
        }
      }
    }
  }
  assert.deepEqual(mismatches, []);
});
