import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runClaudeShim } from '../kit/guard/shim-claude.mjs';
import { reportInput } from './fixtures/bash-report.ts';
import { cpuNow } from './guard-timing.ts';

test('#7267: the shim judges a 13 KB Bash report script in under one second of CPU', (t) => {
  const input = reportInput(t);
  const start = cpuNow();
  const result = runClaudeShim(input, { CB_ROLE: 'lead', CB_PROTECTED_BRANCHES: 'main' });
  const ms = cpuNow() - start;
  assert.deepEqual(result, {});
  assert.ok(ms < 1000, `fresh judge spent ${Math.round(ms)} ms of CPU on the six-substitution report`);
});
