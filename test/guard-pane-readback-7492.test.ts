import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

// Empty pane ID keeps these parser fixtures independent of any actual terminal.
const read = "herdr agent read '' --source visible";
for (const role of ['builder', 'lead']) {
  const allowed = (command: string) => evaluate({
    tool: 'shell', shell: 'bash', freshShell: true, role, command, protectedBranches: ['main'],
  } as never).allow;

  test(`#7492: ${role} may inspect pane text as data`, () => {
    assert.equal(allowed(read), true);
    assert.equal(allowed(read + ' | wc -l'), true);
  });

  test(`#7492: ${role} cannot use pane text for shell input`, () => {
    for (const consumer of ['sh', 'bash -s']) assert.equal(allowed(read + ' | ' + consumer), false);
  });

  test(`#7492: ${role} cannot execute a saved pane capture`, () => {
    assert.equal(allowed(read + ' > capture.txt; sh capture.txt'), false);
  });

  test(`#7492: ${role} cannot evaluate a pane capture`, () => {
    assert.equal(allowed('eval "$(' + read + ')"'), false);
  });
}
