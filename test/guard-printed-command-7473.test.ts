import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

const allowed = (command: string) => evaluate({ tool: 'shell', role: 'builder', shell: 'bash', freshShell: true, command }).allow;

test('#7473: a command printed from two bound words gets the ordinary role check', () => {
  const bindings = "a=gh; b='pr merge 5'; ";
  for (const command of ['$a $b', '$(echo "$a $b")', '`echo "$a $b"`']) {
    assert.equal(allowed(bindings + command), false, command);
  }
});

test('#7473: literal paths, ordinary commands and printed data stay allowed', () => {
  for (const command of [
    '$(echo /bin/date)', '`echo /bin/date`',
    'a=ls; b=-l; $(echo "$a $b")',
    'tool=ls; option="-l"; `echo "${tool} ${option}"`',
    'a=ls; b=-l; echo "$(echo "$a $b")"',
  ]) assert.equal(allowed(command), true, command);
});

test('#7473: a changed field separator leaves printed command words unresolved', () => {
  assert.equal(allowed('IFS=/; $(echo /bin/date)'), false);
});

test('#7473: a report passed through head is still written before a later shell reads it', () => {
  const report = 'a=echo; b=status; echo "$a $b"';
  for (const command of [
    report + ' | head -1 > report.sh; sh report.sh',
    report + ' | head > report.sh && source report.sh',
  ]) {
    const result = evaluate({ tool: 'shell', role: 'builder', shell: 'bash', freshShell: true, command });
    assert.equal(result.allow, false);
    assert.match(result.reason, /written and run/);
  }
  assert.equal(allowed(report + ' | head > report.txt; cat report.txt'), true);
});

test('#7473: make reads a default build file written earlier in the command', () => {
  const setup = "target='all:'; recipe='; echo ready'; ";
  for (const writer of ['echo "$target $recipe"', 'printf "%s %s" "$target" "$recipe"']) {
    for (const file of ['Makefile', 'makefile', 'GNUmakefile']) {
      assert.equal(allowed(setup + writer + ' > ' + file + ' && make all'), false);
    }
    assert.equal(allowed(setup + writer + ' > Makefile; make'), false);
    assert.equal(allowed(setup + writer + ' > Makefile; cat Makefile'), true);
  }
  assert.equal(allowed('echo ready > report.txt; make'), true);
  assert.equal(allowed('echo ready > Makefile; make -f other.mk'), true);
  assert.equal(allowed('echo ready > fixtures/Makefile; make'), true);
  assert.equal(allowed('echo ready > ./Makefile; make'), false);
  for (const name of ['make', 'gmake']) {
    assert.equal(allowed('echo ready > ' + name + '; ./' + name), false);
  }
});
