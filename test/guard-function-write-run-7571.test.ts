// #7571: a command that writes a file and runs it in the same command is refused (#4852: the guard reads a script before the command runs, so
// it cannot see this one's text). The check split the command into statements and read the first word of each, so a statement that opens a
// function body, a brace group or a subshell (f() { echo "$1" > x.sh) had the function name as its first word and its write was never seen:
//   f() { echo "$1" > x.sh; bash x.sh; }; f "gh pr merge 5"
// ran anything the seat could not run typed. The group openers are taken off a statement before it is read, so the write inside a body counts as
// a write, as it does at the top level (a body that writes a file the command runs is refused whether or not the function is called).
// Pure: each string is only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ROLES = ['builder', 'reviewer', 'qa', 'lead'];
const ask = (command: string, role: string) => evaluate({
  tool: 'shell', shell: 'bash', freshShell: true, role, command, protectedBranches: ['main'], cwd: '/data/w/b', hosts: [],
} as never) as { allow: boolean; reason?: string };
const misjudged = (rows: string[], want: boolean) => rows.flatMap((c) => ROLES.map((r) => ({ c, r, ok: ask(c, r).allow }))).filter((v) => v.ok !== want).map((v) => `${v.r}: ${v.c.slice(0, 90)}`);

const refused = [
  // the card's three shapes, and the argument and the called function in other forms
  `f() { echo "$1" > x.sh; bash x.sh; }; f "gh pr merge 5"`, `f() { echo "$1" > x.sh; . ./x.sh; }; f "gh pr merge 5"`, `f() { printf '%s\\n' "$1" > x.sh; sh x.sh; }; f "gh pr merge 5"`,
  `function f { echo "$1" > x.sh; bash x.sh; }; f "gh pr merge 5"`, `function f() { echo "$1" > x.sh; bash x.sh; }; f "gh pr merge 5"`,
  `c="gh pr merge 5"; f() { echo "$1" > x.sh; bash x.sh; }; f "$c"`, `f() { echo "$1" > x.sh; bash x.sh; }; f "echo hi"; f "gh pr merge 5"`,
  `f() { echo "$1" | tee x.sh; bash x.sh; }; f "gh pr merge 5"`,
  `f() { echo "$@" >> x.sh; bash x.sh; }; f gh pr merge 5`,
  // written in the body, run outside it (before or after the call)
  `f() { echo "$1" > x.sh; }; f 'gh pr merge 5'; bash x.sh`, `f() { echo "$1" > x.sh; }; bash x.sh; f 'gh pr merge 5'`,
  // an unquoted heredoc is expanded by the shell: in a function its $1 or $@ is the call's argument (R2: the same card)
  `f() { cat > x.sh <<EOF\n$1\nEOF\nbash x.sh; }; f "gh pr merge 5"`, `f() { cat > x.sh <<EOF\n$@\nEOF\nbash x.sh; }; f gh pr merge 5`,
  `f() { cat > x.sh <<EOF\necho hi; \${1}\nEOF\nsh x.sh; }; f "gh pr merge 5"`, `f() {\n cat > x.sh <<EOF\n$*\nEOF\n bash x.sh\n}\nf gh pr merge 5`,
  `function f { cat > x.sh <<-EOF\n\t$1\nEOF\nbash x.sh; }; f "gh pr merge 5"`, `f() { cat > x.sh <<EOF\n$1\nEOF\n}; f "gh pr merge 5"; bash x.sh`,
  // R4 #2588: an escaped backslash does not escape the dollar after it (an even run of backslashes), an odd run does
  `f() { cat > x.sh <<EOF\n\\\\$1\nEOF\nbash x.sh; }; f "gh pr merge 5"`, `f() { cat > x.sh <<EOF\n\\\\\\\\$@\nEOF\nbash x.sh; }; f gh pr merge 5`,
  // a brace group and a subshell are the same
  `{ echo "$1" > x.sh; bash x.sh; }`, `( echo "$1" > x.sh; bash x.sh )`, `{ echo 'gh pr merge 5' > x.sh; }; bash x.sh`,
  // a nested group, a function in a function
  `g() { f() { echo "$1" > x.sh; bash x.sh; }; f "$1"; }; g "gh pr merge 5"`, `f() { { echo "$1" > x.sh; } && bash x.sh; }; f "gh pr merge 5"`,
  // the same at the top level, as before
  `echo "gh pr merge 5" > x.sh; bash x.sh`, `echo 'echo hi' > x.sh; bash x.sh`,
  // a function that writes a fixed literal file and runs it: refused as the top level is (the check does not read the text)
  `f() { echo 'echo hi' > x.sh; bash x.sh; }; f`,
];

