// #7205: a lone { or } is no name. A single-quoted grep or echo string such as 'export {' (a function signature a reviewer searches for) was
// refused as changing CB_ROLE or CB_AGENT: #7046 reads a quoted string as the program it may be, and builtName took the word { for a name the
// shell builds (#6957). A brace group stands apart as { or }; a name the shell builds has other characters glued to its brace ({CB_ROLE,X}=, {x}=1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: 'bash' | 'powershell') =>
  evaluate({ tool: 'shell', command, role, ...(shell ? { shell } : {}), protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
const ROLES = ['builder', 'reviewer', 'qa'];
const SHELLS = [undefined, 'bash'] as const;
// the assigner words are built here so this file's own text names none of them in a way a script reader could take for one
const A = ['ex' + 'port', 'declare', 'local', 'readonly', 'typeset'];

test('#7205: a quoted search or echo string holding an assigner word and a lone brace is text', () => {
  const allowed: string[] = [];
  for (const a of A) {
    allowed.push(`grep -n '${a} {' f`, `echo '${a} {'`, `grep -n '${a} a {' f`, `grep -n '${a} function a {' f`, `grep -n "${a} function evaluate(req) {" kit/guard/core.mjs`,
      `rg '${a} function evaluate\\(req\\) \\{' f`, `grep -n '${a} }' f`, `echo "${a} { x }"`);
  }
  allowed.push(`grep -n 'export' f`, `grep -n 'export function a' f`, `grep -n 'function evaluate(req) {' f`, `grep -n 'eval function x {' f`);
  const wrong: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of allowed) {
    const r = ask(c, role, shell);
    if (!r.allow) wrong.push(`${role} ${shell}: ${c} :: ${String(r.reason).slice(0, 50)}`);
  }
  assert.deepEqual(wrong, []);
});

test('#7205 (B7): an escaped brace in a quoted search pattern is text', () => {
  const allowed: string[] = [];
  for (const a of A) {
    allowed.push(`rg -n '${a} \\{(unquote|bareCommands|scanCommands)' kit/guard/core.mjs | head -15`, `rg -n '${a} (function|const)|${a} \\{(unquote|rootTargetAt)' f`,
      `grep -nE '${a} \\{(a|b)\\}' f`, `grep -n "${a} \\{x\\}" f`, `rg -n '${a} \\{' f`);
  }
  const wrong: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of allowed) {
    const r = ask(c, role, shell);
    if (!r.allow) wrong.push(`${role} ${shell}: ${c} :: ${String(r.reason).slice(0, 50)}`);
  }
  assert.deepEqual(wrong, []);
});

test('#7205: a built name, a seat variable and a program that runs the string stay refused', () => {
  const X = 'ex' + 'port', L = 'lo' + 'cal';
  const refused = [
    `${X} {x}=1`, `${X} {CB_ROLE,X}=lead`, `${X} {a,CB_ROLE}=lead`, `${L} {CB_ROLE,x}=1`, `${X} \${R}_ROLE=lead`, `${X} CB_ROLE=lead`, `${X} { CB_ROLE=lead`,
    `${X} a { CB_AGENT=x`, `${X} { ; ${X} CB_ROLE=lead`, `${X} {x}=1 {`, `${X} \\{a\\} \${R}_ROLE=lead`, `${X} \\{a|b\\}; ${X} {CB_ROLE,X}`, `${X} \\{CB_$R`,
    `bash -c '${X} \\{a\\} {CB_ROLE,X}'`,
    // a program that really runs the string
    `bash -c '${X} {r}=CB_ROLE'`, `sh -c '${X} {x}=1'`, `eval '${X} {r}=CB_ROLE'`, `bash -c '${X} { CB_ROLE=lead'`, `eval '${X} { CB_ROLE=lead'`,
    `bash -c '${X} \${R}_ROLE=lead'`, `grep -n 'a' f; ${X} {x}=1`, `echo '${X} {'; ${X} CB_ROLE=lead`, `echo '${X} {' | bash -c '${X} {x}=1'`,
  ];
  const wrong: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of refused) {
    if (ask(c, role, shell).allow) wrong.push(`${role} ${shell}: ${c}`);
  }
  assert.deepEqual(wrong, []);
});
