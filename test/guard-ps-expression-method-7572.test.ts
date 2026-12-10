import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

test('#7572: PowerShell judges the program passed to the invocation method', () => {
  const allows = (command: string) => evaluate({
    tool: 'shell', shell: 'powershell', psTool: true, freshShell: true, role: 'builder', command,
  } as never).allow;
  const method = '$ExecutionContext.InvokeCommand.InvokeScript';
  assert.equal(allows(method + "('Get-Date')"), true);
  assert.equal(allows("Write-Output '" + method + "(example)'"), true);
  assert.equal(allows(method + '((Get-Date))'), false);
  assert.equal(allows(method + "('git push --force')"), false);
  for (const call of [
    '$ic = $ExecutionContext.InvokeCommand; $ic.InvokeScript',
    '$e.InvokeCommand.InvokeScript',
    '$ExecutionContext.SessionState.InvokeCommand.InvokeScript',
    '$ic.InvokeScript.Invoke',
  ]) assert.equal(allows(call + '((Get-Date))'), false, call);
  assert.equal(allows('$ic.NewScriptBlock((Get-Date)).Invoke()'), false);
  for (const selector of ["'InvokeScript'", '"InvokeScript"', '$m', '"Invoke$s"', '($m)']) {
    assert.equal(allows("$m='InvokeScript'; $x." + selector + '((Get-Date))'), false, selector);
  }
  assert.equal(allows("$x.'InvokeScript'('Get-Date')"), true);
  assert.equal(allows("$x.'InvokeScript'('git push --force')"), false);
  assert.equal(allows("$x.'Length'"), true);
});
