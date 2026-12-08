import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const note = 'The --exec-path flag prints the helper directory.';
const messages = [
  `gh pr comment 42 --body "${note}"`, `gh pr review 42 --comment --body '${note}'`,
  `cb log 42 "${note}"`, `cb tell teammate '${note}'`,
  `echo "${note}"`, 'grep -- --exec-path README.md',
  `M="${note}"; gh pr comment 42 --body "$M"`,
  `gh pr comment 42 --body-file - <<'END'\n${note}\nEND`,
];

for (const role of ['builder', 'reviewer']) {
  const judge = (command: string) => evaluate({ tool: 'shell', command, shell: 'bash', role, freshShell: true });
  const allows = (command: string) => judge(command).allow;
  test(`#7111: ${role} can mention the Git flag in a message or search pattern`, () => {
    assert.deepEqual(messages.filter(c => !allows(c)), []);
    // Reviewers may comment on PRs; their separate issue-write restriction still applies.
    const ordinary = judge('gh issue comment 42 --body "A note."');
    assert.equal(ordinary.allow, role === 'builder');
    assert.deepEqual(judge(`gh issue comment 42 --body "${note}"`), ordinary);
  });
  test(`#7111: ${role} still checks the flag in command positions and shell input`, () => {
    for (const command of ['git --exec-path=demo status', 'gh pr comment 42 --body "$(git --exec-path)"',
      "echo 'git --exec-path=demo status' | sh", `echo "${note}"; git --exec-path=demo status`]) {
      assert.equal(allows(command), false, command);
    }
  });
}
