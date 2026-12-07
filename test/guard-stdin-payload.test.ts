// #4849: a command fed to a shell on its stdin (printf '...' | bash, bash <<< '...') is judged by every rule a typed command
// gets (danger, protected push, role rules, an unplaceable redirect), not a subset; a payload the guard cannot read refuses.
// Pure: evaluate() only; every command here is asked of the guard, never run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string | null = 'builder') => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'], freshShell: true }) as { allow: boolean; kind?: string; reason?: string };
const refused = (rows: string[], role: string, why: RegExp) => {
  for (const c of rows) {
    const v = ask(c, role);
    assert.equal(v.allow, false, `${role} must be refused: ${c}`);
    assert.match(v.reason ?? '', why, c);
  }
};
const passes = (rows: string[], role = 'builder') => {
  for (const c of rows) assert.deepEqual(ask(c, role), { allow: true }, `${role} must pass: ${c}`);
};

test('a push to a protected branch handed to a shell is refused, however it is fed', () => {
  refused([
    String.raw`printf 'git push origin main\n' | bash`,
    String.raw`printf 'git push origin main\n' | sh`,
    "echo 'git push origin main' | sh",
    "bash <<< 'git push origin main'",
    String.raw`printf '%s\n' 'git push origin main' | bash`,
    String.raw`printf 'cd x\ngit push origin main\n' | bash`,
    String.raw`echo 'true' | tee /dev/null | printf 'git push origin main\n' | zsh`,
  ], 'builder', /protected branch main/);
});

test('a reviewer\'s git rules apply to what is handed to a shell', () => {
  refused([
    "bash <<< 'git commit -m x'",
    "bash <<< 'git push origin feat/x'",
    "echo 'git commit -m x' | bash",
    String.raw`printf 'git commit -m x\n' | bash`,
    String.raw`printf 'git push origin feat/x\n' | sh`,
  ], 'reviewer', /reviewer session reads and reports/);
});

