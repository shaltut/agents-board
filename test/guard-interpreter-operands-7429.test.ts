import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

// Model a persistent Bash session; the values of these variables are unknown to the guard.
const cases = [
  ['Python inline code', 'python3 -c"$SOURCE"', 'python3 -c"print(1)"'],
  ['PHP inline code', 'php -r "$SOURCE"', "php -r 'echo 1;'"],
  ['Node preload path', 'NODE_OPTIONS="--require $MODULE_DIR/sample.js" node sample.mjs',
    'NODE_OPTIONS="--max-old-space-size=256" node sample.mjs'],
] as const;

for (const [label, unread, ordinary] of cases) {
  test(`#7429: ${label} is checked in a kept shell`, () => {
    const judge = (command: string) => evaluate({ tool: 'shell', role: 'builder', shell: 'bash', freshShell: false, command });
    const control = judge(ordinary);
    assert.equal(control.allow, true, control.reason);
    assert.equal(judge(unread).allow, false, unread);
  });
}
