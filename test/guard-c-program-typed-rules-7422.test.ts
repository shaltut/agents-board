// #7422: the program of a shell -c word (bash -lc '...') is a command line the shell runs, and the guard judges its commands one by one, but two rules that read a
// typed line whole never ran on it: a variable or an eval string run as code (a=$X; $a, eval "$X", a=$(date); eval "$a"), and text with a substitution piped into a
// shell (echo "$(date)" | sh, echo $(date) | bash). Typed, both are refused; inside bash -lc '...' they were allowed. Now each string of a -c program, and the
// other strings the guard finds in a line, gets the same two readings as the line itself. Stricter only: R3, R4 or R2 may review (M347). Pure: strings are only asked
// of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ROLES = ['builder', 'reviewer', 'qa', 'investigator', 'architect', 'lead'];
test('#7422: the program limit counts distinct literal bodies and refuses overflow', () => {
  const bodies = Array.from({ length: 256 }, (_, i) => `bash -c 'echo label${i}'`);
  assert.equal(ask([...bodies, bodies[0]].join('; '), 'builder'), true);
  assert.equal(ask([...bodies, "bash -c 'echo another'"].join('; '), 'builder'), false);
});
const ask = (command: string, role: string) =>
  (evaluate({ tool: 'shell', command, role, shell: 'bash', freshShell: true, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;

// the same shapes typed plain are refused today; each is also refused inside a -c program, in every quoting that hands the program on
const TYPED = ['a=$X; $a', 'a=$(date); eval "$a"', 'eval "$X"', 'echo "$(date)" | sh', 'echo $(date) | bash'];
const WRAPS: Array<(c: string) => string> = [
  (c) => `bash -lc '${c.replaceAll("'", "'\\''")}'`,
  (c) => `bash -c '${c.replaceAll("'", "'\\''")}'`,
  (c) => `sh -c '${c.replaceAll("'", "'\\''")}'`,
  (c) => `bash -lc 'cd /tmp; ${c.replaceAll("'", "'\\''")}'`,
  (c) => `bash -lc 'echo start; ${c.replaceAll("'", "'\\''")}; echo end'`,
  (c) => `bash -c 'bash -c '\\''${c.replaceAll("'", "'\\\\''\\'\\''")}'\\'''`,
];
test('#7422: a variable run as code, or text with a substitution piped to a shell, is refused inside a -c program as it is typed, for every role', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const t of TYPED) {
    if (ask(t, role)) continue; // (a role that the typed rule does not bind is not this test's)
    for (const wrap of WRAPS) { const c = wrap(t); if (ask(c, role)) open.push(`${role}: ${c}`); }
  }
  assert.deepEqual(open, []);
});

// what a -c program does with a plain variable, a literal, a pipe into a tool that is no shell, stays allowed
const ALLOWED = [
  `bash -lc 'a=1; echo $a'`, `bash -lc 'echo "$X" | grep y'`, `bash -lc 'a=$(echo x); echo "$a"'`, `bash -lc 'for f in a b; do echo "$f" | wc -c; done'`, `bash -lc 'echo ls | sh'`,
  `bash -lc 'ls | head -3'`, `bash -lc 'x=$(date); echo "$x" | cut -c1-4'`, `bash -lc 'for f in a b; do cb log 1 "$f"; done'`, `bash -lc 'a=$(cb show 1 2>&1 | head -1); echo "$a"'`,
  `bash -lc 'cd /tmp && ls'`, `bash -lc 'printf "%s\\n" a b | sort'`, `bash -lc 'J=$(cb run check --pr 8 2>&1 | tail -1); echo "$J"'`,
  `bash -lc 'echo "$(date)" | tee out.txt'`, `bash -lc 'echo $(date) | wc -c'`, `bash -c 'echo hi'`, `sh -c 'true'`,
  // the first run at f6b304b7 refused these two (test/guard-iex-scriptblock.test.ts): an eval word's string and message text are no -c program
  `s='ls'; eval "$s -la"`, `cb log 1 <<'EOF'\nthe eval $s rule\nEOF`, `bash -lc 'eval "ls -la"'`, `bash -c 'cb log 1 "the eval $s rule"'`,
  // the third and fourth runs: a double-quoted program is filled in by the outer shell first, and a laxly read sh word or a positional is no program
  `s=ls; bash -c "$s"`, `FOO=ls; bash -c "$FOO"`, `timeout 5 grep sh -c "$s" f`, `bash -c 'eval "\\"ls\\" -la $1"' x dist`,
  `bash -lc $'cat .claude/settings.json'`, // the second run (test/guard-nested-c.test.ts): PowerShell's reading of $'..' is no -c program
];
test('#7422: the other programs of a -c word stay allowed, for every role', () => {
  const shut: string[] = [];
  for (const role of ROLES) for (const c of ALLOWED) if (!ask(c, role)) shut.push(`${role}: ${c}`);
  assert.deepEqual(shut, []);
});
