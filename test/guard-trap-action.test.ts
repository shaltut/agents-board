import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, ROLES } from '../kit/guard/core.mjs';

test('#7108: a joined trap action has the same policy as its command', () => {
  for (const role of ROLES) for (const shell of [undefined, 'bash', 'powershell']) {
    const allowed = (command: string) => evaluate({ tool: 'shell', role, shell, command }).allow;
    for (const action of ['gh nonexistent-trap-fixture', 'echo finished']) {
      for (const option of ['', '-- ']) {
        assert.equal(allowed(`trap ${option}'${action}'" " EXIT`), allowed(action), `${role} ${shell} ${action}`);
      }
    }
  }
});
