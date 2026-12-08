// #7404: an edit whose text holds a $ (perl, sed, node, python) was refused once the strings of a command were read as a
// script's strings with a fresh shell's allowance off (#7101). Only the field a JS template leaves ($X) is the script's own;
// a name the typed line itself writes or reads stays as it was: an unbound one is the seat's environment in a fresh shell.
// Pure: each string is only asked of the guard, never run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell: 'bash' | 'powershell', freshShell: boolean) =>
  evaluate({ tool: 'shell', command, role, shell, psTool: false, freshShell, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const D = '$';

test('#7404: a $ in the text of a perl, sed or node command is no unread variable in a fresh shell', () => {
  const rows = [
    `perl -pi -e 's/^(\\s*)\\[string\\]\\${D}Out = ""${D}/${D}1\\[string\\]\\${D}Out = "",\\n${D}1\\[string\\]\\${D}Sql = "a.sql"/; s/\\("a-" \\+ \\${D}Env/([IO.Path]::GetFileName(\\${D}Sql) + "-" + \\${D}Env/' a.ps1; grep -n '\\${D}Sql' a.ps1`,
    `T=/w/t.mjs; node "${D}T" a.ts`,
    `T=/w/t.mjs\nnode "${D}T" a.ts`,
    `sed "s/for (const id of \\[[^]]*\\]) {/for (const id of ['${D}ID']) {/" f.mjs > f2.mjs; node f2.mjs | tail -3`,
    `sed "s/a/${D}ID/" f.mjs`,
    `perl -pi -e 's/a/${D}1b/' a.ps1`,
  ];
  const open: string[] = [];
  for (const role of ['builder', 'reviewer', 'lead']) for (const c of rows) if (!ask(c, role, 'bash', true).allow) open.push(`${role}: ${c.slice(0, 70)}`);
  assert.deepEqual(open, []);
});

// what #7101 pinned stays: where the shell is kept (not fresh) a name the line does not set may have been set earlier, and
// a text a variable stands for that nothing in the line writes is the guard's to refuse
test('#7404: an unread variable as the program text stays refused, fresh shell or not', () => {
  const x = ['node -e "$x"', 'perl -e "$x"', 'eval "$x"', 'python3 -c "$x"', 'bash -c "$x"', `node <<EOF\n${D}x\nEOF`];
  const allowed: string[] = [];
  for (const c of x) for (const role of ['builder', 'reviewer']) for (const fresh of [false, true]) {
    // fresh shell: an unbound name in -c / eval is the seat's own environment (#6946), so only the kept shell is pinned here
    if (!fresh && ask(c, role, 'bash', fresh).allow) allowed.push(`${role} fresh ${fresh}: ${c}`);
  }
  assert.deepEqual(allowed, []);
});

test('#7404: a field a script fills in, handed to a shell, stays refused in a fresh shell (#7101)', () => {
  const run = (t: string) => `node <<'EOF'\nrequire("child_process").execSync(\`${t}\`);\nEOF`;
  const open: string[] = [];
  for (const t of ['bash -c ${s}', 'sh -c "${s}"', 'eval ${s}', 'env ${p}', 'xargs sh -c ${s}', 'node -e ${s}', 'python3 -c ${s}'])
    for (const role of ['builder', 'reviewer']) if (ask(run(t), role, 'bash', true).allow) open.push(`${role}: ${t}`);
  assert.deepEqual(open, []);
});
