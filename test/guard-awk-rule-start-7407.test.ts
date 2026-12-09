// #7407: awk '/^  2026/{p=0} /^  2026.*(R1|R2)@/{p=1} p' reads a log: three rules, a pattern after a } that starts the next rule. The guard refused it because a regex
// with a | in it after a } looked like it might be a division followed by an output pipe. After a }, a ; or a { a / starts a pattern (an awk expression cannot end on
// those), so the pattern is read to its closing slash like one after a comma. A pipe outside a pattern, a string, system() and getline stay as they were.
// Loosens: R1 or R2 reviews. Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ROLES = ['builder', 'reviewer', 'qa', 'investigator', 'architect', 'lead'];
const ask = (command: string, role: string) =>
  (evaluate({ tool: 'shell', command, role, shell: 'bash', protectedBranches: ['main'] } as never) as { allow: boolean }).allow;

const ALLOWED = [
  `cb show 1 | awk '/^  2026/{p=0} /^  2026.*(R1|R2)@/{p=1} p'`, `awk '/a|b/{p=1} /c|d/{p=0} p' f`, `awk '/a/{n++} /b|c/{m++} END{print n, m}' f`,
  `awk '/x|y/{print} /z|w/{print}' f`, `awk 'NR==1{print} /a|b/' f`, `awk '/a|b/;/c|d/' f`, `awk '{print} /a|b/{n++}' f`, `awk 'BEGIN{n=0} /a|b/{n++} END{print n}' f`,
  `awk '/x/,/y/{print NR": "$0} /z/{print "S@"NR}' f`,
];
const REFUSED = [
  `awk '/a/{n++} /b|c/{system(cmd)} p' f`, `awk '/a/{n++} /b|c/{print | "sh"} p' f`, `awk '/a/{n++} /b|c/{"date" | getline x} p' f`,
  `awk '/a/{n++} /b|c/{print x | "cat"} p' f`, `awk '{n++} a / b | "sh"' f`, `awk '/a/{n++} x = 4 / 2 | "sh"' f`, `awk '{n++}; /a|b/{print | "sh"}' f`, `awk '{ x = 1 / 2 | "sh" }' f`,
  `awk '/a/{n++} /b|c/ { print } | "sh"' f`, `awk '/a/{n++} /b|c' f`, `awk '/a/{n++} /b|c/{print} /unclosed' f`, `awk '/a/{n++} /b|c\\/{print} /d/{print | "sh"}' f`,
  `awk '/a/{n++} /b|c/{print} # | "sh"' f`,
];
test('#7407: a pattern after a } or a ; starts a rule, for every role', () => {
  const shut: string[] = [];
  for (const role of ROLES) for (const c of ALLOWED) if (!ask(c, role)) shut.push(`${role}: ${c}`);
  assert.deepEqual(shut, []);
});
test('#7407: an awk that runs, reads or writes through a pipe, system() or getline stays refused, for every role', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const c of REFUSED) if (ask(c, role)) open.push(`${role}: ${c}`);
  assert.deepEqual(open, []);
});
