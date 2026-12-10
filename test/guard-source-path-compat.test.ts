import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

test('main distinguishes literal and computed activation script paths', () => {
  for (const [command, allow] of [['source .venv/bin/activate', true], ['source $HOME/.venv/bin/activate', false]] as const) {
    const result = evaluate({ tool: 'shell', shell: 'bash', role: 'builder', command, readScript: () => null } as never);
    assert.equal(result.allow, allow, command);
  }
});
