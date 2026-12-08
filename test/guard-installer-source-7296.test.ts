import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

test('#7296: a source excerpt followed by a job lookup is read-only', () => {
  const command = "sed -n '39,56p;173,201p;231,254p' kit/guard/install.mjs; cb job 48419 --json | jq -r '.params.files[]'";
  const result = evaluate({ tool: 'shell', shell: 'bash', role: 'builder', command });
  assert.equal(result.allow, true, result.reason);
});
