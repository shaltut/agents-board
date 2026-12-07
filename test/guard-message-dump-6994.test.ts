import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #6994 (found reviewing PR 574): x holds the output of a message command, whose text a shell may run (git commit prints its
// subject line). PR 574 reads a later $x as a use; a dump of the environment or of the variables names no $x, yet its output
// holds x: env | sh runs the part after the semicolon, and declare -p x cut at its quotes and run does too. A dump word after
// the assignment (env, printenv, export, set, declare, typeset, readonly, local, compgen, /proc/*/environ), wherever it stands
// and with any options, counts as a use: the text is read as code (PR 592 review: the guard fails closed here, wide).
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
    // PR 592 review: a dump word spelled another way, in a wrapper, or with other options, anywhere after the assignment
    `${A}; export x; declare | sh`,
    `${A}; export x; typeset | sh`,
    `${A}; export x; env --null | tr '\\0' '\\n' | sh`,
    `${A}; export x; env -u PATH | sh`,
    `${A}; export x; command env | sh`,
    `${A}; export x; nice env | sh`,
    `${A}; export x; time env | sh`,
    `${A}; export x; ENV=1 env | sh`,
    `${A}; export x; sh -c env | sh`,
    `${A}; export x; xargs env | sh`,
    `${A}; builtin declare -p x | cut -d'"' -f2 | sh`,
    `${A}; for v in x; do declare -p $v; done | cut -d'"' -f2 | sh`,
  ];
  for (const c of rows) assert.equal(ask(c).allow, false, c);
});

test('#6994: the same assignment with no dump after it, and dumps that hold no stored output, stay allowed', () => {
  const rows = [
    `${A}; echo done`,
    `env | sh -c 'cat >/dev/null'; ${A}`, // the dump is before the assignment: it holds nothing of it
    `set | sort; echo ok`,
  ];
  for (const c of rows) assert.equal(ask(c).allow, true, `${c}: ${ask(c).reason}`);
});
