import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

test('#7208: a PowerShell variable holding a literal board notification', () => {
  const request = { role: 'builder', tool: 'shell', shell: 'powershell', freshShell: true };
  const prose = "'The review discusses git reset --hard'";
  assert.equal(evaluate({ ...request, command: 'cb tell lead ' + prose }).allow, true);
  const command = '$m = ' + prose + '; cb tell lead $m';
  assert.equal(evaluate({ ...request, command }).allow, true);
  assert.equal(evaluate({ ...request, command: command.replaceAll('$m', '$note').replace('; ', '\n') }).allow, true);
  assert.equal(evaluate({ ...request, command, freshShell: false }).allow, false);
  assert.equal(evaluate({ ...request, command: command + '; Write-Output $m' }).allow, false);
  assert.equal(evaluate({ ...request, command: command.replace('lead $m', 'lead $other') }).allow, false);
});
