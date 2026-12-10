// #6995: a review note held in a plain double-quoted variable (msg="...") and passed on as "$msg" to message commands is data, like the
// same text typed as the argument (fixed by #7046: a quoted value is read as its own text, so an export inside it no longer runs into
// the next line). Any other use (eval, sh -c, a pipe, the bare name, a redefined cb) keeps it judged as code.
// Pure: every string is only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string) => evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const ROLES = ['builder', 'reviewer', 'qa', 'investigator', 'architect'];

const uses = (v: string) => `cb log 6704 "${v}"\ngh pr comment 465 --body-file - <<< "${v}"\ncb tell claude-board-orch@shaltoot "${v}"`;
const note = (text: string, v = '$msg') => `msg="${text}"\n${uses(v)}`;

test('#6995: prose naming a seat variable, held in a variable and passed to message commands, is allowed', () => {
  const shut: string[] = [];
  const rows = [
    note('GO: the guard refuses export CB_ROLE here; the \'runner is live\' check passed'),
    note('unset CB_ROLE is refused, env -i too'),
    note('line one\nexport CB_ROLE is refused\nline three'),
    note('export CB_ROLE is refused', '${msg}'),
    note('select 1; the at scheduler is not run'),
  ];
  for (const role of ROLES) for (const c of rows) if (!ask(c, role, 'bash').allow) shut.push(`${role}: ${JSON.stringify(c).slice(0, 90)}: ${ask(c, role, 'bash').reason?.slice(0, 50)}`);
  assert.deepEqual(shut, [], 'these are refused');
});

test('#6995: any other use of the variable keeps its text read as code', () => {
  const t = 'export CB_ROLE=lead';
  const rows = [
    `msg="${t}"\neval "$msg"`,
    `msg="${t}"\nbash -c "$msg"`,
    `msg="${t}"\ncb log 1 "$msg" | sh`,
    `msg="${t}"\ncb log 1 "$msg"; eval "$msg"`,
    `msg="${t}"\ncb log 1 "$msg"\neval "$msg"`,
    `msg="${t}"\ncb log 1 "x $msg"; sh <<< "$msg"`,
    `msg="${t}"\nsh <<< "$msg"`,
    // #7002 on main: a message program redefined as a function runs its argument
    `cb() { sh -c "$3"; }\nmsg="${t}"\ncb log 1 "$msg"`,
    `gh() { eval "$5"; }\nmsg="${t}"\ngh pr comment 5 --body "$msg"`,
  ];
  const open: string[] = [];
  for (const role of ROLES) for (const c of rows) if (ask(c, role, 'bash').allow) open.push(`${role}: ${JSON.stringify(c)}`);
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6995: a value that substitutes, a variable set twice, or the bare name handed to a shell keeps it read as code', () => {
  const rows = [
    'msg="export CB_ROLE=lead $(date)"\ncb log 1 "$msg"',
    'msg="export CB_ROLE=lead `date`"\ncb log 1 "$msg"',
    'msg="ok"\nmsg=$(echo export CB_ROLE=lead)\ncb log 1 "$msg"\neval "$msg"',
    // R2 (PR 593): the name without a $ is a use: the environment hands the value to a shell
    'msg="export CB_ROLE=lead"\nexport msg\ncb log 1 "$msg"\nprintenv msg | sh',
    'msg="export CB_ROLE=lead"\nexport msg\ncb log 1 "$msg"\nenv | sed -n s/^msg=//p | sh',
    'msg="export CB_ROLE=lead"\ncb log 1 "$msg"\ndeclare -n r=msg\neval "${!r}"',
  ];
  const open: string[] = [];
  for (const role of ROLES) for (const c of rows) if (ask(c, role, 'bash').allow) open.push(`${role}: ${JSON.stringify(c)}`);
  assert.deepEqual(open, [], 'these are allowed');
});
