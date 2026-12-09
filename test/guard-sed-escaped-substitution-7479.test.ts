// #7479: inside double quotes \\ is one backslash, and a $( ), ${ }, $name or backtick after it still expands. A sed program such as
// "s/a/\\$(cat p)/" is filled in by the shell: if p holds x/e; s/y/ the program becomes s/a/\x/e; s/y// and the e flag runs each
// matching line as a shell command. A dollar is escaped only after an odd run of backslashes. Typed, and as the text of a script
// the guard reads (bash x.sh). Pure: every string is only asked of the guard, none is run.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, o: { fresh?: boolean; script?: string } = {}) => (evaluate({ tool: 'shell', command, shell: 'bash', role: 'builder',
  ...(o.fresh ? { freshShell: true } : {}), ...(o.script === undefined ? {} : { readScript: () => `${o.script}\n` }) } as never) as { allow: boolean }).allow;
/** The verdict of each row typed (kept and fresh shell) and as a script's text, by name: what differs from want. */
const wrong = (rows: string[], want: boolean) => {
  const out: string[] = [];
  for (const row of rows) {
    if (ask(row) !== want) out.push(`typed: ${row}`);
    if (ask(row, { fresh: true }) !== want) out.push(`typed, fresh shell: ${row}`);
    if (ask('bash x.sh', { script: row }) !== want) out.push(`script: ${row}`);
  }
  return out;
};

test('#7479: a sed program with an expansion behind an even run of backslashes is refused, as the same program without them is', () => {
  assert.deepEqual(wrong([
    'sed "s/a/\\\\$(cat p)/" f.txt',
    'sed -n "\\\\$(cat p)p" f.txt',
    'sed "s/a/\\\\`cat p`/" f.txt',
    'sed "s/a/\\\\${x}/" f.txt',
    'sed -e "s/a/\\\\\\\\$(cat p)/" f.txt', // four backslashes: two, and the $( ) still runs
    'sed "s/a/$(cat p)/e" f.txt',           // the control: the e flag in plain sight
  ], false), []);
});

test('#7479: an escaped dollar (an odd run of backslashes) stays text, and a single-quoted program stays literal', () => {
  assert.deepEqual(wrong([
    'sed "s/a/\\$HOME/" f.txt',            // \$: a dollar sign, nothing expands
    'sed "s/a/\\$(cat p)/" f.txt',         // \$( : text
    'sed "s/a/\\\\\\$(cat p)/" f.txt',     // \\\$( : a backslash, then an escaped dollar
    "sed 's/a/\\\\$(cat p)/' f.txt",       // single quotes: all text
    'sed -n "1,5p" f.txt',
  ], true), []);
});
