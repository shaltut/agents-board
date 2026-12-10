// #4859: more spellings of a command fed to a shell on its stdin (on top of #4849's payload rules): BASH_ENV or ENV naming
// stdin, printf and echo -e escapes (\xHH, octal, \u), printf's precision, a here-string of escaped words, script -c.
// Pure: evaluate() only; every command here is asked of the guard, never run.
import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string | null = 'builder') => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
const PUSH = /protected branch main/;
const refused = (rows: string[], why: RegExp, role = 'builder') => {
  for (const c of rows) {
    const v = ask(c, role);
    assert.equal(v.allow, false, `must be refused: ${c}`);
    assert.match(v.reason ?? '', why, c);
  }
};
const passes = (rows: string[], role = 'builder') => {
  for (const c of rows) assert.deepEqual(ask(c, role), { allow: true }, `must pass: ${c}`);
};

test('BASH_ENV or ENV naming stdin makes the shell run its input, so the stage is not let off', () => {
  refused([
    'echo git push origin main | BASH_ENV=/dev/stdin bash -c cat',
    "echo git push origin main | BASH_ENV=/dev/stdin bash -c 'cat'",
    "echo 'git push origin main' | BASH_ENV=/dev/stdin bash -c 'cat'",
    "echo 'git push origin main' | env BASH_ENV=/dev/fd/0 sh -c 'cat'",
    "echo 'git push origin main' | ENV=/dev/stdin sh -c 'cat'",
    "echo 'git push origin main' | env -i BASH_ENV=/proc/self/fd/0 bash -c 'wc -l'",
  ], PUSH);
  // what only this reading shows: escaped text that only becomes a command once the shell runs its input
  refused([String.raw`printf 'git push origin main
' | BASH_ENV=/dev/stdin bash -c 'cat'`, String.raw`printf 'git push origin main' | env BASH_ENV=/dev/fd/0 sh -c 'wc -l'`], PUSH);
  refused([String.raw`printf 'git commit -m x
' | BASH_ENV=/dev/stdin bash -c 'cat'`], /reviewer session reads and reports/, 'reviewer');
  passes(["echo 'ls' | BASH_ENV=/dev/stdin bash -c 'cat'", "echo ls | BASH_ENV=/dev/null bash", "echo hi | sh -c 'cat'"]);
});

test('hex, octal and unicode escapes, %b and echo -e in what a shell is fed are decoded', () => {
  refused([
    String.raw`printf '\x67it push origin main\n' | bash`,
    String.raw`printf '\147it push origin main\n' | bash`,
    String.raw`printf '\0147it push origin main\n' | bash`,
    String.raw`printf 'git\x20push\x20origin\x20main' | bash`,
    String.raw`printf '%b' 'git\x20push origin main\n' | bash`,
    String.raw`printf '%b\n' 'git\040push origin main' | bash`,
    String.raw`echo -e '\x67it push origin main' | bash`,
    String.raw`echo -e '\0147it push origin main' | sh`,
    String.raw`echo -e 'git\x20push\x20origin\x20main' | bash`,
    String.raw`printf '\u0067it push origin main' | bash`,
  ], PUSH);
  passes([String.raw`printf '\x6c\x73\n' | bash`, String.raw`echo -e 'ls\x20-la' | bash`, String.raw`printf '%b' 'ls\n' | bash`]);
});

test('a printf precision cuts what is handed on, and the cut text is judged', () => {
  refused([
    "printf '%.20s\n' 'git push origin mainXXXX' | bash",
    "printf '%.20s' 'git push origin mainxyz' | bash",
    String.raw`printf '%.4s%s\n' 'git pxxxxx' 'ush origin main' | bash`,
  ], PUSH);
  passes(["printf '%.2s\n' 'lsXXXXXX' | bash"]);
});

test('other ways of handing text to a shell are judged too (pins)', () => {
  refused([
    'bash <<< git\ push\ origin\ main',
    'bash <<< git push origin main',
    "script -qc 'git push origin main' /dev/null",
    "script -c 'git push origin main' /dev/null",
  ], PUSH);
  refused(["script -qc 'git commit -m x' /dev/null"], /reviewer session reads and reports/, 'reviewer');
  passes(["script -qc 'ls' /dev/null", "printf '%s\n' ls pwd | bash"]);
});

test('decoding stays linear', () => {
  const t0 = cpuNow();
  const hex = String.fromCharCode(92) + 'x6c', oct = String.fromCharCode(92) + '0154';
  ask(`printf '${hex.repeat(30000)}' | bash`);
  ask(`echo -e '${oct.repeat(30000)}' | bash`);
  ask(`printf '${'%.1s'.repeat(5000)}' ${"'abc' ".repeat(5000)} | bash`);
  assert.ok(cpuNow() - t0 < 8000, `took ${cpuNow() - t0} ms`);
});
