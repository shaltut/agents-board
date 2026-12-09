import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

// These strings are inputs to the guard. The named callback has no implementation.
for (const freshShell of [false, true]) {
  const allows = (command: string) => evaluate({ tool: 'shell', role: 'builder', shell: 'bash', freshShell, command }).allow;

  test(`#7427: Perl replacement evaluation is refused with or without in-place editing (freshShell=${freshShell})`, () => {
    for (const command of [
      "perl -pi -e 's/(old)/uc $1/e' sample.txt",
      "perl -pe 's/(old)/$1/e' sample.txt",
      "perl -e 's/(old)/lc $1/e' sample.txt",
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
      "perl -pi -e 's/(old)/\\U$1/' sample.txt",
      "perl -pe 's/old/example/g' sample.txt",
    ]) assert.equal(allows(command), true, command);
  });

  test(`#7427: Perl variables, keys and methods named s (freshShell=${freshShell})`, () => {
    for (const program of [
      '$s = 1; print $s', 'my @s = (); print scalar @s', 'my %s = (); print scalar keys %s',
      'print $h{s}', '$item->s()', 'Foo::s()', 'print "s"', 'print "s";', 'print "s"; print "ok"',
      'my @a = (1, 2); print $#a',
    ]) assert.equal(allows(`perl -e '${program}'`), true, program);
    for (const program of [
      '$s =~ s/(old)/$1/e', 'if (1) {s/(old)/$1/e}', '$#a; s/a/system("x")/e',
      '/"/ && s/a/system(1)/e', 'm/"/; s/a/system(1)/e',
      'eval "s/a/system(1)/e"', 'my @a = (); print $#a; s/a/system(1)/e',
      'print "s"; s/a/system(1)/e', 'print "@{[ s/a/system(1)/e ]}"',
      'm/print "/; s/a/system(1)/e; m/"/', '/print "/ and s/a/system(1)/e; "',
      '# print "\ns/a/system(1)/e\n"',
    ]) {
      assert.equal(allows(`perl -e '${program}'`), false, program);
    }
    assert.equal(allows('perl -e "tr/\'/x/; s/a/system(1)/e"'), false);
  });
}
