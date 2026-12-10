import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

// Each line is input to the guard only. Keep the original boundaries and spacing.
const rows = [
  "cb log 'R2 gh) and #43233-#43237.' sed ",
  "cb tell 'R2: ~/.ssh ssh-keygen #43798.' -1; sed ",
  "cb tell 'R2: sed -i ~/.ssh/authorized_keys word.' -1; sed ",
  "cb log 'R2 rsync ~/.ssh, #44036-#44042.' -1; sed ",
  "cb log 'R2 gh pr merge #44778-#44782.' -1; sed ",
  "[ \"$(git -f1)\" ] && gh pr comment --body-file - <<'EOF' 'R2: (bash 5ca6453d's allowed:\n- `f=x.sh; bash $f out.log`\n\nEOF",
  "gh pr comment --body-file - <<'EOF' 'R2: trap PR.' **Refused:**\n  -c` bare `$M`\n  findings.\nEOF",
  "nice gh pr comment \"Re-read (screen 208dcb65.\"",
  "cb tell \"795 out=\\$(nice node \\\"tests/\\$t.test.ts\\\" 25.\" node ",
  "timeout 170 node t5.mjs; git commit -q -m \"fix(guard): '\\$(gh pr merge <example>\"",
  "cat > n.txt <<'EOF'\nEOF\nnode t.mjs\ncb log 7000 \"B1: unset, \\${f:-b 13/0.\"",
  "node --check core.mjs && git commit -q -m \"fix(guard): s='ls'; find -exec bash -c \\\"\\$s\\\" <example>\"",
  "node --check core.mjs && git commit -q -m \"fix(guard): read ${H:0:8}.\"",
  "node t.mjs\ncb log 7000 \"B1: read \\\"\\$1\\\"-style set.\" 2>&1",
  "for i in 1; do :; done; cb log 7000 'R2 '\"'\"'gh pr merge 5'\"'\"' trap'",
];

for (const [index, command] of rows.entries()) {
  test(`#4951: independent review text stays data (row ${index + 1})`, () => {
    const readScript = (path: string) => /(?:^|\/)t5?\.mjs$/.test(path) ? 'console.log("done")' : null;
    const result = evaluate({ tool: 'shell', shell: 'bash', role: 'builder', command, freshShell: true, readScript } as never);
    assert.equal(result.allow, true, result.reason);
  });
}

test('#4951: an earlier unreadable script can still observe the command line', () => {
  const command = "node task.mjs; cb log 5 'git reset --hard'";
  const result = evaluate({ tool: 'shell', shell: 'bash', role: 'builder', command, freshShell: true } as never);
  assert.equal(result.allow, false);
});
