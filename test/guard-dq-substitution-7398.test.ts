// #7398: a $( ) or backtick substitution inside a double-quoted string runs, but the guard dropped the string as prose where it is a message
// (cb log, cb tell, echo) and never read the commands in it: cb log 1 "n $(bash < note.md) files" ran a shell on a file the guard never saw.
// The commands in such a substitution are judged as typed, also inside the program of bash -c. A plain file read there (wc -l < f) is no
// shell on a file and stays allowed. Rows asked of evaluate() only (nothing is run): the reader hands back a note text that would be
// refused if it were read as a script.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const N = '/tmp/x/note.md';
const ask = (command: string, role = 'builder', text = 'unset CB_ROLE\n') =>
  evaluate({ tool: 'shell', command, shell: 'bash', psTool: false, role, protectedBranches: ['main'], cwd: '/data/w/b', readScript: (f: string) => (String(f) === N ? text : null), hosts: [] } as never) as { allow: boolean; reason?: string };

const REFUSED = [
  `cb log 1 "n $(bash < ${N}) files"`,
  `echo "n $(bash < ${N}) files"`,
  `cb tell A@h "n $(sh -s < ${N}) files"`,
  `cb log 1 "n \`bash < ${N}\` files"`,
  `echo "x $(bash ${N})"`,
  `echo "x $(source ${N})"`,
  `echo "a $(echo b) c $(bash < ${N})"`,
  `echo "$(echo "$(bash < ${N})")"`,
  `bash -lc 'echo "n $(bash < ${N}) files"'`,
  `bash -lc 'cb log 1 "n $(bash < ${N}) files"'`,
  `bash -c "cb log 1 \\"n \\$(bash < ${N}) files\\""`,
  `x="$(bash < ${N})"`,
];
test('a shell that reads a file inside a $( ) or backticks in a double-quoted string has the file judged', () => {
  for (const c of REFUSED) for (const role of ['builder', 'reviewer']) {
    const r = ask(c, role);
    assert.ok(!r.allow && /note\.md|CB_ROLE/.test(String(r.reason)), `${role}: ${c} -> ${r.allow ? 'allowed' : r.reason}`);
  }
});

const ALLOWED = [
  `cb log 1 "n $(wc -l < ${N}) files"`,
  `echo "n $(cat < ${N}) files"`,
  `cb log 1 "n $(wc -l < ${N}) files and $(date)"`,
  `bash -lc 'cb log 1 "n $(wc -l < ${N}) files"'`,
  `bash -lc 'S=/tmp/s; cb log 1 "n $(wc -l < $S/ids.txt) files"'`,
  `cb log 1 'n $(bash < ${N}) files'`, // single quotes: the text is literal
  `echo '$(bash < ${N})'`,
  `cb log 1 "text \\$(bash < ${N}) is escaped"`, // an escaped $: literal
  `cb log 1 "a (b) < c"`,
  `cb log 1 "n $(echo hi) files"`,
  `echo "$(date +%F)"`,
  // a quoted heredoc body is literal text, whatever it holds: a plan or a note that quotes a command
  `cat > /tmp/x/p.md <<'EOF'\nuse "$(bash < ${N})" and \`bash < ${N}\` here\nEOF`,
  `cat <<'EOF' | cb log 1 -\nthe row "$(sh -s < ${N})" is refused\nEOF`,
];
test('a plain read, a literal text and a substitution that holds no shell on a file stay allowed', () => {
  for (const c of ALLOWED) for (const role of ['builder', 'reviewer', 'lead']) {
    const r = ask(c, role);
    assert.ok(r.allow, `${role}: ${c} -> ${r.reason}`);
  }
});

test('the same shapes with a plain note are judged the same: the file is read, then found harmless', () => {
  for (const c of REFUSED) assert.ok(ask(c, 'builder', 'just words\n').allow, c);
});
