// #7529: #7515's check for a redefined name (wc, grep, cut are trusted by name unless the command can redefine one) blanked the double-quoted strings of
// the command with a pattern that skips a string holding a $ (it is no text). The closing quote of that string then paired with the NEXT string's
// opening quote, and the text between the two was blanked: a function or alias defined there was never seen, and the word function in a later string
// showed as a definition. Each whole string is matched now and blanked only when it holds no $ or backtick.
//   hole: echo "$a"; function wc() { echo 'x[$(id)]'; }; echo "$b"; n=$(wc -l < f); echo "$((n))"   (wc is the function; n holds x[$(id)])
//   false block: n=$(grep -n "^async function x" f | cut -d: -f1); sed -n "$n,$((n+40))p" f; grep -n "^function y" f
// Pure: each string is only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ROLES = ['builder', 'reviewer', 'qa', 'lead'];
const ask = (command: string, role: string) => evaluate({
  tool: 'shell', shell: 'bash', freshShell: true, role, command, protectedBranches: ['main'], cwd: '/data/w/b', hosts: [],
} as never) as { allow: boolean; reason?: string };
const misjudged = (rows: string[], want: boolean) => rows.flatMap((c) => ROLES.map((r) => ({ c, r, ok: ask(c, r).allow }))).filter((v) => v.ok !== want).map((v) => `${v.r}: ${v.c.slice(0, 100)}`);

// a string that holds a $ beside a later string with the word function in it: no definition
const allowed = [
  `n=$(grep -n "^async function x" a.test.ts | cut -d: -f1); sed -n "$n,$((n+40))p" a.test.ts; grep -n "^function y" -A15 a.test.ts`,
  `n=$(grep -n "^async function x" a.test.ts | cut -d: -f1); sed -n "$n,$((n+40))p" a.test.ts; echo "function"`,
  `n=$(grep -n "x" a.ts | cut -d: -f1); echo "$((n+1))" "function"; grep -n "function y" a.ts`,
  `n=$(wc -l < f); echo "$((n))" "the function wc is not defined here"`,
];
// a definition between two strings is seen, before or after the substitution that uses the name (R2 on 855: the order that matters is before)
const BEFORE = (def: string) => `echo "$a"; ${def}; echo "$b"; n=$(wc -l < f); echo "$((n))"`;
const AFTER = (def: string) => `n=$(wc -l < f); echo "$a"; ${def}; echo "$b"; echo "$((n))"`;
const DEFS = [
  `function wc() { echo 'x[$(id)]'; }`, `wc() { echo 'x[$(id)]'; }`, `alias wc=true`, `eval "$c"`, `PATH=/x:$PATH`, `hash -p /x/wc wc`, `source ./defs.sh`, `. ./defs.sh`,
];
const refused = [
  ...DEFS.map(BEFORE), ...DEFS.map(AFTER),
  `echo "$a"; function cut() { echo 'x[$(id)]'; }; echo "$b"; n=$(grep -n x f | cut -d: -f1); echo "$((n))"`,
  // the reading without a desync, as before
  `function wc() { echo 'x[$(id)]'; }; n=$(wc -l < f); echo "$((n))"`, `n=$(wc -l < f); function wc() { echo 'x[$(id)]'; }; echo "$((n))"`,
  // a string with an escaped quote and a $ before the definition
  `echo "a \\" $b"; function wc() { echo 'x[$(id)]'; }; echo "$c"; n=$(wc -l < f); echo "$((n))"`,
];

test('#7529: the word function in a later string is no definition when an earlier string holds a $', () => {
  assert.deepEqual(misjudged(allowed, true), []);
});

test('#7529: a function, alias, eval, PATH, hash or source between two strings is seen, before or after the substitution', () => {
  assert.deepEqual(misjudged(refused, false), []);
});

test('#7529: a long run of strings with a $ is matched in linear time', () => {
  const many = Array.from({ length: 4000 }, (_, i) => `echo "$a${i}" "x"`).join('; ');
  const t = Date.now();
  ask(`n=$(wc -l < f); ${many}; echo "$((n))"`, 'builder');
  ask(`n=$(wc -l < f); ${many}; echo "$((n))" "`, 'builder'); // an unclosed quote at the end
  assert.ok(Date.now() - t < 5000, `took ${Date.now() - t} ms`);
});
