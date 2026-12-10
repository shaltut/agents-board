import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

test('#7412: expression commands in expandable strings receive the bare command check', () => {
  for (const freshShell of [true, false]) {
    const allowed = (command: string) => evaluate({
      tool: 'shell', shell: 'powershell', psTool: true, role: 'builder', freshShell, command,
    }).allow;
    for (const name of ['iex', 'Invoke-Expression']) {
      const body = name + ' $value';
      assert.equal(allowed(body), false);
      for (const suffix of ['', " it's done"]) {
        assert.equal(allowed('Write-Host "value $(' + body + ')' + suffix + '"'), false);
      }
    }
    assert.equal(allowed('Write-Host "value $(Get-Date)"'), true);
    assert.equal(allowed("Write-Host 'value $(iex $value)'"), true);
    assert.equal(allowed('Write-Host "value `$(iex $value)"'), true);
  }
});

test('#7412: repeated expression labels leave room to check an invocation', () => {
  const ask = (command: string) => evaluate({
    tool: 'shell', shell: 'powershell', psTool: true, role: 'builder', freshShell: true, command,
  });
  // The full cmdlet name also exercises the existing reflection rule. Isolate the budget check.
  const labels = Array.from({ length: 40 }, (_, i) =>
    "$(Write-Output 'iex') $( 'iex " + i + "' )").join(' ');
  const control = ask('Write-Host "' + labels + '"');
  assert.equal(control.allow, true, control.reason);
  const bare = ask('iex $value');
  const mixed = ask('Write-Host "' + labels + ' $(iex $value)"');
  assert.equal(bare.allow, false);
  assert.equal(mixed.allow, false);
  assert.equal(mixed.reason, bare.reason);
});
