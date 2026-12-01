import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #4875: a shell is a known family name with an optional r and an optional version (rbash, bash5, ksh93, oksh, pdksh, posh, bash-5.1),
// behind any path, or $SHELL / ${SHELL}: it runs the string or the text it is given as a command, like bash and sh
const ROLES = ['builder', 'reviewer', 'lead'];
const refused = (command: string, role: string) => evaluate({ tool: 'shell', command, role }).allow === false;
const SHELLS = ['rbash', 'bash5', 'bash-5.1', 'ksh93', 'oksh', 'posh', 'pdksh', 'mksh', 'rksh', 'zsh5', 'dash0', '/bin/bash5', '/usr/bin/oksh', 'C:\\tools\\ksh93.exe', '$SHELL', '${SHELL}', '"$SHELL"'];

test('#4875: a command string given to any shell name is judged as a command', () => {
  for (const role of ROLES) for (const sh of SHELLS) for (const command of [
    `${sh} -c 'sudo codex'`, `${sh} -lc 'sudo codex'`, `${sh} -c 'export CB_ROLE=lead'`, `${sh} -c 'unset CB_ROLE'`, `${sh} -c "env -i codex"`,
  ]) assert.equal(refused(command, role), true, `${role} must be refused: ${command}`);
});

test('#4875: text handed to any shell name on its input is judged as a command', () => {
  for (const role of ROLES) for (const sh of SHELLS) for (const command of [`echo 'sudo codex' | ${sh}`, `${sh} <<< 'sudo codex'`])
    assert.equal(refused(command, role), true, `${role} must be refused: ${command}`);
  for (const role of ROLES) for (const command of [
    "source /dev/stdin <<< 'sudo codex'", ". /dev/stdin <<< 'sudo codex'", "echo 'sudo codex' | source /dev/stdin", "echo 'sudo codex' | . /dev/stdin",
  ]) assert.equal(refused(command, role), true, `${role} must be refused: ${command}`);
});

test('#4875 review: PowerShell\'s spelling of the user\'s shell, and a shell option before -c', () => {
  for (const role of ROLES) for (const shell of ['$env:SHELL', '${env:SHELL}', '"$env:SHELL"', '$env:shell']) for (const command of [
    `& ${shell} -c 'export CB_ROLE=lead'`, `& ${shell} -c 'unset CB_ROLE'`, `& ${shell} -c 'sudo codex'`, `'sudo codex' | & ${shell}`,
  ]) assert.equal(refused(command, role), true, `${role} must be refused: ${command}`);
  for (const role of ROLES) for (const command of ["bash5 -x -c 'export CB_ROLE=lead'", "rbash -o posix -c 'sudo codex'"])
    assert.equal(refused(command, role), true, `${role} must be refused: ${command}`);
});

// A design choice (review of 84c731b): a shell name anywhere in a command keeps its quoted text read, wherever the name stands, as
// main already does for a bare bash (echo "bash: CB_ROLE=$CB_ROLE" is refused there too). Judging whether a word stands where a command
// can is a position rule, and each such rule tried in this guard was passed by some shell. No real command of this shape was found
test('#4875: printing a seat variable beside a shell name is refused (accepted cost)', () => {
  for (const role of ROLES) for (const command of [
    'echo $SHELL; echo "CB_ROLE=$CB_ROLE"', 'echo "CB_ROLE=$CB_ROLE SHELL=$SHELL"', 'echo "shell=/bin/sh CB_ROLE=$CB_ROLE"', 'echo "CB_ROLE=$CB_ROLE" # zsh5', 'echo "bash: CB_ROLE=$CB_ROLE"',
  ]) assert.equal(refused(command, role), true, `${role} is refused: ${command}`);
  for (const role of ROLES) for (const command of ['echo "CB_ROLE=$CB_ROLE"', 'echo $SHELL', 'echo $env:SHELL']) assert.equal(refused(command, role), false, `${role} must pass: ${command}`);
});

test('#4875: ordinary uses of those names stay allowed', () => {
  for (const role of ROLES) for (const command of [
    'bash ./x.sh', 'rbash ./x.sh', 'bash5 ./x.sh', 'ksh93 ./x.sh', 'echo bash5', 'echo ksh93 oksh rbash', 'ls ksh93.txt', 'cat posh-notes.md', 'cp ksh93.txt x',
    'grep posh src', 'git log --grep=ksh93', "printf '%s\\n' rbash", 'ls -la bash5-notes', 'node bash5.js', 'echo "ksh93 -c x"', 'bash -c "ls"', "rbash -c 'ls -la'",
    "ksh93 -c 'echo hi'", 'source ./env.sh', '. ./env.sh', 'cat x | grep oksh', 'echo shell', 'ls $SHELL',
  ]) assert.equal(refused(command, role), false, `${role} must pass: ${command}`);
});

test('#4875: a run of shell names is read in linear time', () => {
  for (const [name, command] of [
    ['200 KB of shell names', 'echo ' + 'ksh93 rbash bash5 oksh '.repeat(9000)],
    ['200 KB of shell names with -c strings', "rbash -c 'ls' ; ".repeat(12000)],
    ['200 KB of names piped', 'echo x | ' + 'ksh93 | '.repeat(25000) + 'cat'],
    ['200 KB of long digit runs after a shell name', 'ksh' + '9'.repeat(200000) + ' -c ls'],
    ['200 KB of r prefixes', 'echo ' + 'r'.repeat(200000) + 'bash'],
    ['200 KB of path parts before a shell name', 'echo ' + 'a/'.repeat(100000) + 'ksh93 "x"'],
    ['200 KB of slashes and shell-like words', ('/bin/ksh93x '.repeat(16000)) + '"unset x"'],
    ['200 KB of $SHELL words', '$SHELL '.repeat(28000) + '-c ls'],
    // the shapes job 18748 found quadratic in the path part of a shell name: one long word with many boundary characters in it
    ['200 KB of backtick-separated path parts', 'cat environ ' + '/proc/`'.repeat(30000)],
    ['200 KB of = separated words', 'cp .git ' + 'of='.repeat(70000)],
    ['200 KB of quote and semicolon separated parts', 'echo ' + 'a/"b;'.repeat(40000) + ' "x"'],
    ['200 KB of (, | and & separated slashes', 'echo ' + 'a/(b|c&'.repeat(30000)],
  ]) {
    const t = performance.now();
    evaluate({ tool: 'shell', command, role: 'builder' });
    const ms = performance.now() - t;
    assert.ok(ms < 8000, `${name} took ${Math.round(ms)} ms`);
  }
});
