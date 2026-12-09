// #7429: three shapes ran code the guard cannot read, while their spaced twins are refused (#7230): an interpreter's code flag glued to
// its value (python3 -c"$X"), php -r with a variable, and NODE_OPTIONS naming code to preload (--require, --import) with a path the
// shell fills in. Stricter only: the refusals of main stay, and a literal code word, a variable set to a quoted string in the same
// command and a heap-size NODE_OPTIONS stay allowed. Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string, freshShell = false) =>
  (evaluate({ tool: 'shell', command, role, shell, freshShell, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;
const SHELLS = ['bash', undefined];

test('#7429: a code flag glued to a variable, php -r with a variable, and NODE_OPTIONS preloading a filled-in path are refused', () => {
  const open: string[] = [];
  for (const c of [
    // the code flag glued to its value
    'python3 -c"$X"', 'python3 -c"${X}"', 'python -c$X', 'python3 -Ic"$X"', 'perl -e"$X"', 'perl -E"$X"', 'ruby -e"$X"', 'node -e"$X"',
    'cd /tmp && python3 -c"$X"', 'X=1 python3 -c"$X"', 'xargs python3 -c"$X"',
    // php -r, spaced and glued
    'php -r "$X"', 'php -r $X', 'php -r"$X"', 'php8.2 -r "$X"', 'php -d display_errors=1 -r "$X"', 'cd /tmp && php -r "$X"',
    // NODE_OPTIONS that preloads code from a path the shell fills in
    'NODE_OPTIONS="--require $S/x.js" node a.mjs', 'NODE_OPTIONS="--import $S/x.mjs" node a.mjs', 'NODE_OPTIONS="-r $S/x.js" node a.mjs',
    'NODE_OPTIONS="--max-old-space-size=4096 --require $S/x.js" node a.mjs', 'NODE_OPTIONS=--require=$S/x.js node a.mjs',
    'export NODE_OPTIONS="--require $S/x.js"; node a.mjs', 'env NODE_OPTIONS="--require $S/x.js" node a.mjs',
  ]) for (const role of ['builder', 'reviewer']) for (const shell of SHELLS) if (ask(c, role, shell)) open.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  assert.deepEqual(open, []);
});

test('#7429: literal code, a set variable and a heap-size NODE_OPTIONS stay allowed', () => {
  const shut: string[] = [];
  for (const c of [
    "python3 -c'print(1)'", 'python3 -c"print(1)"', 'python3 -c "print(1)"', 'perl -e"print 1"', "php -r 'echo 1;'", 'php -r "echo 1;"', 'php script.php "$X"',
    "s='print(1)'; python3 -c\"$s\"", "s='echo 1;'; php -r \"$s\"", "s='print(1)'; python3 -c$s",
    'NODE_OPTIONS=--max-old-space-size=4096 node a.mjs', 'NODE_OPTIONS="--max-old-space-size=$MB" node a.mjs', 'NODE_OPTIONS="--max-old-space-size=4096" pnpm -s test',
    'node a.mjs "$X"', 'echo NODE_OPTIONS=--require',
  ]) for (const role of ['builder', 'reviewer']) for (const shell of SHELLS) if (!ask(c, role, shell)) shut.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  // freshShell: an unbound name is the seat's environment, as for python3 -c "$s" (#6946)
  for (const c of ['python3 -c"$PY_SNIPPET"', 'php -r "$SNIPPET"']) if (!ask(c, 'builder', 'bash', true)) shut.push(`fresh: ${c}`);
  assert.deepEqual(shut, []);
});
