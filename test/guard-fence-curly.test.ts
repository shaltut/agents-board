// #6930: a curly single quote inside a double-quoted argument is a plain character to bash and to PowerShell (only the curly
// double quotes end a PowerShell "..." string), so a > and a .claude path in that string are text, not a write. Rows asked of
// evaluate() only (nothing is run).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const run = (role: string, command: string, shell?: string) => evaluate({ tool: 'shell', role, command, ...(shell ? { shell } : {}) } as never);
const SHELLS = [undefined, 'bash', 'powershell'];

test('a curly single quote in a double-quoted argument does not make its > a fence write', () => {
  const TEXT = [
    `printf '%s\\n' "grep -n 'a ’ > b' .claude/settings.json" 'x' > c55.txt`,
    `printf '%s\\n' "grep -n 'a ’ > b' .claude/settings.json" 'x'`,
    `echo "grep -n 'a ‘ > b' .claude/settings.json" 'x'`,
  ];
  const wrong: string[] = [];
  for (const c of TEXT) for (const shell of SHELLS) for (const role of ['reviewer', 'builder']) {
    const r = run(role, c, shell);
    if (!r.allow) wrong.push(`${shell ?? 'any'} ${role}: ${c} -> ${r.reason}`);
  }
  assert.deepEqual(wrong, []);
});

test('the fence still refuses a real write of .claude/settings.json beside curly quotes', () => {
  const WRITES = [
    `printf '%s\\n' "a ’ b" 'x' > .claude/settings.json`,
    `echo "a ’ b" > .claude/settings.json`,
    `bash -c "echo ’ > .claude/settings.json"`,
    `echo "a ” > .claude/settings.json" 'x'`, // a curly double quote ends a PowerShell string: the > is code there
    `echo "a “" > .claude/settings.json "b"`,
  ];
  for (const c of WRITES) for (const shell of SHELLS) assert.equal(run('reviewer', c, shell).allow, false, `${shell ?? 'any'}: ${c}`);
});
