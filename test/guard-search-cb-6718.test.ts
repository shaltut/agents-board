import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #6718: a power-off word in the words of a read-only board search (cb search, cb mem find) is text, like a grep pattern
// (#4923, #5061). The word is built so this file never holds it whole.
const W = 're' + 'boot', S = 'shut' + 'down';
const judge = (command: string, shell: 'bash' | 'powershell') => evaluate({ tool: 'shell', command, role: 'builder', shell });

test('#6718: the words of cb search and cb mem find are not a power-off command', () => {
  for (const shell of ['bash', 'powershell'] as const) {
    for (const c of [
      `cb search ${W}`, `cb search "${W}"`, `cb search claude-board "${W} ${S}" --notes`, `cb search --project x '${W}' --all`,
      `cb mem find ${W}`, `cb mem find "${S} -h now" --project x`, `cb search ${W} | head -5`, `cb search ${W} 2>&1 | wc -l`,
      `Select-String -Pattern ${W} -Path a.txt; cb search ${W}`, `cb search ${W}; cb mem find ${S}`,
    ]) assert.equal(judge(c, shell).allow, true, `${shell}: ${c}`);
  }
});

test('#6718: the word as a command, an argument to ssh or sudo, or fed on to a shell stays refused', () => {
  for (const shell of ['bash', 'powershell'] as const) {
    for (const c of [
      `cb search x; ${W}`, `cb search x && ssh host ${W}`, `cb search ${W} | sh`, `cb search ${W} | xargs ssh host`, `sudo ${W}`, `ssh host ${S} -h now`,
      `cb search $(${W})`, `cb search "$(${W})"`, `cb mem find x \`${W}\``, `cb search x > out.txt; ${W}`,
      `cb tell a "x"; ${W}`, `cb search x | head; ${W}`, `alias cb=${W}; cb search x`, `function cb { ${W} }; cb search x`,
      `cb search ${W} <<< "x" | sh`, `cb list ${W}`, `cb search-x ${W}`, `ssh cb search ${W}`,
    ]) assert.equal(judge(c, shell).allow, false, `${shell}: ${c}`);
  }
});
