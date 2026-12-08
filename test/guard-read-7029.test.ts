import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const read = "sed -n '56,85p;700,736p' kit/guard/install.mjs";
const combined = read + String.raw`; rg -n 'checkWiring\(|--check|selfTest\(' kit/guard/install.mjs |tail -15; cb job show 41734`;
const search = String.raw`rg -n 'install\.mjs --check|fenceWrites =|CB_PROTECTED_BRANCHES last' test/guard.test.ts cli/squad-up.ts; rg -n 'deepEqual\(.*\.env|CB_CAPS:.*CB_AGENT' test/squad*.ts |head -35; sed -n '5684,5737p' kit/guard/core.mjs`;
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
for (const [label, command] of [
  ['installer source read', read],
  ['combined source reads', combined],
  ['source search with a credential filename in the pattern', search],
  ['report quoting the combined reads', 'cb bug claude-board ' + quote('Read refused') + ' ' + quote(
    'Exact line: ' + combined + '\nExact refusal: Blocked by role (builder): the fence (#4345): the hook settings (.claude/settings*.json), the .claude folder itself, ~/.claude-board (the guard, the runner config) and the other agents\' hook and config files (~/.codex hooks.json and *.toml, .agents/hooks.json, ~/.gemini, opencode.json, tui.json, an OpenCode folder\'s cli.json, OpenCode plugins, its home config folder and machine-wide folder, the folder $XDG_CONFIG_HOME names, any .pi folder, any .grok folder, the one $GROK_HOME names and /etc/grok, .cursor/hooks.json and .cursor/mcp.json) are Ahmed\'s; a squad seat never writes them or runs the guard installer. Reading them is fine. A change there is his: cb ask.')],
]) {
  test('#7029: ' + label, () => {
    const result = evaluate({ tool: 'shell', command, role: 'builder', shell: 'bash', stdin: true });
    assert.equal(result.allow, true, result.reason);
  });
}
