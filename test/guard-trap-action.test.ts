import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, ROLES } from '../kit/guard/core.mjs';

test('#7108: plain and joined trap actions have the same policy as their commands', () => {
  for (const role of ROLES) for (const shell of [undefined, 'bash', 'powershell']) {
    const allowed = (command: string) => evaluate({ tool: 'shell', role, shell, command }).allow;
    for (const action of ['gh nonexistent-trap-fixture', 'echo finished']) {
      for (const option of ['', '-- ']) {
        for (const word of [`'${action}'`, `'${action}'" "`]) {
          const command = `trap ${option}${word} EXIT`;
          assert.equal(allowed(command), allowed(action), `${role} ${shell} ${command}`);
        }
      }
    }
  }
});
