// #7297: sed -n '/^function f/,/^}/p' file is a read: print the lines between two patterns. The guard refused it (and any sed script holding the letter e that is
// not one of its few written-out forms), because GNU sed's e command and the e flag of s run a shell command. The script is now read for the address grammar:
// one address or two (a pattern, a number, $, first~step, +N and ~N after the comma; the I and M flags), an optional !, and then p, = or d and nothing else.
// What is anything else, above all e, w, r, s with its flags, y, a block, a second command or a comment, stays as it was (refused when it holds an e).
// Loosens: R2 reviews, and the owner decides. Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ROLES = ['builder', 'reviewer', 'qa', 'investigator', 'architect', 'lead'];
const ask = (command: string, role: string, shell: string | undefined = 'bash') =>
  (evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;
const sed = (script: string, flags = '-n', file = 'kit/guard/core.mjs') => `sed ${flags} '${script}' ${file}`;

// a script with an e in it (in a pattern, as a word) and the grammar above: allowed. The ones with no e were allowed before
const PRINTS = [
  '/^function statementWrites/,/^}/p', '/^export function evaluate/,/^}/p', '/e/,/e/p', '/(a|e)/,/^}$/p', '/e/,10p', '5,/e/p', '/e/,$p', '/e/I,/b/Ip', '/e/,/b/!p', '/e/,/b/ ! p', '/e/,/b/ p', '  /e/,/b/p  ', '/e/,+3p', '/e/,~4p', '2~3p;',
  '/e/,/b/=', '/e/,/b/d', '/e/p', '/e/!p', '/e/I p', '$p', '/e/ , /b/ p', '0,/e/p', '/\\/e/,/y\\/z/p', '/e/,/b/!d', '/e/,/b/ !  =', '/e/,/b/Ip', '/e/,/b/Mp', '/^e/,/e$/p', '/[e]/,/[^e]/p', '/e\\+/,/e*/p', '/a\\/e/,/e\\/b/p',
].filter((x) => !x.endsWith(';'));
// what has an e and is no part of that grammar stays refused (#7407 reads a list of plain commands, so p;p, a trailing ; and y/// are in that list and left this one)
const STAYS_REFUSED = [
  '/e/,/b/e date', '/a/,/b/e date', '/a/,/b/e', '/a/e date', '/e/,/e/e date', '/e/,/b/ee date', '/e/,/b/pe', '/e/,/b/ pe', '/e/,/b/e/p', '/e/,/b/\\e', '/e/,/b/s/x/y/e', 's/^/x/e', '/e/,/b/s/x/y/ge', '/e/,/b/s/x/y/w out', '/e/,/b/w out.txt',
  '/e/,/b/pw out.txt', '/e/,/b/{p}', '/e/,/b/{e date\n}', '/e/,/b/p;e date', '/e/,/b/p\ne date', '/e/,/b/p # e date', '/e/,/b/pp', '/e/,/b/p x', '/e/,/b/p}', '/e/,/b/r f', '/e/,/b/R f', '/e/,/b/W f',
  '/e/,/b/q', '/e/,/b/Q5', '/e/,/b/a\\ x', '/e/,/b/i x', '/e/,/b/c x', '/e/,/b/l', '/e/,/b/n', '/e/,/b/N;p', '/e/,/b/b', '/e/,/b/t', '/e/,/b/F', '/e/,/b/z', '/e/,/b/ !!p', '/e/,/b/p!', '/e/,/b/!', '/e/,/b/', '/e/,p', '/e/,,/b/p',
  '/e/,/b/ep', '/e/,/b/d;e date', '/e/,/b/=;e date', '/\\\\/,/b/p;e x', '/a\\/,/b/e x', '/e/,/b/;p', '{/e/,/b/p}', '/e/,/b/p\\', '/e/,/b/\np', '/e/\n,/b/p',
  '/e/,/b/!e date', '/e/,/b/! e date', '/e/,/b/I e date', 'e date', 'e', '1e date', '$e date', '/e/,3e date', '/e/I,/b/Ie date',
];

test('#7297: a print between two patterns, a number or $ is allowed, for every role', () => {
  const shut: string[] = [];
  for (const role of ROLES) for (const flags of ['-n', '--quiet', '-nE', '-n -E', '-s -n']) for (const s of PRINTS) {
    if (!ask(sed(s, flags), role)) shut.push(`${role}: ${flags} ${JSON.stringify(s)}`);
  }
  for (const role of ROLES) for (const c of ["sed -n -e '/e/,/b/p' f", "sed -n '/e/,/b/p' f g", "cat f | sed -n '/e/,/b/p'", "sed -n '/e/,/b/p' f | head -3", "sed -n -e '/e/,/b/p' -e '5,7p' f"]) if (!ask(c, role)) shut.push(`${role}: ${c}`);
  assert.deepEqual(shut, []);
});

test('#7297: whatever else holds an e, above all e, w and the e flag of s, stays refused, for every role', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const flags of ['-n', '', '-E']) for (const s of STAYS_REFUSED) {
    // (the literal "e date" forms are judged as the typed command they are: allowed where that command is, as before; the rest are refused)
    if (/^(?:\d+(?:,\d+)?|\$)?e date$/.test(s)) continue;
    if (ask(sed(s, flags), role)) open.push(`${role}: ${flags} ${JSON.stringify(s)}`);
  }
  assert.deepEqual(open, []);
});

test('#7297: a script the guard cannot read whole stays refused: a file, an expansion, a variable, in-place, a glued command', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const c of [
    "sed -n -f s.sed f", "sed -n --file=s.sed f", "sed -n '/e/,/b/p' -f s.sed f", 'sed -n "/e/,/$X/p" f', "sed -n '/e/,/b/p' f; sed -n '/e/,/b/e date' f", 'sed -n "/e/,/`date`/p" f', 'sed -n "$S" f', "sed -n '/e/,/b/p' f && sed -n '/e/,/b/e date' f",
    "sed -n '/e/,/b/p' f | sed -n '/e/,/b/w o' ", "sed -n -e '/e/,/b/p' -e '/e/,/b/e date' f", "sed -n '/e/,/b/p;/e/,/b/e date' f",
  ]) if (ask(c, role)) open.push(`${role}: ${c}`);
  assert.deepEqual(open, []);
});

test('#7297: a long address list and long patterns are judged in linear time', () => {
  const time = (n: number) => {
    const t0 = process.hrtime.bigint();
    ask(sed(`/${'e'.repeat(n)}/,/${'e'.repeat(n)}/p`), 'builder');
    ask(sed(`/${'\\/e'.repeat(n)}/,/${'e\\/'.repeat(n)}/p`), 'builder');
    ask(sed(`/${'e'.repeat(n)}/,/b/${' '.repeat(n)}p`), 'builder');
    ask(sed(`/${'e'.repeat(n)}/,/b/${'!'.repeat(n)}p`), 'builder');
    return Number(process.hrtime.bigint() - t0) / 1e6;
  };
  time(500); // (warm)
  const base = Math.min(time(5000), time(5000)), double = Math.min(time(10000), time(10000));
  assert.ok(double < Math.max(base * 4, 400), `5000 -> ${base.toFixed(0)} ms, 10000 -> ${double.toFixed(0)} ms`);
});
