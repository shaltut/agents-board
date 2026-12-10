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
  ['note piped to a print', "cb log 7 'checked gh) and the rest.' 2>&1 | sed -n 1p"],
  ['merge review', "cb log 7 'only the lead runs gh pr merge 5.' | sed -n 1p"],
  ['literal parameter example', String.raw`cb log 7 "Note: unset, \${f:-x} stays." 2>&1 | sed -n 1p`],
  ['independent file print', "cb tell reviewer 'Note: ~/.ssh and ssh-keygen are covered.'; sed -n 1p f"],
  ['comment after script', 'cd ./w && node t.mjs\ngh pr comment 5 --body "Re-read(screen output) at example."'],
  ['constructor in prose', 'cb tell reviewer "already uses constructor(x), noted." 2>&1 | sed -n 1p'],
  ['syntax check before commit', String.raw`node --check core.mjs && git commit -q -m "fix(guard): a quote ' and \$(gh pr merge in a message is text"`],
  ['quoted program example', String.raw`node --check core.mjs && git commit -q -m "fix(guard): s='ls'; bash -c \"\$s\" in a message is text"`],
  ['revision in message', 'node --check core.mjs && git commit -q -m "fix(guard): read ${H:0:8}."'],
  ['log after script', String.raw`node t.mjs
cb log 7 "Note: read \"\$1\"-style set." 2>&1`],
]) {
  test(`#4951: ${label} leaves review text as data`, () => {
    const readScript = (path: string) => ['t.mjs', './w/t.mjs'].includes(path) ? 'console.log("done")' : null;
    const r = evaluate({ tool: 'shell', shell: 'bash', role: 'builder', command, freshShell: true, readScript } as never);
    assert.equal(r.allow, true, r.reason);
  });
}

for (const role of ['builder', 'reviewer', 'qa']) {
  test(`#4951: a quoted PowerShell message with an apostrophe stays data for ${role}`, () => {
    const r = evaluate({ tool: 'shell', shell: 'powershell', psTool: true, role, freshShell: true,
      command: "$env:CB_ACTOR='x'\ncb tell reviewer 'It''s down: posted with gh pr comment, then done.' 2>&1 | Select-Object -First 1",
    } as never);
    assert.equal(r.allow, true, r.reason);
  });
}
