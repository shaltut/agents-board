import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

test('#7294: a builder can request JSON for a literal list of board reads', () => {
  const command = 'for x in brief mine sessions jobs; do cb $x --json; done';
  const verdict = evaluate({ tool: 'shell', shell: 'bash', role: 'builder', freshShell: true, command });
  assert.equal(verdict.allow, true, verdict.reason);
});

test('#7294: a board read loop needs known values and the same loop variable', () => {
  for (const command of [
    'for x in $commands; do cb $x --json; done',
    'for x in brief mine; do cb $other --json; done',
  ]) {
    const verdict = evaluate({ tool: 'shell', shell: 'bash', role: 'builder', freshShell: true, command });
    assert.equal(verdict.allow, false, command);
  }
});