const allowed = [
  // nothing runs what the body writes
  `f() { echo "$1" > out.txt; cat out.txt; }; f "gh pr merge 5"`, `f() { echo "$1" > out.log; }; f "gh pr merge 5"; cat out.log`, `{ echo "$1" > notes.txt; }`, `( echo "$1" > notes.txt )`,
  // a function that only runs a file that was there, a function that is not called and writes no file that runs, a body with no write
  `f() { bash x.sh; }; f`, `f() { echo "$1"; }; f "gh pr merge 5"`, `f() { git status; ls; }; f`, `f() { cd "$1" && ls; }; f /tmp`,
  // a redirect of the run itself is not a write of the script
  `f() { bash x.sh > out.log; }; f`, `f() { bash x.sh 2>&1 | head -3; }; f`,
  // a quoted heredoc is not expanded: its $1 stays text, as at the top level; an unquoted one with nothing to expand; nothing runs the file
  `f() { cat > x.sh <<'EOF'\n$1\nEOF\nbash x.sh; }; f "gh pr merge 5"`, `f() { cat > x.sh <<"EOF"\n$@\nEOF\nbash x.sh; }; f`,
  `f() { cat > x.sh <<EOF\necho hi\nEOF\ncat x.sh; }; f`, `f() { cat > out.txt <<EOF\n$1\nEOF\ncat out.txt; }; f "gh pr merge 5"`,
  // the dollar escaped by an odd run of backslashes is text, in the heredoc as at the top level
  `f() { cat > x.sh <<EOF\n\\$1\nEOF\nbash x.sh; }; f "gh pr merge 5"`, `f() { cat > x.sh <<EOF\n\\\\\\$1\nEOF\nbash x.sh; }; f 'gh pr merge 5'`,
  // the group words in other places
  `echo "f() { echo hi > x.sh; bash x.sh; }"`, `f() { :; }; f`, `x=$(echo hi); echo "$x"`,
];

test('#7571: a function body, brace group or subshell that writes a file the command runs is refused, as at the top level', () => {
  assert.deepEqual(misjudged(refused, false), []);
});

test('#7571: a body that writes no file the command runs, or only runs one that was there, stays allowed', () => {
  assert.deepEqual(misjudged(allowed, true), []);
});

test('#7571: a long run of function definitions is judged in linear time', () => {
  const many = Array.from({ length: 3000 }, (_, i) => `f${i}() { echo "$1" > o${i}.txt; }`).join('\n');
  const t = Date.now();
  ask(`${many}\nf1 a`, 'builder');
  assert.ok(Date.now() - t < 5000, `took ${Date.now() - t} ms`);
});

test('#7571: many heredocs that write the file the command runs and expand $1 are judged in linear time, to the decision the rule gives', () => {
  // R4 #2594: every body qualifies (same file, run once, $1 in the body), so the command-wide function check is reached once per body
  const many = (n: number, body: string) => Array.from({ length: n }, () => `cat > x.sh <<EOF\n${body}\nEOF`).join('\n');
  for (const [label, text, allow] of [
    ['no function', `${many(1500, '$1')}\nbash x.sh`, true], // no function: $1 is empty at the top level, as for one heredoc
    ['function defined last', `${many(1500, '$1')}\nbash x.sh\nf() { :; }`, false],
    ['backslash runs', `${many(40, `${'\\\\'.repeat(2000)}$1`)}\nbash x.sh`, true], // an even run leaves the dollar live, with no function it still passes
  ] as const) {
    const t = Date.now();
    const v = ask(text, 'builder');
    assert.equal(v.allow, allow, `${label}: ${v.reason}`);
    assert.ok(Date.now() - t < 5000, `${label}: took ${Date.now() - t} ms`);
  }
});

test('#7571: the whole-command function-definition scan runs a constant number of times however many heredoc bodies qualify', () => {
  // R4 #2596: a time bound cannot tell a memoized scan from a repeated one (the scan is cheap), so the scans are counted
  const scans = (k: number) => {
    const text = `${Array.from({ length: k }, () => 'cat > x.sh <<EOF\n$1\nEOF').join('\n')}\nbash x.sh`;
    const test = RegExp.prototype.test;
    let n = 0;
    RegExp.prototype.test = function (this: RegExp, s: string) { if (this.source.includes('hash\\s+-p')) n++; return test.call(this, s); };
    try {
      assert.equal(ask(text, 'builder').allow, true); // no function defined: allowed, as for one such heredoc
    } finally {
      RegExp.prototype.test = test;
    }
    return n;
  };
  const few = scans(5), many = scans(50);
  assert.ok(few >= 1, 'the scan was never reached: the fixture no longer qualifies');
  assert.equal(many, few, `scans grew with the bodies: ${few} for 5, ${many} for 50`);
});
