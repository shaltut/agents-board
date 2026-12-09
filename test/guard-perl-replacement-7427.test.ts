import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

// These strings are inputs to the guard. The named callback has no implementation.
for (const freshShell of [false, true]) {
  const allows = (command: string) => evaluate({ tool: 'shell', role: 'builder', shell: 'bash', freshShell, command }).allow;

  test(`#7427: evaluated Perl replacements cannot invoke an unknown callback (freshShell=${freshShell})`, () => {
    for (const command of [
      "perl -pi -e 's/old/fixture_callback()/e' sample.txt",
      "perl -pi -e 's#old#fixture_callback()#ge' sample.txt",
      "perl -pi -e 's/old/${\\ fixture_callback()}/' sample.txt",
      "perl -pi -e 's/old/${ fixture_callback() }/' sample.txt",
    ]) assert.equal(allows(command), false, command);
  });

  test(`#7427: literal Perl replacements can contain the letter e (freshShell=${freshShell})`, () => {
    for (const command of [
      "perl -pi -e 's/old/example/g' sample.txt",
      "perl -pi -e 's#old#example/e#g' sample.txt",
      "perl -pi -e 's/(old)/uc $1/e' sample.txt",
    ]) assert.equal(allows(command), true, command);
  });
}
