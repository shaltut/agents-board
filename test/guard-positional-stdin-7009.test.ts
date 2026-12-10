import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

test('#7009: Bash reads program text from the named script when it receives piped arguments', () => {
  const allowed = (consumer: string) => evaluate({
    tool: 'shell', shell: 'bash', role: 'builder', command: 'source ./report.sh',
    readScript: (path: string) => path.endsWith('report.sh')
      ? 'report() { printf "%s" "$1" | ' + consumer + '; }' : 'true',
  } as never).allow;
  assert.equal(allowed('bash ./summary.sh'), true);
  assert.equal(allowed('bash'), false);
  assert.equal(allowed('bash -s'), false);
});
