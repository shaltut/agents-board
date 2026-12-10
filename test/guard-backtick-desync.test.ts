// PR 441 review (#6622): the backtick read must only ever add refusals. Its rewrite once replaced what the fresh-environment rules read, so a
// shape it did not follow (a quote inside an unquoted backtick pair, a # after an escaped blank) garbled the text and let through what
// main refused. Rows are written with | for the backtick. Pure: every string is only asked of the guard.
import { cpuNow } from './guard-timing.ts';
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
  // an unquoted cat <<EOF body whose line is a substitution is refused since #7192 (the lead's ruling A): the quoted form stays
  const ok = ['echo |echo "hi"| "|date|"', 'echo a\\ # "|date|"', 'cat <<\'EOF\'\n"|date|"\nEOF', 'x=|git rev-parse HEAD|; echo "$x"', 'python3 - <<\'EOF\'\ns = "|at|"\nEOF\necho done', '# note |at now|'].map(row);
  for (const role of ROLES) for (const c of ok) assert.equal(ask(c, role, 'bash').allow, true, `${role}: ${c}: ${ask(c, role, 'bash').reason}`);
});

test('#6622: nested pairs and long runs are judged in time', () => {
  const t = cpuNow();
  for (const c of ['echo ' + '|a "b" |'.repeat(5000), 'echo "' + '|a|'.repeat(20000) + '"', 'cat <<EOF\n' + '|a| '.repeat(20000) + '\nEOF'].map(row)) ask(c, 'builder', 'bash');
  assert.ok(cpuNow() - t < 10000, `took ${cpuNow() - t} ms`);
});

test('#6622: the second reading is still walked for env in a backtick pair, by name or by path', () => {
  refusedAll(['echo "|env -i claude|"', 'echo "|/usr/bin/env -i claude|"', 'echo "|nohup env -u CB_ROLE claude|"'].map(row));
});

// PR 441 round 2: a launcher name that only appears once bash has taken the escapes off (a line join, a doubled backslash, an escaped quote
// inside the pair) must still be read, and so must escaped pairs in an unquoted heredoc that a shell reads as its script
test('#6622 round 2 B1: a name that appears only after bash unescapes the pair is still refused', () => {
  refusedAll(['echo "|a\\\nt now|"', 'echo "|b\\\\atch|"', 'echo "|ba\\"\\"tch|"', 'echo "|a\\\nt now|" done', 'x=|b\\\\atch|; echo ok', 'echo |a\\\nt now|',
    'cat <<EOF\n|a\\\nt now|\nEOF', 'cat <<EOF\n|b\\\\atch|\nEOF', 'echo "|su\\\ndo ls|"'].map(row));
});

test('#6622 round 2 B2: escaped pairs in an unquoted heredoc that a shell reads run in that shell', () => {
  refusedAll(['bash <<EOF\n\\|batch\\|\nEOF', 'bash <<EOF\n\\|at now\\|\nEOF', 'cat <<EOF ¦ sh\n\\|batch\\|\nEOF', 'sh <<EOF\n\\$(batch)\nEOF', 'bash <<-EOF\n\t\\|at now\\|\n\tEOF',
    'bash <<EOF\necho "\\|at now\\|"\nEOF', 'cat <<EOF ¦\n\\|batch\\|\nEOF\nbash'].map((s) => row(s).replaceAll('¦', '|'))); // ¦ stands for a pipe
});

test('#6622 round 2: escaped pairs in a heredoc no shell reads, and the same words unescaped, stay allowed', () => {
  const ok = ['cat <<EOF\n\\|batch\\|\nEOF', 'cat <<EOF\n\\|at now\\|\nEOF', 'echo "|a\\\nb|"', 'echo "|b\\\\ar|"', 'bash <<EOF\n\\|date\\|\nEOF', 'cat <<EOF > notes.md\nrun \\|batch\\| later\nEOF'].map(row);
  for (const role of ROLES) for (const c of ok) assert.equal(ask(c, role, 'bash').allow, true, `${role}: ${c}: ${ask(c, role, 'bash').reason}`);
});

// #6925 (R2, PR 441 review): a case pattern's ) and a ) inside ${x/)/} close no $( ) in bash, but the walk counted them, so it read the next " as
// the end of the outer word, met an apostrophe as code and stopped at an unclosed ': a pair after it was never read
const CASE = 'echo "$(case x in a) echo "it\'s";; esac)"; echo "|PAIR|"';
const BRACE = 'echo "$(echo ${x/)/} "it\'s")" "|PAIR|"';
test('#6925: a case pattern ) or a ) inside ${ } in a $( ) does not put the walk out of step', () => {
  refusedAll(['at now <<< y', 'batch <<< y', 'sudo -i id', 'tmux new -d x'].flatMap((p) => [CASE, BRACE].map((c) => row(c.replace('PAIR', p)))));
});

test('#6925: the same shapes with nothing that runs stay allowed, and an unclosed quote is judged in time', () => {
  const ok = [CASE.replace('|PAIR|', 'done'), BRACE.replace('|PAIR|', 'fine'), row('echo "$(case x in a) echo ok;; esac)" "|echo hi|"')];
  const shut: string[] = [];
  for (const role of ROLES) for (const shell of ['bash', undefined]) for (const c of ok) if (!ask(c, role, shell).allow) shut.push(`${role}/${shell}: ${c}`);
  assert.deepEqual(shut, [], 'these are refused');
  const t = cpuNow();
  for (const c of ['echo "$(case x in a) echo "it\'s"' + ' `x` '.repeat(50000), "echo 'a " + '`x` '.repeat(60000)]) ask(c, 'builder', 'bash');
  assert.ok(cpuNow() - t < 10000, `took ${cpuNow() - t} ms`);
});

// PR 536 review (R2): $$ is the process id, so the { after it opens no ${ }: bash then runs the next line
test('#6925 (PR 536 review): $$ before a brace opens no ${ } mode', () => {
  const rows = ['at now <<< y', 'batch <<< y', 'sudo -i id'].flatMap((p) => ['echo "$${\'"\necho "|PAIR|" "\'"', 'echo "$${"\necho "|PAIR|" "\'"', 'echo "$$${x:-a}" "$${\'"\necho "|PAIR|" "\'"'].map((c) => row(c.replace('PAIR', p))));
  refusedAll(rows);
  const ok = ['echo "$${\'"\necho "ok" "\'"', row('echo "${x:-a}" "|echo hi|"')];
  const shut: string[] = [];
  for (const role of ROLES) for (const shell of ['bash', undefined]) for (const c of ok) if (!ask(c, role, shell).allow) shut.push(`${role}/${shell}: ${JSON.stringify(c)}`);
  assert.deepEqual(shut, [], 'these are refused');
});
