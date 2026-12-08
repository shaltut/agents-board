import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

const judge = (command: string) => evaluate({ tool: 'shell', role: 'builder', shell: 'bash', freshShell: true, command });
const note = "M='Review: the guard reads ~/.profile now.\n- . ~/.profile is allowed'";

for (const consumer of ['gh pr comment 1 --body', 'gh pr create --title', 'git commit -m', 'cb log 1']) {
  test(`#7399: literal review prose passed to ${consumer}`, () => {
    const result = judge(note + '; ' + consumer + ' "$M"');
    assert.equal(result.allow, true, result.reason);
  });
}

test('#7399: a quoted PR comment body documents the trust command', () => {
  const result = judge("gh pr comment 1 --body-file - <<'EOF'\n- documented as refused: cb {squad,trust}\nEOF");
  assert.equal(result.allow, true, result.reason);
});

const powershell = (command: string) => evaluate({ tool: 'shell', role: 'builder', shell: 'powershell', psTool: true, freshShell: true, command });

test('#7399: collecting board command output in a PowerShell array', () => {
  const result = powershell("$o = @(); $o += cb move 1 backlog 'text'; $o += cb edit 2 --assignee none");
  assert.equal(result.allow, true, result.reason);
});

test('#7399: a PowerShell here-string lists folders to skip', () => {
  const result = powershell("$script = @'\n$skip = @('.git', 'build')\n'@\nWrite-Output $script");
  assert.equal(result.allow, true, result.reason);
});
