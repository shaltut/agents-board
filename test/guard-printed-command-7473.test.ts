import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

const allowed = (command: string) => evaluate({ tool: 'shell', role: 'builder', shell: 'bash', freshShell: true, command }).allow;

test('#7473: a command printed from two bound words gets the ordinary role check', () => {
  const bindings = "a=gh; b='pr merge 5'; ";
  for (const command of ['$a $b', '$(echo "$a $b")', '`echo "$a $b"`']) {
    assert.equal(allowed(bindings + command), false, command);
  }
});

test('#7473: literal paths, ordinary commands and printed data stay allowed', () => {
  for (const command of [
    '$(echo /bin/date)', '`echo /bin/date`',
    'a=ls; b=-l; $(echo "$a $b")',
    'a=ls; b=-l; echo "$(echo "$a $b")"',
  ]) assert.equal(allowed(command), true, command);
});
