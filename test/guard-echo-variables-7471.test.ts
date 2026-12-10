// #7471: `echo "$a $b"; node -e 1` was refused in bash: the line names a script language, so the script-string reader took the quoted argument of the
// shell's own echo for a string a script hands to a shell, and judged it alone as two variables ("the command and its first argument are both filled in").
// An echo at the start of a statement is the shell's, not the interpreter's: its quoted argument that holds only variables (and name=$var labels)
// is data, no payload. Anything else in the argument (a plain word, a substitution, a backtick) is read as before, and the same string inside a script's own
// code stays a string it hands to a shell. Loosening: the one shape, for Ahmed's standing yes on reviewed false-block fixes (Q4326). Written before the code: red on main. Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';
import { runTimingRow } from './guard-timing.ts';

const ROLES = ['builder', 'reviewer', 'qa', 'investigator', 'architect', 'lead'];
const ask = (command: string, role: string, shell: string | undefined = 'bash') =>
  (evaluate({ tool: 'shell', command, role, shell, freshShell: true, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;

const ALLOWED = [
  // the card
  'echo "$a $b"; node -e 1', 'echo "$a $b"; python3 -c 1', 'echo "$a $b"; perl -e 1', 'echo "$a $b"; ruby -e 1', 'echo "$a $b"; deno eval 1', 'echo "${a} ${b}"; node -e 1',
  'echo "$a $b" && node -e 1', 'echo "$a $b"\nnode -e 1', 'echo -n "$a $b"; node -e 1',
  // the real command: an id, a label and the exit status
  'for h in 1 2; do git merge-file x y z; echo "$h conflicts=$?"; done; node -e 1', 'echo "$h conflicts=$?"; node -e 1',
  // one variable, or no interpreter: allowed before
  'echo "$a"; node -e 1', 'echo "$a $b"', 'echo "$a $b" > out.txt',
];
const REFUSED = [
  // the same two variables as a string the script's own code hands to a shell
  `node -e 'require("child_process").execSync("$a $b")'`, `python3 -c 'import os; os.system("$a $b")'`, `perl -e 'system("$a $b")'`, `ruby -e 'system("$a $b")'`,
  // the same two variables as an argument of the program, not of an echo
  'node -e 1 "$a $b"',
  // R2 on 8c844d83: a pipe into an interpreter feeds it the string; an echo inside a command substitution prints the command
  'echo "$a $b" | python3 -c 1', 'echo "$a $b" | node -e 1', 'echo "$a $b" | python3 x.py', 'echo "$a $b" | perl -e 1', 'echo "$a $b" | cat | python3 -c 1', 'echo "$a $b" | cat; node -e 1 | python3 -c 1', `echo "$a $b"${' '.repeat(20)}| python3 -c 1`, `echo "$a $b" | grep 'x;y' | python3 -c 1`, `echo "$a $b" | grep 'x)y' | python3 -c 1`, `echo "$a $b" | grep 'x&y' | python3 -c 1`, 'echo "$a $b" | cat <(true) | python3 -c 1', 'echo "$a $b" | tee >(true) | python3 -c 1', 'echo "$a $b" |& python3 -c 1', `echo "$a $b" | cat ${'x '.repeat(130)}| python3 -c 1`, `echo "$a $b" | grep ${'x '.repeat(130)}| node -e 1`, `echo "$a $b" | tee ${'x '.repeat(130)}| perl -e 1`, 'echo "$a $b" | tee x | node -e 1', 'echo "$a $b" | sort --compress-program=sh | python3 -c 1', 'echo "$a $b" | sort | node -e 1', '$(echo "$a $b"); node -e 1', '$(true; echo "$a $b"); node -e 1',
];

test('#7471: the quoted variables of a shell echo are data beside an interpreter call, for every role (bash)', () => {
  const shut: string[] = [];
  for (const role of ROLES) for (const c of ALLOWED) if (!ask(c, role)) shut.push(`${role}: ${JSON.stringify(c)}`);
  assert.deepEqual(shut, []);
});

test('#7471: a string a script hands to a shell stays refused, for every role (bash)', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const c of REFUSED) if (ask(c, role)) open.push(`${role}: ${JSON.stringify(c)}`);
  assert.deepEqual(open, []);
});

test('#7471: the start of the echo lookbehind must be a command boundary', () => {
  const suffix = 'echo' + ' '.repeat(20) + '"$a $b"';
  assert.equal(ask('node -e 1 ' + suffix, 'builder'), false);
  assert.equal(ask(suffix + '; node -e 1', 'builder'), true);
});

test('#7471: repeated echo statements have bounded growth', () => {
  const line = (n: number) => 'echo "$a $b"; '.repeat(n) + 'node -e 1';
  runTimingRow({ kind: 'shell', name: 'repeated echo statements', full: line(2048), quarter: line(512), branch: 'main', base: 1000, freshBash: true });
});

test('#7471: a group or a continued argument is not an independent Bash echo', () => {
  for (const command of [
    '( echo "$a $b" ) | python3 -c 1',
    '( echo "$a $b" ) > report.sh; sh report.sh; node -e 1',
    'node -e 1 ' + '\\' + '\n' + 'echo "$a $b"',
  ]) assert.equal(ask(command, 'builder'), false, command);
});

test('#7471: only an explicitly identified Bash command gets the echo exception', () => {
  for (const shell of ['powershell', undefined]) {
    const result = evaluate({ tool: 'shell', command: 'echo "$a $b"; node -e 1', role: 'builder', shell, freshShell: true });
    assert.equal(result.allow, false, String(shell));
  }
});

test('#7471: shell freshness and identity belong to the outer invocation only', () => {
  const command = 'echo "$a $b"; node -e 1';
  for (const freshShell of [false, undefined]) {
    assert.equal(evaluate({ tool: 'shell', command, role: 'builder', shell: 'bash', freshShell }).allow, false);
  }
  assert.equal(ask("sh <<'EOF'\n" + command + '\nEOF', 'builder'), false);
  assert.equal(ask(command, 'builder'), true);
});
