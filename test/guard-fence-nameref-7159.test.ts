import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

test('#7159: named references preserve the fence decision for a fixture operand', () => {
  const mismatches: string[] = [];
  for (const shell of [undefined, 'bash']) {
    const fenced = (command: string) => /^the fence/.test(evaluate({ tool: 'shell', role: 'builder', shell, command }).reason ?? '');
    for (const declaration of ['declare -n', 'typeset -n', 'local -n']) {
      for (const path of ['.codex/fixture.toml', 'out/fixture.toml']) {
        for (const tool of ['cp --help fixture-source', 'cat --help']) {
          const direct = fenced(`${tool} "${path}"`);
          const named = fenced(`${declaration} ref=fixture; fixture=${path}; ${tool} "$ref"`);
          if (direct !== named) mismatches.push(`${shell} ${declaration} ${path} ${tool}`);
        }
      }
    }
  }
  assert.deepEqual(mismatches, []);
});
