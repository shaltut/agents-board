import assert from 'node:assert/strict';
import { Session } from 'node:inspector/promises';
import { test } from 'node:test';
import { reportInput } from './fixtures/bash-report.ts';
import { runClaudeShim } from '../kit/guard/shim-claude.mjs';

test('direct interpreter invocation reads the existing report', (t) => {
  const input = JSON.parse(reportInput(t));
  input.tool_input.command = 'bash report.sh 8068';
  assert.deepEqual(runClaudeShim(JSON.stringify(input), { CB_ROLE: 'lead', CB_PROTECTED_BRANCHES: 'main' }), {});
});

// The runner starts this file in a fresh process. Only the shim reads the script.
test('#7267: the shim bounds repeated environment checks on a 13 KB Bash report', async (t) => {
  const input = reportInput(t);
  const session = new Session();
  try {
    session.connect();
    await session.post('Profiler.enable');
    await session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: false });
    const result = runClaudeShim(input, { CB_ROLE: 'lead', CB_PROTECTED_BRANCHES: 'main' });
    const { result: scripts } = await session.post('Profiler.takePreciseCoverage');
    assert.deepEqual(result, {});
    const coreUrl = new URL('../kit/guard/core.mjs', import.meta.url).href;
    const core = scripts.find((s) => s.url === coreUrl);
    const calls = core?.functions.find((f) => f.functionName === 'varWrites')?.ranges[0]?.count;
    assert.ok(calls !== undefined && calls > 0, 'expected coverage of varWrites in the guard');
    t.diagnostic(`varWrites calls: ${calls}`);
    // This fixture took 92,720 calls on main and 2,256 after the repeated reads were removed.
    assert.ok(calls <= 3000, `expected at most 3000 variable-write scans, got ${calls}`);
  } finally {
    session.disconnect();
  }
});