test('a redirect handed to a shell whose target cannot be placed refuses, as a typed one does', () => {
  refused([
    String.raw`printf 'echo hi > "x\n' | bash`,
    `echo 'echo hi > "x' | bash`,
    `bash <<< 'echo hi > "x'`,
  ], 'builder', /cannot find where a redirect's target ends/);
});

test('a payload nested too deep to read refuses', () => {
  const nest = (n: number): string => (n === 0 ? 'git push origin main' : `echo ${JSON.stringify(nest(n - 1))} | sh`);
  assert.equal(ask(nest(1)).allow, false);
  assert.equal(ask(nest(6)).allow, false, 'deep nesting is refused, never passed');
});

test('ordinary pipes and shells that read their input as data stay allowed', () => {
  passes([
    'echo ls | bash',
    "echo hi | cat",
    "git log | bash -c 'cat'",
    "echo x | sh -c 'wc -l'",
    "printf '%s\n' a b | xargs -n1 echo",
    'echo hi | tee out.txt',
    "cat notes.txt | grep git",
    "bash <<< 'ls -la'",
    String.raw`printf 'ls\npwd\n' | bash`,
    "echo 'git status' | bash",
  ]);
  passes(["echo 'git status' | bash", "bash <<< 'git log --oneline'", "printf 'git diff' | sh"], 'reviewer');
});

test('the payload walk stays linear on a long pipeline and a long payload', () => {
  const t0 = Date.now();
  ask(`${"echo 'ls' | ".repeat(2000)}bash`);
  ask(`printf '${'ls\n'.repeat(20000)}' | bash`);
  ask(`bash <<< '${'ls; '.repeat(20000)}'`);
  assert.ok(Date.now() - t0 < 8000, `took ${Date.now() - t0} ms`);
});

// PR 364 review: a payload is passed on the way bash passes it (single quotes verbatim; in double quotes only \$, a backtick,
// \", \ and a newline lose their backslash), and a printf * takes its number from the next argument
const SQ = String.fromCharCode(39), BSL = String.fromCharCode(92);
test('a payload with an escaped quote is paired the way bash pairs it', () => {
  refused([
    `bash <<< "echo ${BSL}'; git commit -m x; echo ${BSL}'"`,
    `sh <<< "echo ${BSL}'; git commit -m x; echo ${BSL}'"`,
    `source /dev/stdin <<< "echo ${BSL}'; git commit -m x; echo ${BSL}'"`,
  ], 'reviewer', /reviewer session reads and reports/);
  refused([
    `bash <<< ${SQ}echo ${BSL}${SQ}${SQ}; gh pr merge 5; echo ${BSL}${SQ}${SQ}${SQ}`,
    `sh <<< ${SQ}echo ${BSL}${SQ}${SQ}; gh pr merge 5; echo ${BSL}${SQ}${SQ}${SQ}`,
    `source /dev/stdin <<< ${SQ}echo ${BSL}${SQ}${SQ}; gh pr merge 5; echo ${BSL}${SQ}${SQ}${SQ}`,
  ], 'builder', /./);
  // ordinary quoting nested one level after another: every depth refuses (deep ones as too deep)
  const wrap = (p: string) => `bash <<< ${SQ}${p.replaceAll(SQ, `${SQ}${BSL}${SQ}${SQ}`)}${SQ}`;
  let p = 'gh pr merge 5';
  for (let depth = 1; depth <= 6; depth++) {
    p = wrap(p);
    assert.equal(ask(p).allow, false, `depth ${depth}: ${p}`);
  }
  passes([`bash <<< "echo ${BSL}'hi${BSL}'"`, `bash <<< ${SQ}echo ${BSL}${SQ}`, `bash <<< "echo ${BSL}$HOME"`]);
});

test('a printf star takes its number from the next argument; one that cannot be read refuses', () => {
  refused([
    "printf '%.*s' 20 'git push origin mainzz' | bash",
    "printf '%*.*s' 0 20 'git push origin mainzz' | bash",
    "printf '%.*s\n' 20 'git push origin mainzz' | bash",
    "printf '%.*s' $N 'git push origin main' | bash",
    "printf '%.*s' x 'git push origin main' | bash",
  ], 'builder', /./);
  passes(["printf '%.*s' 2 'lsXXXX' | bash", "printf '%*s' 5 ls | bash"]);
});

// PR 364 round two: source or . of the input device in any spelling, or of a substitution, reads its input as commands
test('source and . of the stdin device are a shell reading its input, however they are spelled', () => {
  const rows = [
    'source /dev/stdin', 'source -- /dev/stdin', '. /dev/stdin', 'source /dev/fd/0', 'source /proc/self/fd/0', 'source /proc/$BASHPID/fd/0',
    'source /dev//stdin', 'source /dev/./stdin', `source /dev/std${BSL}in`, `${BSL}source /dev/stdin`, `s${BSL}ource /dev/stdin`, 'source "/dev/stdin"', '"source" /dev/stdin',
    "'source' '/dev/stdin'", 'source /dev/../dev/stdin', 'builtin source /dev/stdin', 'command . /dev/stdin', 'source <(cat)', 'source $F',
  ];
  for (const r of rows) {
    refused([`echo 'gh pr merge 5' | ${r}`], 'builder', /./);
    refused([`${r} <<< 'gh pr merge 5'`], 'builder', /./);
  }
  refused([`printf 'git commit -m x${BSL}n' | source /dev/stdin`], 'reviewer', /reviewer session reads and reports/);
  passes(["echo hi | source ./env.sh", "cat x | grep . /dev/null", "echo ls | source ./a.sh", 'ls . /dev/null', 'echo "source /dev/stdin" | grep source']);
});

// PR 364 round three: a long printf fed to a shell is worked out once (printf decodes its own format, so the plain reading adds
// only a second full-size copy), and a redirect before source's path is skipped
test('a printf with 100,000 arguments into sh costs at most about twice the same printf typed alone', () => {
  const args = 'x '.repeat(100000);
  const best = (c: string) => { let b = Infinity; for (let i = 0; i < 3; i++) { const t = process.hrtime.bigint(); ask(c); b = Math.min(b, Number(process.hrtime.bigint() - t) / 1e6); } return b; };
  const alone = best(`printf '%s${BSL}n' ${args}`), piped = best(`printf '%s${BSL}n' ${args}| sh`);
  assert.ok(piped < 3 * alone + 300, `${Math.round(piped)} ms piped, ${Math.round(alone)} ms alone`);
});

test('a redirect before the path of source or . is skipped', () => {
  refused(["echo 'gh pr merge 5' | source 0<&0 /dev/stdin", "echo 'gh pr merge 5' | source 2>/dev/null /dev/stdin", "echo 'gh pr merge 5' | . 2>/dev/null /dev/stdin", "echo 'gh pr merge 5' | source 2> /dev/null /dev/stdin"], 'builder', /./);
  passes(['echo ls | source 2>/dev/null ./env.sh']);
});

// PR 364 round four: a repeated line is judged once only when the lines are independent of each other
test('a long payload whose lines are joined by a pipe, a continuation, && or || or an open quote is judged whole', () => {
  const merge = "echo 'gh pr merge 5'";
  const shapes = (n: number) => {
    const pad = 'true\n'.repeat(n);
    return [`${pad}${merge} |\ncat\n${pad}${merge} |\nbash`, `${pad}${merge} ${BSL}\n| bash\n${pad}`];
  };
  for (const n of [3, 6000]) {
    for (const payload of shapes(n)) {
      // as the text of a here-string (double quotes keep its line ends) and as the lines of one printf
      const asHere = `bash <<< "${payload.replaceAll(BSL, BSL + BSL).replaceAll('"', BSL + '"')}"`;
      const asPrintf = `printf '%s\\n' ${payload.split('\n').map((l) => `"${l.replaceAll(BSL, BSL + BSL).replaceAll('"', BSL + '"')}"`).join(' ')} | bash`;
      refused([asHere, asPrintf], 'builder', /./);
    }
  }
});

// PR 364 round six: bash goes on with a pipe after a comment, so a payload with any # is judged whole
test('a long payload with a comment after a pipe is judged whole', () => {
  const merge = "echo 'gh pr merge 5'";
  const shapes = (n: number) => {
    const pad = 'true\n'.repeat(n);
    return [
      `${pad}${merge} | # x\ncat\n${pad}${merge} | # x\nbash`, `${pad}${merge} |\t#x\nbash\n${pad}`, `${pad}${merge} |& # x\nbash`, `${pad}${merge} |\n# a comment line\nbash\n${pad}`,
      `${pad}${merge} |\n\nbash\n${pad}`, `${pad}${merge} | # x\n\n# y\nbash`,
    ];
  };
  for (const n of [3, 4000, 7000]) {
    for (const payload of shapes(n)) {
      const asHere = `bash <<< "${payload.replaceAll(BSL, BSL + BSL).replaceAll('"', BSL + '"')}"`;
      const asPrintf = `printf '%s\\n' ${payload.split('\n').map((l) => `"${l.replaceAll(BSL, BSL + BSL).replaceAll('"', BSL + '"')}"`).join(' ')} | bash`;
      refused([asHere, asPrintf], 'builder', /./);
    }
  }
});

// PR 364 round seven: a printf with a # argument is judged whole, and a command with no pipe or here-string is not stripped for it
test('a printf with one # argument and 50,000 arguments into sh costs under three times the same printf alone', () => {
  const args = 'x '.repeat(50000);
  const best = (c: string) => { let b = Infinity; for (let i = 0; i < 3; i++) { const t = process.hrtime.bigint(); ask(c); b = Math.min(b, Number(process.hrtime.bigint() - t) / 1e6); } return b; };
  const alone = best(`printf '%s${BSL}n' '#' ${args}`), piped = best(`printf '%s${BSL}n' '#' ${args}| sh`);
  assert.ok(piped < 3 * alone + 300, `${Math.round(piped)} ms piped, ${Math.round(alone)} ms alone`);
});

test('a command with no pipe, here-string or process substitution costs what it did before (no strip for the payload judge)', () => {
  const best = (c: string) => { let b = Infinity; for (let i = 0; i < 3; i++) { const t = process.hrtime.bigint(); ask(c); b = Math.min(b, Number(process.hrtime.bigint() - t) / 1e6); } return b; };
  const long = `echo ${BSL.repeat(400000)}x`, withPipe = `${long} | cat`;
  assert.ok(best(long) < 2500, `${Math.round(best(long))} ms`);
  assert.ok(best(withPipe) < 8000, `${Math.round(best(withPipe))} ms with a pipe`);
});
