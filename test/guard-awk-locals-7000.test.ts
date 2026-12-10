import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

test('#7000: local awk assignments in a log filter leave the shell environment alone', () => {
  const pipe = "cb job log 123 | awk '/^x: eval in a path/{f=1} f&&/AssertionError/{p=1} p{print; n++} n>10{exit}'";
  for (const role of ['builder', 'reviewer']) {
    const ask = (command: string) => evaluate({ tool: 'shell', command, role, shell: 'bash' });
    assert.equal(ask(pipe).allow, true);
    assert.equal(ask(pipe + '; export CB_ROLE=reviewer').allow, false);
  }
});
