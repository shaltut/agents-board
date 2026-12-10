import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

test('main distinguishes literal and computed activation script paths', () => {
  for (const [command, script, allow] of [['source $HOME/.venv/bin/activate', null, false], ['source .venv/bin/activate', 'true', true],
    ['. $HOME/env.ps1', null, false], ['. ./env.ps1', 'Write-Output sample', true]] as const) {
    const result = evaluate({ tool: 'shell', shell: command.startsWith('.') ? 'powershell' : 'bash', role: 'builder', command, readScript: () => script } as never);
    assert.equal(result.allow, allow, command + ': ' + result.reason);
  }
});
