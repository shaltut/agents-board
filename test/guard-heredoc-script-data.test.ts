// #6914: in a heredoc with a quoted delimiter the shell expands nothing, so a backtick there is no command substitution. A python
// script read from such a heredoc was refused because a backtick pair in one of its strings was read as one: the card's python
// script that only edits a markdown file (the fence). The same text without the backticks passes on main. Now a python body is
// read with its backticks as blanks (node stays as main reads it: the lead's N2 ruling on #6375), only when the script can
// start no process: nothing in it (strings included) names an import, eval, a dunder, process, this, a [ and the like. Every other
// rule reads it as before. Pure: every string is only asked of the guard, never run.
import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, ROLES } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string) =>
  evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const WRITERS = ['builder', 'architect', 'lead'];
const SHELLS = [undefined, 'bash'];
const PY_BODY = "s=open('a.md').read()\ns=s.replace(\"\"\"x `a` y\"\"\",\"\"\"z `caffeinate $GIT -C $(pwd) log -- opencode.json`.\"\"\")\nopen('a.md','w').write(s)";
const NODE_BODY = "const s = 'a `git -c core.hooksPath`;';";
const doc = (head: string, body: string, tail = '') => `${head}\n${body}\nEOF${tail}`;
const CARD = doc("python - <<'EOF'", PY_BODY);
const R2 = doc("node - <<'EOF'", NODE_BODY);

test('#6914: the card\'s python heredoc passes', () => {
  const ok = [CARD, doc("python3 - <<'EOF'", PY_BODY), doc('python - <<"EOF"', PY_BODY)];
  const open: string[] = [];
  for (const shell of SHELLS) for (const role of WRITERS) for (const c of ok) { const r = ask(c, role, shell); if (!r.allow) open.push(`${role}/${shell}: ${JSON.stringify(c)}: ${r.reason}`); }
  assert.deepEqual(open, [], 'these are refused');
});

// the lead's ruling (N2 on #6375): a node body is read as main reads it, whatever it holds. JS reaches Function by too many
// spellings for a word list to hold, so R2's node heredoc stays refused
const NODE_AS_MAIN = [R2, doc("node <<'EOF'", NODE_BODY), doc("node - <<'EOF'", `${NODE_BODY}\nconsole.log(s)`)];

// each is the card's or R2's command with one change, and refused on main 65bc435f
const REFUSED = [...NODE_AS_MAIN,
  doc("python - <<'EOF'", `import os\n${PY_BODY}`), doc("python - <<'EOF'", `${PY_BODY}\n__import__('os')`), doc("python - <<'EOF'", `${PY_BODY}\nexec(s)`),
  doc("python - <<'EOF'", `${PY_BODY}\neval(s)`), doc("python - <<'EOF'", `${PY_BODY}\ncompile(s, 'x', 'exec')`), doc("python - <<'EOF'", `${PY_BODY}\ngetattr(s, 'x')`),
  doc("python - <<'EOF'", `${PY_BODY}\nbreakpoint()`), doc("python - <<'EOF'", `${PY_BODY}\nｅｘｅｃ(s)`),
  doc('python - <<EOF', PY_BODY), doc("python - <<'EOF' | sh", PY_BODY), doc("ruby - <<'EOF'", PY_BODY), doc("perl - <<'EOF'", PY_BODY),
  doc("node - <<'EOF'", `${NODE_BODY}\nrequire('child_process')`), doc("node - <<'EOF'", `${NODE_BODY}\nprocess.exit()`), doc("node - <<'EOF'", `${NODE_BODY}\nglobalThis.x`),
  doc("node - <<'EOF'", `${NODE_BODY}\n(function(){ return this })()`), doc("node - <<'EOF'", `${NODE_BODY}\n({})['constr' + 'uctor']`), doc("node - <<'EOF'", `${NODE_BODY}\neval(s)`),
  doc("node - <<'EOF'", `${NODE_BODY}\nimport('fs')`), doc("node - <<'EOF'", `${NODE_BODY}\nFunction(s)()`), doc('node - <<EOF', NODE_BODY), doc("deno run - <<'EOF'", NODE_BODY),
  doc("bun - <<'EOF'", NODE_BODY), doc("node - <<'EOF' | sh", NODE_BODY),
  doc("node - <<'EOF'", `${NODE_BODY}\nObject.getOwnPropertyDescriptor(Object.getPrototypeOf(() => 1), 'constr' + 'uctor').value`),
  doc("node - <<'EOF'", `${NODE_BODY}\nError.prepareStackTrace = (e, f) => f.at(0).getThis()`), doc("node - <<'EOF'", `${NODE_BODY}\nwith (g) { x }`),
  doc("node - <<'EOF'", `${NODE_BODY}\nx.__proto__`), doc("node - <<'EOF'", `${NODE_BODY}\n\\u0065val(s)`),
  doc("cd /tmp && python - <<'EOF'", PY_BODY), doc("python - <<'EOF'", `${PY_BODY}\n'{0.__class__}'.format(s)`),
];

test('#6914: a script that names a way to start a process, an unquoted heredoc, a pipe or another interpreter stays refused', () => {
  const open: string[] = [];
  for (const shell of SHELLS) for (const role of WRITERS) for (const c of REFUSED) if (ask(c, role, shell).allow) open.push(`${role}/${shell}: ${JSON.stringify(c)}`);
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6914: long scripts are judged in linear time', () => {
  const started = cpuNow();
  for (const c of [doc("python - <<'EOF'", 's="""a `b` c"""\n'.repeat(20000)), doc("node - <<'EOF'", '`'.repeat(100000)),
    doc("python - <<'EOF'", "'".repeat(60000)), doc("node - <<'EOF'", 'x\n'.repeat(50000))]) ask(c, 'builder', 'bash');
  assert.ok(cpuNow() - started < 4000, `took ${cpuNow() - started} ms`);
});

test('#6914 rows: none uses a role this file does not know', () => assert.ok(WRITERS.every((r) => ROLES.includes(r))));
