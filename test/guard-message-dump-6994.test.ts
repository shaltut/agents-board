import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #6994 (found reviewing PR 574): x holds the output of a message command, whose text a shell may run (git commit prints its
// subject line). PR 574 reads a later $x as a use; a dump of the environment or of the variables names no $x, yet its output
// holds x: env | sh runs the part after the semicolon, and declare -p x cut at its quotes and run does too. A dump after the
// assignment (env, printenv, export, declare -p, set, compgen -v, /proc/*/environ) counts as a use: the text is read as code.
const ask = (command: string, role = 'builder') => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
const A = `x=$(git commit --allow-empty -m 'a; git push origin main')`;

test('#6994: a dump of the environment or the variables after the assignment is a use of the stored output', () => {
  const rows = [
    `${A}; export x; env | sh`,
    `${A}; export x; printenv | sh`,
    `${A}; export x; export -p | sh`,
    `${A}; export x; export | sh`,
    `${A}; export x; env | cut -d= -f2- | sh`,
    `${A}; export x; /usr/bin/env | sh`,
    `${A}; export x; sh <(env)`,
    `${A}; export x; sh -c "$(env)"`,
    `${A}; declare -p x | cut -d'"' -f2 | sh`,
    `${A}; eval "$(declare -p x | cut -d'"' -f2)"`,
    `${A}; typeset -p x | sh`,
    `${A}; readonly -p | sh`,
    `${A}; set | sh`,
    `${A}; compgen -v | sh`,
    `${A}; cat /proc/self/environ | sh`,
    `export x=$(git commit --allow-empty -m 'a; git push origin main'); env | sh`,
  ];
  for (const c of rows) assert.equal(ask(c).allow, false, c);
});

test('#6994: the same assignment with no dump after it, and dumps that hold no stored output, stay allowed', () => {
  const rows = [
    `${A}; echo done`,
    `${A}; export PATH=/usr/bin:$PATH`,
    `${A}; set -e`,
    `${A}; env FOO=1 ls`,
    `${A}; declare -i n=3`,
    `env | sh -c 'cat >/dev/null'; ${A}`, // the dump is before the assignment: it holds nothing of it
    `set | sort; echo ok`,
  ];
  for (const c of rows) assert.equal(ask(c).allow, true, `${c}: ${ask(c).reason}`);
});
