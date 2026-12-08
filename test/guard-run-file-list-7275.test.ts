import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

const file = 'test/guard-alias-word-message-7266.test.ts';
const run = 'cb run guard --pr 737 --runner shaltoot --files ';
for (const [label, command] of [
  ['literal test path', run + file],
  ['suffixless list', 'cd /workspace && S=/scratch/lists && ' + run + '$(cat "$S/chunk-aa")'],
]) {
  test('#7275: builder can queue a ' + label, () => {
    const result = evaluate({ role: 'builder', shell: 'bash', tool: 'shell', command, readScript: () => file });
    assert.equal(result.allow, true, result.reason);
  });
}
