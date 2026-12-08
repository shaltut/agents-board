import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

test('#7208: a PowerShell variable holding a literal board notification', () => {
  const request = { role: 'builder', tool: 'shell', shell: 'powershell' };
  const prose = "'The review discusses git reset --hard'";
  assert.equal(evaluate({ ...request, command: 'cb tell lead ' + prose }).allow, true);
  assert.equal(evaluate({ ...request, command: '$m = ' + prose + '; cb tell lead $m' }).allow, true);
});
