// #7390: a redirect inside the quoted program of bash -c belongs to the commands in it, not to the shell that runs the program: with -c the
// shell takes its program from the argument. The guard read every `< file` in the segment as the standard input of the shell, so
// bash -lc 'cb log 7 - < note.md' judged note.md as a script (and an angle-bracketed word in a quoted message did the same). A redirect
// behind the quotes still is the input of the whole program, and a shell inside the program that reads a file is still judged.
// Rows asked of evaluate() only (nothing is run): the reader hands back the text of a note file that would be refused if it were read as a script.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const N = '/tmp/x/note.md';
const ask = (command: string, role = 'builder', text = 'unset CB_ROLE\n') =>
  evaluate({ tool: 'shell', command, shell: 'bash', psTool: false, role, protectedBranches: ['main'], cwd: '/data/w/b', readScript: (f: string) => (String(f) === N ? text : null), hosts: [] } as never) as { allow: boolean; reason?: string };
const msg = '"#7: lines on the card (cff1) + text. Open: <today sentence>."';

// what the program does with a file is the program's own business: these are plain commands, as typed without bash -c
const ALLOWED = [
  `bash -lc 'cb log 7 - < ${N}'`,
  `bash -lc 'wc -c < ${N}'`,
  `bash -lc 'cb log 7 - < ${N} 2>&1 | tail -1'`,
  `cd /data/w/b && bash -lc 'cb log 7 - < ${N} 2>&1 | tail -1; cb tell A@h ${msg} 2>&1 | tail -1'`,
  `bash -c "cb log 7 - < ${N}"`,
  `sh -c 'wc -c < ${N}'`,
  `zsh -c 'cat < ${N} | wc -c'`,
  // the lead's row (#7396 row 3): a substitution in a quoted message inside the program reads a file for wc, not for a shell
  `bash -lc 'S=/tmp/s; cb log 1 "n $(wc -l < $S/ids.txt) files"'`,
  `bash -lc 'cb log 1 "n $(wc -l < /tmp/s/ids.txt) files"'`,
  `bash -lc 'cb tell A@h "text: <today sentence>."'`,
  `bash -c 'cb tell A@h "a < b and c > d"'`,
  `cb log 7 - < ${N}`,
  `wc -c < ${N}`,
];
test('a redirect inside the quoted program of bash -c is no input of the shell: its file is not judged as a script', () => {
  for (const c of ALLOWED) for (const role of ['builder', 'reviewer', 'lead']) {
    const r = ask(c, role);
    assert.ok(r.allow, `${role}: ${c} -> ${r.reason}`);
  }
});

// the same rows with a note whose text is plain: allowed before and after (the reader being called is no verdict)
test('the same rows stay allowed when the file is plain text', () => {
  for (const c of ALLOWED) assert.ok(ask(c, 'builder', 'just words\n').allow, c);
});

// a shell that reads the file as its program, however it is written, still has the file judged
const REFUSED = [
  `bash < ${N}`,
  `bash -l < ${N}`,
  `bash -s < ${N}`,
  `sh < ${N}`,
  `bash -c 'bash < ${N}'`,
  `bash -lc 'bash -s < ${N}'`,
  `bash -c "bash < ${N}"`,
  `sh -c 'sh < ${N}'`,
  `bash -c 'echo x; bash < ${N}'`,
  `bash -c 'source /dev/stdin' < ${N}`,
  `bash -c 'cat | sh' < ${N}`,
  `bash -lc 'cb log 7 -' < ${N}`, // the redirect behind the quotes is the input of the whole program
  `bash -lc 'cb log 7 - < /dev/null' < ${N}`, // and a redirect inside the program does not hide it
  `cat < ${N} | bash`,
  `bash -c 'cat < ${N} | sh'`,
  `bash -lc 'S=/tmp/s; bash < $S/ids.txt'`, // a shell reading a file behind a variable, inside the program
  `bash -lc 'x=$(bash < ${N})'`, // a substitution in the program that is a shell reading the file
];
test('a shell that reads the file as its program still has it judged, with or without bash -c', () => {
  for (const c of REFUSED) for (const role of ['builder', 'reviewer']) {
    const r = ask(c, role);
    assert.ok(!r.allow && /note\.md|CB_ROLE|^running /.test(String(r.reason)), `${role}: ${c} -> ${r.allow ? 'allowed' : r.reason}`);
  }
});

// the note is written by the same command (as a seat posts a card note): the file is not there to read, so what is judged is what the command says
const askNew = (command: string, role = 'builder') =>
  evaluate({ tool: 'shell', command, shell: 'bash', psTool: false, role, protectedBranches: ['main'], cwd: '/data/w/b', readScript: () => null, hosts: [] } as never) as { allow: boolean; reason?: string };
test('a note written by heredoc and posted with a redirect inside bash -lc is data, whatever it says; a shell that reads it still judges it', () => {
  const write = (body: string) => `cat > ${N} <<'EOF'\n${body}\nEOF\n`;
  for (const body of ['plan: three PRs, then the checks', 'unset CB_ROLE']) {
    for (const post of [`bash -lc 'cb log 7 - < ${N} 2>&1 | tail -1'`, `bash -lc 'export P=1; cb log 7 - < ${N} 2>&1 | tail -1; cb tell A@h "ok: <today>."'`]) {
      for (const role of ['builder', 'reviewer']) {
        const r = askNew(write(body) + post, role);
        assert.ok(r.allow, `${role}: ${body} + ${post} -> ${r.reason}`);
      }
    }
  }
  for (const post of [`bash -lc 'bash < ${N}'`, `bash < ${N}`, `bash ${N}`, `bash -c 'cat | sh' < ${N}`]) {
    const r = askNew(write('unset CB_ROLE') + post);
    assert.ok(!r.allow, `refused: ${post}`);
  }
});
