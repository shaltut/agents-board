import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

test('#7473: a directory report before two literal assignments preserves the listing', () => {
  const command = 'pwd; a=ls; b=-l; $(echo "$a $b")';
  const result = evaluate({ tool: 'shell', role: 'builder', shell: 'bash', freshShell: true, command });
  assert.equal(result.allow, true, result.reason);
});
