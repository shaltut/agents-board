// #7407 group 1: sed -i 's/a/b/; s/c/d/' f is a list of plain substitutions: no command runs, nothing is written but the file named. The guard refused it (and
// any sed script holding the letter e that is not one whole s command or one print), because GNU sed's e command and the e flag of s run a shell command.
// A script is now read as a list of commands separated by ; or a newline, where each is an optional address (a number, a range, $, a /pattern/) and a plain
// s///flags (the flags 0-9 g p i I m M only), a y///, or p, d or = . Anything else with an e (an e command, the e flag, w, r, a block, a comment, a label) stays as it was.
// Loosens: R1 or R2 reviews. Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ROLES = ['builder', 'reviewer', 'qa', 'investigator', 'architect', 'lead'];
const ask = (command: string, role: string, shell: string | undefined = 'bash') =>
  (evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;
const sed = (script: string, flags = '-i', file = 'f.txt') => `sed ${flags} '${script}' ${file}`;

const LISTS = [
  's/a/b/; s/e/d/', 's/a/b/;s/e/d/', 's/a/b/ ; s/e/d/', 's/a/b/g; s/e/d/g;', 's/a/b/\ns/e/d/', 's#/home/x/##; s#~/x/##', 's|a|b|; s|e|d|',
  's/event:\\s*["`]//; s/["`]$//', 's/^ handleRouteError,$/ handleRouteError: h,/; s/e/f/', '1,4s/^ \\* PR/ * PR/; 1,4s/e/b/', '5s/a/b/; 7s/e/d/', '$s/a/b/; 1s/e/d/',
  's/a/b/; /gone/d', '/x/d; s/e/b/', '/x/!d; s/e/b/', 's/a/b/2; s/e/d/gI', 's/a/b/gp; s/e/d/', 's/\\(e\\)/[\\1]/; s/e/E/g', 's/a\\/b/c/; s/d/e/', 's/a/b\\/c/; s/e/f/',
  's/[;]/x/; s/e/f/', 's/a;b/c/; s/e/f/', 's/a/b;c/; s/e/f/', 's/e/;/; s/a/b/', 'y/abc/xyz/; s/e/f/', 's/a/b/; y/e/f/',
  's/e/f/; /a/,/b/d', '2,5d; s/e/f/', 's/e/f/; p', '$!d; s/e/f/', '/a/,/b/s/e/f/; s/g/h/', '/a/I,/b/Is/e/f/; s/g/h/',
];
const FLAGS = ['-i', '-n', '-E', '-i -E', '-ni', '-s'];

test('#7407: a list of plain substitutions, deletes and prints is allowed for every role', () => {
  const shut: string[] = [];
  for (const role of ROLES) for (const flags of FLAGS) for (const s of LISTS) {
    if (!ask(sed(s, flags), role)) shut.push(`${role}: ${flags} ${JSON.stringify(s)}`);
  }
  for (const role of ROLES) for (const c of [
    "sed -i 's/a/b/; s/c/d/' f g", "cat f | sed 's/a/b/; s/e/f/' > out.txt", "sed -e 's/a/b/' -e 's/e/f/; s/g/h/' f", "sed -i.bak 's/a/b/; s/e/f/' f",
    "sed -i -e 's/e/f/; s/g/h/' -- f", "git show HEAD:f | sed 's/a/b/; s/e/f/' | head -3",
  ]) if (!ask(c, role)) shut.push(`${role}: ${c}`);
  assert.deepEqual(shut, []);
});

// what holds an e that runs, writes or reads, or that the guard does not read, stays refused
const STAYS_REFUSED = [
  's/e/f/; e date', 's/e/f/; 1e date', 's/e/f/e; s/c/d/', 's/e/f/ge; s/c/d/', 's/e/f/eg; s/c/d/', 's/e/f/; s/c/d/e', 's/e/f/; s/c/d/w out.txt', 's/e/f/w out.txt; s/c/d/',
  's/e/f/; w out.txt', 's/e/f/; r f', 's/e/f/; R f', 's/e/f/; /x/e date', 's/e/f/; /x/ e date', 's/e/f/; {s/c/d/}', '{s/e/f/; s/c/d/}', 's/e/f/; # e date', 's/e/f/ # e',
  's/e/f/; :a; s/c/d/; ta', 's/e/f/; q', 's/e/f/; Q5', 's/e/f/; a\\ x', 's/e/f/; i x', 's/e/f/; c x', 's/e/f/; l', 's/e/f/; n', 's/e/f/; N', 's/e/f/; b', 's/e/f/; t', 's/e/f/; z',
  's/e/f/; s/c/d/; e', 's/e/f/;;e date', 's/e/f/\ne date', 's/e/f/\\\ne date', 's/e/f/p;pe', 's/e/f/ pe', 's/e/f/ee', 's/e/f/x', 's/e/f/;s/c/d', 's/e/f/;s/c', 's/e/f/;s', 's/e/f',
  's/e/f/; s/c/d/\\', 's/e/f/;/x/', 's/e/f/;1,', 's/e/f/;1,2', 's/e/f/;y/a/b/e', 's/e/f/;y/a/b/w out',
  's/a/\\\n/; e date', 's/a\\/b/c/e; s/e/f/', 's/e/f/;1~2e date', 's/e/f/;/e/,/f/e date', 's/e/f/;$e date',
  // a delimiter of a letter or digit or a blank or a backslash is no delimiter the list reads
  'sxaxbx; s/e/f/', 's1a1b1; s/e/f/', 's a b ; s/e/f/', 's\\a\\b\\; s/e/f/',
];

test('#7407: anything else with an e that runs, writes, reads or branches stays refused', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const flags of ['-i', '-n', '', '-E']) for (const s of STAYS_REFUSED) {
    if (ask(sed(s, flags), role)) open.push(`${role}: ${flags} ${JSON.stringify(s)}`);
  }
  assert.deepEqual(open, []);
});

