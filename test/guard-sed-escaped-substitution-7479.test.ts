// #7479: inside double quotes \\ is one backslash, and a $( ), ${ }, $name or backtick after it still expands. A sed program such as
// "s/a/\\$(cat p)/" is filled in by the shell: if p holds x/e; s/y/ the program becomes s/a/\x/e; s/y// and the e flag runs each
// matching line as a shell command. A dollar is escaped only after an odd run of backslashes. Pure: evaluate() only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

const allowed = (command: string, freshShell = false) =>
  evaluate({ tool: 'shell', command, shell: 'bash', role: 'builder', ...(freshShell ? { freshShell: true } : {}) }).allow;

test('#7479: a sed program with an expansion behind an even run of backslashes is refused, as the same program without them is', () => {
  for (const fresh of [false, true]) {
    for (const command of [
      'sed "s/a/\\\\$(cat p)/" f.txt',
      'sed -n "\\\\$(cat p)p" f.txt',
      'sed "s/a/\\\\`cat p`/" f.txt',
      'sed "s/a/\\\\${x}/" f.txt',
      'sed -e "s/a/\\\\\\\\$(cat p)/" f.txt', // four backslashes: two, and the $( ) still runs
      'sed "s/a/$(cat p)/e" f.txt',           // the control: the e flag in plain sight
    ]) assert.equal(allowed(command, fresh), false, `${fresh ? 'fresh' : 'kept'}: ${command}`);
  }
});

test('#7479: an escaped dollar (an odd run of backslashes) stays text, and a single-quoted program stays literal', () => {
  for (const fresh of [false, true]) {
    for (const command of [
      'sed "s/a/\\$HOME/" f.txt',            // \$: a dollar sign, nothing expands
      'sed "s/a/\\\\\\$(cat p)/" f.txt',     // \\\$: a backslash and an escaped dollar
      "sed 's/a/\\\\$(cat p)/' f.txt",       // single quotes: all text
      'sed -n "1,5p" f.txt',
    ]) assert.equal(allowed(command, fresh), true, `${fresh ? 'fresh' : 'kept'}: ${command}`);
  }
});
