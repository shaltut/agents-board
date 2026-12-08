// #7149: the role's gh and az rules (only the lead merges; a read-only seat changes nothing on GitHub) held for a typed command,
// but not for the text of a script the guard reads before a run (bash x.sh, source x.sh): a seat could write gh pr merge into a
// file with its edit tool and run it. Script text is now held to those rules too, so a script's verdict is the typed line's.
// Stricter only: nothing a typed command may do is refused in a script.
// Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ROWS = ['gh pr merge 5', 'gh pr merge 5 --squash --delete-branch', 'gh api -X PUT repos/o/r/pulls/5/merge', 'az repos pr update --id 5 --status completed',
  'G=pr; gh $G merge 5', 'gh workflow run deploy.yml', 'gh pr edit 5 --title x', 'gh pr view 5', 'gh pr create --fill', 'echo "gh pr merge 5"',
  'gh pr comment 5 --body "will merge"', 'bash -c "gh pr merge 5"'];
const ask = (command: string, role: string, script?: string) => (evaluate({ tool: 'shell', command, role, shell: 'bash', protectedBranches: ['main'],
  ...(script === undefined ? {} : { readScript: () => `${script}\n` }) } as never) as { allow: boolean }).allow;

test('#7149: a script the guard reads is held to the role gh and az rules: its verdict is the typed line\'s', () => {
  const differ: string[] = [];
  for (const role of ['builder', 'reviewer', 'lead']) for (const row of ROWS) {
    const typed = ask(row, role);
    for (const run of ['bash x.sh', 'source x.sh', './x.sh']) if (ask(run, role, row) !== typed) differ.push(`${role}: ${run} with ${JSON.stringify(row)} (typed ${typed ? 'allowed' : 'refused'})`);
  }
  assert.deepEqual(differ, []);
});

test('#7149: a merge in a script a script runs, or in its text of several lines, is refused for a builder', () => {
  const builder = (command: string, read: (p: string) => string | null) => (evaluate({ tool: 'shell', command, role: 'builder', shell: 'bash', protectedBranches: ['main'], readScript: read } as never) as { allow: boolean }).allow;
  assert.equal(builder('bash a.sh', (p) => (p.endsWith('a.sh') ? 'echo start\nbash b.sh\n' : 'gh pr merge 5\n')), false);
  assert.equal(builder('bash a.sh', () => 'set -e\ngit fetch\ngh pr checks 5\ngh pr merge 5 --squash\n'), false);
  assert.equal(builder('bash a.sh', () => 'set -e\ngit fetch\ngh pr checks 5\ngh pr view 5\n'), true);
});
