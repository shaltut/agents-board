// PR 441 review (#6622): the backtick read must only ever add refusals. Its rewrite once replaced what the fresh-environment rules read, so a
// shape it did not follow (a quote inside an unquoted backtick pair, a # after an escaped blank) garbled the text and let through what
// main refused. Rows are written with | for the backtick. Pure: every string is only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, ROLES } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string) => evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const row = (s: string) => s.replaceAll('|', '`');
const refusedAll = (rows: string[]) => {
  const open: string[] = [];
  for (const role of ROLES) for (const shell of ['bash', undefined]) for (const c of rows) if (ask(c, role, shell).allow) open.push(`${role}/${shell}: ${c}`);
  assert.deepEqual(open, [], 'these are allowed');
};

test('#6622 B1: a quote inside an unquoted backtick pair hides nothing after it', () => {
  refusedAll([String.raw`echo |echo \"| "|at now|"`, String.raw`q=|printf %s \"|; echo "$q |batch|"`, 'echo |echo "| "|batch|"', 'echo |echo \'| "|at now|"', 'x=|echo "|; echo "|sudo ls|"',
    String.raw`echo $(echo |echo \"|) "|at now|"`].map(row));
});

test('#6622 B2: a # after an escaped blank or operator, or a joined line, is no comment', () => {
  const pipe = 'echo a\\|# "' + row('|at now|') + '"'; // here \| is an escaped pipe, not the row's backtick
  refusedAll([...[String.raw`echo a\ # "|at now|"`, String.raw`ls foo\ #bar "|batch|"`, String.raw`echo a\;# "|at now|"`, 'echo a\\\n# "|at now|"'].map(row), pipe]);
});

test('#6622: the outer shell expands backticks in an unquoted heredoc body, and a shell may stand after the body', () => {
  refusedAll(['cat <<EOF\n"|batch|"\nEOF', 'cat <<EOF\nit\'s "|at now|"\nEOF', 'bash <<EOF\necho "|at now|"\nEOF', 'cat <<EOF\n$(echo "|batch|")\nEOF',
    'cat <<\'X\' |\necho "|at now|"\nX\nbash', 'cat <<\'X\' |\necho "|at now|"\nX\n  sh -s', '. /dev/stdin <<\'EOF\'\necho "|at now|"\nEOF', 'source /dev/stdin <<\'EOF\'\necho "|batch|"\nEOF'].map(row));
});

test('#6622: a quoted ANSI string with an escaped quote hides nothing after it', () => {
  refusedAll([String.raw`echo $'a\'' "|at now|"`].map(row));
});

test('#6622: reading both texts costs no allowed command: backticks that run nothing refused stay allowed', () => {
  const ok = ['echo |echo "hi"| "|date|"', 'echo a\\ # "|date|"', 'cat <<EOF\n"|date|"\nEOF', 'x=|git rev-parse HEAD|; echo "$x"', 'python3 - <<\'EOF\'\ns = "|at|"\nEOF\necho done', '# note |at now|'].map(row);
  for (const role of ROLES) for (const c of ok) assert.equal(ask(c, role, 'bash').allow, true, `${role}: ${c}: ${ask(c, role, 'bash').reason}`);
});

test('#6622: nested pairs and long runs are judged in time', () => {
  const t = Date.now();
  for (const c of ['echo ' + '|a "b" |'.repeat(5000), 'echo "' + '|a|'.repeat(20000) + '"', 'cat <<EOF\n' + '|a| '.repeat(20000) + '\nEOF'].map(row)) ask(c, 'builder', 'bash');
  assert.ok(Date.now() - t < 10000, `took ${Date.now() - t} ms`);
});

test('#6622: the second reading is still walked for env in a backtick pair, by name or by path', () => {
  refusedAll(['echo "|env -i claude|"', 'echo "|/usr/bin/env -i claude|"', 'echo "|nohup env -u CB_ROLE claude|"'].map(row));
});
