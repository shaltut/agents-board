import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

test('#7588: a quoted grep alternation is independent of a later Node argument', () => {
  const command = "ls a | grep -iE 'x|sh' | head\n" + 'F=$(ls t | head -1); [ -n "$F" ] && node r.mjs a t/$F';
  for (const role of ['builder', 'lead']) {
    const result = evaluate({ tool: 'shell', shell: 'bash', role, command, freshShell: true });
    assert.equal(result.allow, true, result.reason);
  }
});
