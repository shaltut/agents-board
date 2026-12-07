import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, ROLES } from '../kit/guard/core.mjs';

test('#7153: PowerShell checks an expanded program name after its call operator', () => {
  for (const role of ROLES) {
    const ask = (command: string) => evaluate({ tool: 'shell', shell: 'powershell', role, command });
    assert.equal(ask("$tail='put'; & Write-Out$tail sample").allow, false, role);
    assert.equal(ask("$tail='put'; & Write-Output prefix$tail").allow, true, role);
    assert.equal(ask("Write-Output 'Write-Out$tail'").allow, true, role);
  }
});
