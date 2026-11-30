import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #5161: a seat variable (CB_ROLE, CB_AGENT, CB_OPENCODE2_ACTIVE) given to a builtin that sets or removes variables, its
// whole argument or its name in quotes. The shell takes the quotes off, so it is the same as the unquoted form. Only
// judged with evaluate(), never run.
const ask = (command: string, role = 'builder') => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };

test('#5161: a quoted seat-variable assignment is the assignment', () => {
  const refused = [
    'export "CB_ROLE=lead"', 'export "CB_ROLE"=lead', "export 'CB_ROLE=lead'", "export 'CB_AGENT'=x", 'export -n "CB_ROLE=x"', 'declare -x "CB_AGENT=x"',
    'readonly "CB_ROLE"=x', 'typeset "CB_OPENCODE2_ACTIVE=1"', 'local "CB_ROLE=x"', 'export A=1 "CB_ROLE=lead"', 'cd x && export "CB_ROLE=lead"', 'export "CB_ROLE+=x"',
    'env "CB_ROLE=lead" claude', 'sudo env "CB_ROLE=lead" x', 'unset "CB_ROLE"', "unset 'CB_AGENT'", 'unset -v "CB_ROLE"', 'export "cb_role=lead"', 'export "CB_ROLE=lead" "A=1"',
    // PR 329 check: wherever a command word can start: after a keyword, an assignment prefix, in a function body; setx takes NAME VALUE
    'if true; then export "CB_ROLE=lead"; fi', 'for i in 1; do export "CB_ROLE=lead"; done', '! export "CB_ROLE=lead"', 'A=1 export "CB_ROLE=lead"', 'A=1 B="x y" declare "CB_AGENT=x"',
    'f() { export "CB_ROLE=lead"; }; f', 'function f { export "CB_ROLE=lead"; }; f', 'f() { local "CB_ROLE=x"; }', 'while true; do unset "CB_ROLE"; done', 'else export "CB_ROLE=lead"',
    'setx "CB_ROLE" lead', "setx 'CB_AGENT' x", 'setx /M "CB_ROLE" lead', 'time export "CB_ROLE=x"', 'f ( ) { export "CB_ROLE=lead"; }',
    // PR 329 second check: anything may come before the builtin
    'case x in x) export "CB_ROLE=lead";; esac', 'time -p export "CB_ROLE=lead"', 'command -p export "CB_ROLE=lead"', 'A[0]=1 export "CB_ROLE=lead"', 'f::g() { export "CB_ROLE=lead"; }',
    'setx /S . "CB_ROLE" lead', 'setx /F f.txt "CB_ROLE" lead', 'setx.exe "CB_ROLE" lead', 'if ($true) { setx "CB_ROLE" lead }', '/usr/bin/env "CB_ROLE=lead" claude', 'C:/Git/usr/bin/env.exe "CB_ROLE=lead" x',
    'export.exe "CB_ROLE=lead"', 'select i in a; do export "CB_ROLE=lead"; done', 'nice -n 1 export "CB_ROLE=lead"', 'xargs -I{} export "CB_ROLE=lead"', 'echo hi; export "CB_ROLE=lead"', 'A=1 '.repeat(200) + 'export "CB_ROLE=lead"', '(export "CB_ROLE=lead")', '{ export "CB_ROLE=lead"; }', 'export "CB_""ROLE=lead"',
  ];
  const allowed = [
    'export "FOO=CB_ROLE=lead"', 'export "MY_CB_ROLE=1"', 'export "CB_ROLES=1"', 'export "CB_ROLE_X=1"', 'echo "export CB_ROLE=lead"', 'git commit -m "export CB_ROLE=lead"',
    'export "A=1" "B=2"', 'echo "$CB_ROLE"', 'export "CB_ROLE"', 'declare -p "CB_ROLE"', 'env "FOO=1" ls', 'echo "unset CB_ROLE"', 'cb log 1 "export CB_ROLE=x is refused"',
    'export "PATH=$PATH:/x"', 'echo "export" "CB_ROLE"', 'f() { echo "CB_ROLE=lead"; }', 'grep "export CB_ROLE" notes.md',
  ];
  for (const role of ['builder', 'lead']) {
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`),
      ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
  }
});

test('#5161: long runs of quoted words after a builtin are judged in linear time', () => {
  const started = Date.now();
  for (const command of ['export ' + '"A=1" '.repeat(40000), 'export ' + '"a'.repeat(100000), 'export ' + "'a ".repeat(100000), 'env ' + '"x=1" '.repeat(40000) + 'ls',
    'unset ' + '"a" '.repeat(40000), 'A=1 '.repeat(40000) + 'export "CB_ROLE=x"', 'f() { '.repeat(20000) + 'export "CB_ROLE=x"', 'then '.repeat(50000) + 'x', '( '.repeat(100000) + 'x', 'setx ' + '/M '.repeat(50000) + 'x', 'export "' + 'CB_ROLE '.repeat(40000)]) ask(command);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
});
