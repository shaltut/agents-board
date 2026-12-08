import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

test('#7294: a builder can request JSON for a literal list of board reads', () => {
  const command = 'for x in brief mine sessions jobs; do cb $x --json; done';
  const verdict = evaluate({ tool: 'shell', shell: 'bash', role: 'builder', freshShell: true, command });
  assert.equal(verdict.allow, true, verdict.reason);
});
