import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

test('#7275: cb run accepts a literal test path beside a commit lookup', () => {
  const command = 'cb run guard --sha $(git rev-parse HEAD) --files test/guard-alias-word-message-7266.test.ts';
  const result = evaluate({ tool: 'shell', role: 'builder', shell: 'bash', command });
  assert.equal(result.allow, true, result.reason);
});
