import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

test('#7372: GitHub search queries are text and commands still get checked', () => {
  const word = 'shutdown';
  for (const role of ['builder', 'lead']) {
    for (const shell of ['bash', 'powershell']) {
      const allows = (command: string) => evaluate({ tool: 'shell', command, role, shell }).allow;
      for (const command of [
        `gh pr list --search "relay ${word}"`, `gh issue list --search='relay ${word}'`,
        `gh search prs relay ${word}`, `gh search issues --limit 5 "relay ${word}"`,
      ]) assert.equal(allows(command), true, command);
      for (const command of [
        word, 'sudo ' + word, `gh search issues relay; ${word}`,
        `gh pr list --search "$(${word})"`, `gh search issues ${word} | sh`,
        `gh pr list --json "${word}"`, `gh search prs --template "${word}"`,
      ]) assert.equal(allows(command), false, command);
    }
  }
});
