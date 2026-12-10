// #7407 (a): sed -n "$(grep -n 'pat' file | cut -d: -f1),+40p" file prints a function from the line grep found. The guard refused it (a double-quoted
// sed program with a $( ) in it is a script nobody has read) once the script holds an e. A substitution counts as digits only for exactly this pipe:
// grep with -n (and the plain match options F E i w x), a pattern that does not start with a dash, ONE plain file that does not start with a dash, then
// cut -d: -f1, then optionally head or tail with a count. Every line grep -n prints is N:text, so the cut leaves a number. Any other option (context -A -B -C
// prints N-text, -H and -r put a file name first, -l -o -c -L -Z change the line) or any other pipe stays refused. The substitution is still judged as the
// command it is (a secret file read in it is refused as before). Loosens: R1 or R2 reviews. Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { evaluate } from '../kit/guard/core.mjs';

const ROLES = ['builder', 'reviewer', 'qa', 'investigator', 'architect', 'lead'];
const ask = (command: string, role: string) =>
  (evaluate({ tool: 'shell', command, role, shell: 'bash', protectedBranches: ['main'] } as never) as { allow: boolean }).allow;

const ALLOWED = [
  `sed -n "$(grep -n 'const unwrapped = ' kit/guard/core.mjs | cut -d: -f1),+3p" kit/guard/core.mjs`,
  `sed -n "$(grep -n '^export function evaluate(' kit/guard/core.mjs | cut -d: -f1),+5p" kit/guard/core.mjs`,
  `sed -n "$(grep -n '^function scriptPayloads' kit/guard/core.mjs | cut -d: -f1),+60p" kit/guard/core.mjs | cut -c1-230`,
  `sed -n "$(grep -n 'create function cb.task_add' db/schema.sql | head -1 | cut -d: -f1),+3p" db/schema.sql`,
  `sed -n "$(grep -n 'create function cb.set_actor' db/schema.sql | cut -d: -f1),+28p" db/schema.sql`,
  `sed -n "$(grep -n 'x' f | cut -d: -f1 | head -n 1),+9p" f`,
  `sed -n "$(grep -n 'x' f | cut -d: -f1 | tail -1),\\$p" f`,
  `sed -n "$(grep -nF 'a.b(' f | cut -d: -f1),+4p" f`,
  `sed -n "$(grep -niE 'ab|cd' f | cut -d: -f1 | head -1),+4p" f`,
  `sed -n "$(grep -nw word f | cut -d: -f1),+4p" f`,
  `sed -n "$(grep -n -x 'line' f | cut -d: -f1),+4p" f`,
  `sed -n "$(grep -n 'x' f | cut -f1 -d:),+4p" f`,
  `sed -n "$(grep -n 'x' f | cut -d: -f1),$(grep -n 'y' f | cut -d: -f1)p" f`,
  `sed -n "/start/,$(grep -n 'end' f | cut -d: -f1)p" f`,
  `sed -n "$(grep -n 'x' f | cut -d: -f1)p;5p" f`,
  `sed -n "$(grep -n 'x' f | cut -d: -f1)q" f`.replace('q" f', 'p" f'),
];
test('#7407: zero or several matching lines from one file can supply a print address', () => {
  const file = 'test/guard-sed-line-number-7407.test.ts';
  const lines = readFileSync(new URL(import.meta.url), 'utf8').split('\n');
  for (const [pattern, count] of [['^no matching fixture line', 0], ['^    // match fixture', 2]] as const) {
    // match fixture
    // match fixture
    const match = new RegExp(pattern);
    assert.equal(lines.filter(line => match.test(line)).length, count);
    const address = (files: string) => `$(grep -n '${pattern}' ${files} | cut -d: -f1)`;
    assert.equal(ask(`sed -n "${address(file)},+4p" ${file}`, 'builder'), true);
    assert.equal(ask(`sed -n "/${address(file)}/p" ${file}`, 'builder'), false);
    assert.equal(ask(`sed -n "1,/label${address(file)}/p" ${file}`, 'builder'), false);
    assert.equal(ask(`sed -n "1${address(file)}p" ${file}`, 'builder'), false);
    assert.equal(ask(`sed -n "${address(file + ' second.txt')},+4p" ${file}`, 'builder'), false);
    assert.equal(ask(`sed -n "${address(file)}w output.txt" ${file}`, 'builder'), false);
  }
});
// what is not exactly that pipe stays refused (each of these has an e in the sed program or in what the guard cannot read)
const REFUSED = [
  `sed -n "$(grep -n 'x' f | cut -d: -f1)s/a/b/e" f`, `sed -n "$(grep -n 'x' f | cut -d: -f1)e" f`, `sed -n "$(grep -n 'x' f | cut -d: -f1)e $C" f`, 
  `sed -n "$(grep -n -A3 'x' f | cut -d: -f1),+4p" f`, `sed -n "$(grep -nA3 'x' f | cut -d: -f1),+4p" f`, `sed -n "$(grep -n -B2 'x' f | cut -d: -f1),+4p" f`,
  `sed -n "$(grep -n -C2 'x' f | cut -d: -f1),+4p" f`, `sed -n "$(grep -nH 'x' f | cut -d: -f1),+4p" f`, `sed -n "$(grep -nr 'x' . | cut -d: -f1),+4p" f`, `sed -n "$(grep -nR 'x' d | cut -d: -f1),+4p" f`,
  `sed -n "$(grep -nl 'x' f | cut -d: -f1),+4p" f`, `sed -n "$(grep -no 'x' f | cut -d: -f1),+4p" f`, `sed -n "$(grep -nc 'x' f | cut -d: -f1),+4p" f`, `sed -n "$(grep -nZ 'x' f | cut -d: -f1),+4p" f`,
  `sed -n "$(grep -n --after-context=3 'x' f | cut -d: -f1),+4p" f`, `sed -n "$(grep -n --null 'x' f | cut -d: -f1),+4p" f`, `sed -n "$(grep -n -e x f | cut -d: -f1),+4p" f`,
  `sed -n "$(grep -n -f pats f | cut -d: -f1),+4p" f`, `sed -n "$(grep -n -m2 'x' f | cut -d: -f1),+4p" f`,
  `sed -n "$(grep -n -- '-A3' f | cut -d: -f1),+4p" f`, `sed -n "$(grep -n '-A3' f | cut -d: -f1),+4p" f`, `sed -n "$(grep -n x -A3 | cut -d: -f1),+4p" f`, `sed -n "$(grep -n x -r | cut -d: -f1),+4p" f`,
  `sed -n "$(grep 'x' f | cut -d: -f1),+4p" f`, `sed -n "$(grep -v 'x' f | cut -d: -f1),+4p" f`, `sed -n "$(grep -n 'x' f g | cut -d: -f1),+4p" f`, `sed -n "$(grep -n 'x' *.ts | cut -d: -f1),+4p" f`,
  `sed -n "$(grep -n 'x' $F | cut -d: -f1),+4p" f`, `sed -n "$(grep -n 'x' -- f | cut -d: -f1),+4p" f`, `sed -n "$(grep -n 'x' -r | cut -d: -f1),+4p" f`, 
  `sed -n "$(grep -n x -A3 f | cut -d: -f1),+4p" f`, `sed -n "$(grep -n x f | cut -d: -f2),+4p" f`, `sed -n "$(grep -n x f | cut -d: -f1,2),+4p" f`, `sed -n "$(grep -n x f | cut -d: -f1-),+4p" f`,
  `sed -n "$(grep -n x f | cut -d, -f1),+4p" f`, `sed -n "$(grep -n x f | cut -c1-5),+4p" f`, `sed -n "$(grep -n x f | cut -d: -f1 | sh),+4p" f`, `sed -n "$(grep -n x f | cut -d: -f1 | xargs echo),+4p" f`,
  `sed -n "$(grep -n x f | cut -d: -f1 | head -1 | tr a b),+4p" f`, `sed -n "$(grep -n x f | head -1),+4p" f`, `sed -n "$(grep -n x f),+4p" f`, `sed -n "$(cat f | grep -n x | cut -d: -f1),+4p" f`,
  `sed -n "$(grep -n x f | cut -d: -f1; date),+4p" f`, `sed -n "$(grep -n x f | cut -d: -f1 && echo 1e date),+4p" f`, `sed -n "$(grep -n x f | cut -d: -f1 > o),+4p" f`, `sed -n "$(grep -n x f | cut -d: -f1 2>&1),+4p" f`,
  `sed -n "$(grep -n x f | cut -d: -f1 | head -n \`date\`),+4p" f`, `sed -n "$(grep -n x f | cut -d: -f1 | head -n $N),+4p" f`, `sed -n "$(grep -n $P f | cut -d: -f1),+4p" f`, `sed -n "$(grep -n "x" f | cut -d: -f1),+4p" f`,
  `sed -n "$(grep -n 'x' f | cut -d: -f1)$(date),+4p" f`, `sed -n "$(grep -n 'x' f | cut -d: -f1)$X" f`, `sed -n "$(grep -n 'x' f | cut -d: -f1)\`date\`" f`, `sed -n "$(grep -n 'x' .env | cut -d: -f1),+4p" f`,
  `sed -n "$(grep -n 'x' ~/.ssh/id_rsa | cut -d: -f1),+4p" f`, `sed -n "$(grep -n 'x' f | cut -d: -f1),+4p" -f s.sed f`, `sed -n "$(grep -n x 'f g' | cut -d: -f1),+4p" f`,
  `sed -n "$(grep -n 'a'b' f | cut -d: -f1),+4p" f`, `sed -n "$(grep -n 'x' f | cut -d: -f1" f`, `sed -n "$(grep -n 'x' f | cut -d: -f1))e date" f`, `sed -n "$(grep -n 'x' f | cut -d: -f1)(e date" f`,
];
test('#7407: a line number from grep -n and cut -d: -f1 is a number in a sed address, for every role', () => {
  const shut: string[] = [];
  for (const role of ROLES) for (const c of ALLOWED) if (!ask(c, role)) shut.push(`${role}: ${c}`);
  assert.deepEqual(shut, []);
});
test('#7407: any other substitution in a sed program, and anything that runs or writes, stays refused, for every role', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const c of REFUSED) if (ask(c, role)) open.push(`${role}: ${c}`);
  assert.deepEqual(open, []);
});
