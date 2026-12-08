import assert from 'node:assert/strict';
import { basename } from 'node:path';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

const setting = 'export REPORT_FORMAT=plain';
const earlyReturn = 'case $- in\n  *i*) ;;\n  *) return;;\nesac';
const tail = ['. ./colors.sh', '. ./paths.sh', '. ./local.sh'].join('\n');

for (const role of ['builder', 'architect', 'lead']) {
  for (const [label, early, nested, expected] of [
    ['plain settings', false, false, true],
    ['ordinary sources after return', true, true, true],
    ['ordinary sources reachable', false, true, true],
    ['protected assignment after return', true, false, true],
    ['protected assignment reachable', false, false, false],
    ['merge after return', true, false, true],
    ['merge reachable', false, false, role === 'lead'],
  ] as const) {
    test(`#7359 ${role}: ${label}`, () => {
      const body = [setting, early && earlyReturn, nested && tail,
        label.startsWith('protected') && 'export CB_ROLE=demo',
        label.startsWith('merge') && 'cb merge-green --go'].filter(Boolean).join('\n');
      const files: Record<string, string> = {
        'report.sh': 'set -u\nsource ~/.bashrc >/dev/null 2>&1\necho ready',
        '.bashrc': body, 'colors.sh': 'color=blue', 'paths.sh': 'dir=reports', 'local.sh': 'format=plain',
      };
      const reads: string[] = [];
      const result = evaluate({ tool: 'shell', command: 'bash report.sh', role, shell: 'bash',
        freshShell: true, cwd: '/w/p', protectedBranches: ['main'],
        readScript(path: string) {
          reads.push(basename(path));
          return files[basename(path)] ?? null;
        },
      });
      assert.ok(reads.includes('.bashrc'), 'expected guard to inspect the fixture startup file');
      assert.equal(result.allow, expected, result.reason);
    });
  }
}
