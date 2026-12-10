import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

const review = "'Review: gh pr merge is lead-only; changing CB_ROLE is refused (checked).'";
for (const [label, command] of [
  ['standalone log', 'cb log 7 ' + review],
  ['standalone tell', 'cb tell reviewer ' + review],
  ['commit message', 'git commit -m ' + review],
  ['body file', 'gh pr edit 7 --body-file note.md'],
  ['head comparison', '[ "$(git ls-remote origin refs/heads/topic)" = "$H" ] && gh pr edit 7 --body-file note.md'],
  ['prior command', 'sed -n 1p note.md && cb log 7 ' + review],
]) {
  test(`#4951: ${label} leaves review text as data`, () => {
    const r = evaluate({ tool: 'shell', shell: 'bash', role: 'builder', command, freshShell: true } as never);
    assert.equal(r.allow, true, r.reason);
  });
}

for (const role of ['builder', 'reviewer', 'qa']) {
  test(`#4951: a quoted PowerShell message with an apostrophe stays data for ${role}`, () => {
    const r = evaluate({ tool: 'shell', shell: 'powershell', psTool: true, role, freshShell: true,
      command: "cb tell reviewer 'It''s a review note (the command was gh pr comment).'",
    } as never);
    assert.equal(r.allow, true, r.reason);
  });
}
