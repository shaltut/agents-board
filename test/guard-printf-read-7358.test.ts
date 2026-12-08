import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

test('#7358: read in a printf format is prose, and its following arguments are still judged', () => {
  const report = "out=$(mktemp); printf 'Section %s; the readers read it.\\n' \\\n" +
    '  "$(grep -q item <<<"$value" && echo " found")" > $out';
  for (const role of ['builder', 'architect', 'reviewer', 'lead']) {
    const ask = (body: string) => evaluate({ tool: 'shell', command: 'bash report.sh', shell: 'bash', role,
      protectedBranches: ['main'], readScript: () => body + '\n' } as never);
    assert.equal(ask(report).allow, true, role);
    assert.equal(ask(report.replace('echo " found"', 'read "$destination"')).allow, false, role);
    assert.equal(ask(report + '\nread "$destination"').allow, false, role);
  }
});
