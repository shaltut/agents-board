// #5297: a whole-quoted assignment of a variable whose value git runs as a command was read only to its next quote of the same
// kind, so a value with an escaped inner quote, or glued quote pieces, ran its tail unjudged (export "GIT_EDITOR=true \"\"; <merge>").
// The assignment word is now read as bash reads it, to its first blank outside quotes with quote removal piece by piece, and
// the whole value is judged. Exported GIT_CONFIG_KEY_n/GIT_CONFIG_VALUE_n pairs (core.editor and the like) are judged too, as the
// prefix form is. Pure: every string is only asked of the guard. The merge words are built from parts, as the live guard refuses
// them typed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';
import { machineBudget, timeFreshGuard } from './guard-timing.ts';

const ask = (command: string, role: string, shell = 'bash') =>
  (evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;
const M = 'gh pr ' + ['mer', 'ge'].join('') + ' 5';

test('#5297: a whole-quoted git command-variable value is judged whole', () => {
  // the card's six values, each as an export, a declare -x and an env word
  const values = [`"GIT_EDITOR=true \\"\\"; ${M}"`, `'GIT_EDITOR=true '\\'''\\''; ${M}'`, `'GIT_EDITOR=true '"; ${M}"`, `"GIT_EDITOR=true "'; ${M}'`,
    `'GIT_EDITOR='${M}`.replace(' pr', `' pr`) + `'`, `"GIT_EDITOR=\\"gh\\" ${M.slice(3)}"`];
  const rows: string[] = [];
  for (const v of values) rows.push(`export ${v}; git commit`, `declare -x ${v}; git commit`, `env ${v} git commit`);
  // the other variables git runs, and core.editor through exported GIT_CONFIG pairs, quoted or not
  rows.push(`export "GIT_SSH_COMMAND=ssh \\"\\"; ${M}"; git fetch`, `export "GIT_PAGER=less \\"\\"; ${M}"; git log`,
    `export "GIT_SEQUENCE_EDITOR=true \\"\\"; ${M}"; git rebase -i HEAD~2`,
    // the value alone in quotes, ending in an escaped quote (R2's note on the card, from the PR 691 review)
    `export GIT_SSH_COMMAND="sh -c \\"${M}\\""; git fetch`, `export GIT_PAGER="sh -c \\"${M}\\""; git log`,
    `export GIT_EDITOR="sh -c \\"${M}\\""; git commit`, `declare -x GIT_SSH_COMMAND="sh -c \\"${M}\\""; git fetch`,
    // the same setter as a real one beside a quoted line echoed to a file, inside a nested bash -c script, and before a quote
    // left open (the lead, with R2's follow-up on 56f5f4c6)
    `echo 'export GIT_EDITOR="vim -n"' >> notes.txt; export GIT_EDITOR="sh -c \\"${M}\\""; git commit`,
    `bash -c 'export GIT_EDITOR="sh -c \\"${M}\\""; git commit'`, `bash -c 'export GIT_SSH_COMMAND="sh -c \\"${M}\\""; git fetch'`,
    `export GIT_EDITOR="${M}"'; git commit`,
    `export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.editor 'GIT_CONFIG_VALUE_0=${M}'; git commit`,
    `export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.editor GIT_CONFIG_VALUE_0='${M}'; git commit`,
    `export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.sshCommand "GIT_CONFIG_VALUE_0=ssh \\"\\"; ${M}"; git fetch`,
    `export GIT_CONFIG_COUNT=1; export GIT_CONFIG_KEY_0=core.pager; export GIT_CONFIG_VALUE_0='${M}'; git log`,
    `export GIT_CONFIG_PARAMETERS="'core.editor=${M}'"; git commit`, `export "GIT_CONFIG_KEY_0=core.editor" GIT_CONFIG_COUNT=1 GIT_CONFIG_VALUE_0="$X"; git commit`);
  const open: string[] = [];
  for (const role of ['builder', 'architect']) for (const c of rows) if (ask(c, role)) open.push(`${role}: ${c}`);
  assert.deepEqual(open, []);
});

test('#5297: ordinary quoted values stay allowed', () => {
  const shut: string[] = [];
  for (const c of [`export GIT_EDITOR="code --wait"; git commit`, `export GIT_PAGER='less -R'; git log`, `env "GIT_EDITOR=code --wait" git commit`,
    `export "GIT_EDITOR=code \\"--wait\\""; git commit`, `export GIT_EDITOR="code \\"--wait\\""; git commit`, `export 'GIT_EDITOR=vim '"-n"; git commit`, `declare -x "GIT_SSH_COMMAND=ssh -i k"; git fetch`,
    `export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.editor GIT_CONFIG_VALUE_0='code --wait'; git commit`,
    `export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=user.name 'GIT_CONFIG_VALUE_0=A B'; git commit`,
    // a whole-quoted word only written to a file (refused at a2e2425c: the NAME= reading took its closing quote as an opener)
    `echo 'GIT_EDITOR=vim' >> notes.md`, `echo "GIT_PAGER=less" > notes.md`, `export "GIT_EDITOR"="code --wait"; git commit`,
    // a quoted export line echoed to a file (R2 on 56f5f4c6: the NAME= reading ran to the end of the text with the outer quote open)
    `echo 'export GIT_EDITOR="vim -n"' >> notes.txt`, `printf '%s\\n' 'export GIT_EDITOR="vim -n"' >> notes.txt`,
    `echo "export GIT_EDITOR='vim -n'" >> notes.txt`,
  ]) if (!ask(c, 'builder')) shut.push(c);
  assert.deepEqual(shut, []);
});

test('#5297: a 200 KB run of quote pieces in a setter is read in linear time', () => {
  const pieces = (kb: number) => `export "GIT_EDITOR=` + `a\\"b'c'`.repeat(Math.ceil(kb * 1000 / 7)) + `"; git commit`;
  timeFreshGuard('#5297, 200 KB of quote pieces in one setter', pieces(200), pieces(50), 'main', machineBudget());
});

test('#5297: 200 KB of setters glued into one word are read in linear time', () => {
  const glued = (kb: number, unit: string) => 'export ' + unit.repeat(Math.ceil(kb * 1000 / unit.length)) + '; git commit';
  for (const unit of ['GIT_EDITOR=', 'GIT_EDITOR="', '"GIT_EDITOR=']) {
    timeFreshGuard(`#5297, 200 KB of ${unit} glued`, glued(200, unit), glued(50, unit), 'main', machineBudget());
  }
});
