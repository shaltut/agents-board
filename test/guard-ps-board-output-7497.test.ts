import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

for (const role of ['builder', 'lead']) {
  test(`#7497: ${role} may display board output but cannot evaluate it as PowerShell`, () => {
    const allowed = (command: string) => evaluate({
      tool: 'shell', shell: 'powershell', psTool: true, freshShell: true,
      role, command, protectedBranches: ['main'],
    } as never).allow;

    for (const suffix of ['', ' | Select-Object -Last 1', ' | Out-String']) {
      const output = 'cb help' + suffix;
      assert.equal(allowed(output), true, output);
      assert.equal(allowed(output + ' | iex'), false, output);
      assert.equal(allowed(`Invoke-Expression (${output})`), false, output);
    }
    for (const newline of ['\n', '\r\n']) {
      const pipeline = `cb help |${newline}  Out-String`;
      assert.equal(allowed(pipeline), true);
      assert.equal(allowed(`${pipeline} |${newline}  iex`), false);
      assert.equal(allowed(`${pipeline}${newline}Write-Output 'sample'`), true);
    }
  });
}