const UNREADABLE = [
    "sed -i -f s.sed f", "sed -i --file=s.sed f", "sed -i 's/a/b/; s/e/f/' -f s.sed f", 'sed -i "s/a/b/; s/e/$X/" f', 'sed -i "s/a/b/; s/e/`date`/" f', 'sed -i "s/a/b/; s/e/$(date)/" f',
    'sed -i "s/a/b/; ${N}s/e/f/" f', 'sed -i "$S" f', 'sed -i "s/e/b/; $S" f', "sed -i 's/a/b/; s/e/f/' f; sed -i 's/a/b/; e date' f", "sed -i 's/a/b/; s/e/f/' f | sed 's/e/b/; w o'",
    "sed -e 's/a/b/' -e 's/e/f/; e date' f", "sed -i 's/a/b/; s/c/d/e' f", 'sed -n "s/a/b/; s/e/f/;e $C" f',
  ];

test('#7407: a list the guard cannot read whole stays refused: a file, an expansion, a variable, a glued command', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const c of UNREADABLE) if (ask(c, role)) open.push(`${role}: ${c}`);
  assert.deepEqual(open, []);
});

// a double-quoted program whose every $ is escaped (\$) or stands right before a / or at the end is as literal as a single-quoted one
const QUOTED_OK = [
  `sed -i "/if (w === '1')/,\\$ s/a: 'b', c: 4/d: 'e', a: 'b', c: 4/" x.mjs`, `sed -n "/failing tests:/,\\$p" f`, `sed -n "/e/,\\$p" f`, `sed -i "s/e\\$/f/; s/^e/f/" f`,
  `sed -i "s/^ a,$/ a: b,/; s/e/f/" f`, `sed -i "s/e$/f/" f`, `sed -n "1p;/### Step 0/,/same steps/p" f`, `sed -n '1p;/### Step 0/,/same steps/p'`, `cb page show 1 | sed -n '1p;/### Step 0/,/same steps/p'`,
  `sed -n -e "/e/,\\$p" f`, `sed -n --expression="/e/,\\$p" f`,
];
// what a shell may still fill in stays refused, and so does anything that runs, writes or reads
const QUOTED_REFUSED = [
  'sed -i "s/e/$X/; s/a/b/" f', 'sed -i "s/e/${X}/; s/a/b/" f', 'sed -i "s/e/$(date)/; s/a/b/" f', 'sed -i "s/e/`date`/; s/a/b/" f', 'sed -i "s/e/$1/; s/a/b/" f', 'sed -i "s/e/$@/; s/a/b/" f', 'sed -i "s/e/ $ /; s/a/b/" f', 'sed -i "s/e`date`/f/; s/a/b/" f', 'sed -i "s/e/f/;`date`" f', 'sed -i "s/a`b`/f/; s/e/g/" f', 'sed -i "s/e/f/; s/a/b/ `date`" f',
  'sed -i "s/e/\\`date\\`/; s/a/b/; e date" f', `sed -n "/e/,\\$ e date" f`, `sed -n "/e/,\\$ s/a/b/e" f`, `sed -n "/e/,\\$ s/a/b/w out" f`, `sed -n "$X" f`, 'sed -n "$S;/e/p" f',
  `sed -i "s/e/f/;\\$e date" f`, `sed -n "/e/,\\$p" -f s.sed f`, `sed -n "/e/,$N p" f`, `sed -n "/e/,\${N}p" f`, `sed -n "/e/,\\$p;$X" f`, `sed -n "s/e/f/;\\$(date)" f`,
];
test('#7407: a double-quoted program with no expansion in it is read as the single-quoted one is', () => {
  const shut: string[] = [], open: string[] = [];
  for (const role of ROLES) {
    for (const c of QUOTED_OK) if (!ask(c, role)) shut.push(`${role}: ${c}`);
    for (const c of QUOTED_REFUSED) if (ask(c, role)) open.push(`${role}: ${c}`);
  }
  assert.deepEqual(shut, []);
  assert.deepEqual(open, []);
});

test('#7407: a long list is judged in linear time', () => {
  const time = (n: number) => {
    const t0 = process.hrtime.bigint();
    ask(sed(Array.from({ length: n }, () => 's/e/f/').join('; ')), 'builder');
    return Number(process.hrtime.bigint() - t0) / 1e6;
  };
  time(50);
  const a = time(2000), b = time(8000);
  assert.ok(b < Math.max(a * 12, 400), `2000 commands ${a.toFixed(0)} ms, 8000 commands ${b.toFixed(0)} ms`);
});
