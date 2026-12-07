import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

test('#6996: filter shell commands get the same role check as a typed command', () => {
  for (const role of ['builder', 'reviewer']) {
    const allowed = (command: string) => evaluate({ tool: 'shell', command, shell: 'bash', role }).allow;
    for (const command of ['git status', 'gh pr merge 5']) {
      for (const program of ['awk', 'gawk', 'mawk', '/usr/bin/awk']) {
        assert.equal(allowed(`${program} 'BEGIN {system("${command}")}'`), allowed(command), program);
      }
      assert.equal(allowed(`sed -n -e '1e ${command}' input`), allowed(command));
      assert.equal(allowed(`sed 's:^.*$:${command}:e' input`), allowed(command));
    }
    for (const command of ["awk '{system($0)}' input", "sed 'e' input", "sed -e 's:x:y:ge' input"]) {
      assert.equal(allowed(command), false, command);
    }
    for (const command of ["awk '{print $1}' input", "sed -n '1,5p' input", "sed 's/green/blue/g' input"]) {
      assert.equal(allowed(command), true, command);
    }
  }
});
