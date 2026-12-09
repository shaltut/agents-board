// #7516: node -e 'console.log(`${r}`)' was refused as an eval ("a variable the command does not set"). The program is single-quoted, so bash
// leaves ${r} alone, and in JavaScript a backtick string is a template whose fields the script fills in: data, as in a quoted heredoc (#7077).
// A template whose first field the script fills in is read as #7077 reads it in a heredoc; a literal command in a template, a field after a
// program word, a double-quoted -e string (bash runs its backticks), and ruby or perl (a backtick string is a shell command) stay refused.
// Pure: each string is only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ROLES = ['builder', 'reviewer', 'qa', 'lead'];
const ask = (command: string, role: string) => evaluate({
  tool: 'shell', shell: 'bash', freshShell: true, role, command, protectedBranches: ['main'], cwd: '/data/w/b', hosts: [],
} as never) as { allow: boolean; reason?: string };

const allowed = [
  // the card's two rows
  "node -e 'const r=[1];console.log(`${r[0]}`)'",
  "node -e 'const r=1;console.log(`${r}`)'",
  // the same shapes: other flags and runtimes, several fields, a field after text
  "node -p '`${1+1}`'", "node --eval 'console.log(`${1}`)' x", "bun -e 'console.log(`${1}`)'", "nodejs -e 'console.log(`${1} of ${2}`)'",
  "node --input-type=module -e 'console.log(`${1}`)'", "node -e 'for (const f of [1]) console.log(`${f} is ${f * 2}`)'",
  "node -e 'console.log(`n=${1}`); console.log(`${2} items`)'", "cd /tmp/a && node -e 'console.log(`${1}`)' | head -3",
];

const refused = [
  // a literal command in a template, or a field after a program word, is read as it is in a heredoc
  "node -e 'require(\"child_process\").execSync(`git push origin main`)'", "node -e 'x = `git ${a} --force`'",
  // a double-quoted -e string: bash runs the backticks, and a ${...} there is bash's
  'node -e "x = `${g} pr merge 5`"', 'node -e "console.log(`${r}`)"',
  // a program that can start a process (child_process, exec, spawn, fork, Bun, eval, Function, dlopen) hands its templates to a shell: read as before (R2 on 9cba44ba)
  "node -e 'require(\"child_process\").execSync(`${g} pr merge 5`)'", "node -e 'require(\"child_process\").execSync(`${s}`)'",
  "node -e 'const {spawnSync}=require(\"child_process\");spawnSync(`${s}`,{shell:true})'", "node -e 'require(\"child_process\").exec(`${s} x`)'",
  "node -e 'require(\"child_process\").execSync(`${process.env.S}`)'", "node -e 'require(\"child_process\").fork(`${s}`)'", "node -p 'require(\"child_process\").execSync(`${g}`)'",
  "bun -e 'Bun.spawn([`${g}`])'", "bun -e 'import {$} from \"bun\"; await $`${g} pr merge 5`'", "node -e 'eval(`${s}`)'", "node -e 'new Function(`${s}`)()'",
  "node -e 'process.dlopen(m, `${s}`)'", "node --eval 'const cp=require(\"node:child_process\");cp.execFileSync(`${s}`)'", "node -e 'import(`${s}`)'",
  // spelled-around starts (R2 on e9e08948): computed names, escapes, roots to the global object, a name no word list holds
  "node -e 'require(\"ch\"+\"ild_pro\"+\"cess\")[\"ex\"+\"ecSync\"](`${g} pr merge 5`)'", "node -e 'const m=\"ex\"+\"ecSync\";require(\"child\"+\"_process\")[m](`${g}`)'",
  "node -e 'require(\"\\x63hild_process\").execSync(`${g} pr merge 5`)'", "node -e 'require(\"\\u0063hild_process\").execSync(`${g}`)'",
  "node -e 'process.mainModule.require(\"child_process\").execSync(`${g} pr merge 5`)'", "node -e 'globalThis.process.binding(`${s}`)'", "node -e 'module.require(\"x\")(`${s}`)'",
  "node -e 'this.constructor.constructor(`${s}`)()'", "node -e 'console.constructor.constructor(`${s}`)()'", "node -e 'Reflect.get(this, `${s}`)'", "node -e 'x = Object.getOwnPropertyDescriptor(this, `${s}`)'",
  "node -e '(function(){return this})()[\"pro\"+\"cess\"].exit(`${s}`)'", "node -e 'console.log(`${[1][\"con\"+\"structor\"]}`)'", "node -e 'with (this) { console.log(`${1}`) }'",
  // R2 on f9bc8db4: a computed name that starts with a digit, a variable as the index, getBuiltinModule and mainModule
  "node -e 'x = (()=>0)[0||\"con\"+\"structor\"](\"return glo\"+\"balThis.pro\"+\"cess\")(); console.log(`${1}`)'", "node -e 'const m=\"con\"+\"structor\"; (()=>0)[m](`${s}`)()'",
  "node -e 'x = [1,2]; console.log(`${x}`)'", "node -e 'x = a[1+0]; console.log(`${x}`)'", "node -e 'x = a[0x1]; console.log(`${x}`)'",
  "node -e 'getBuiltinModule(`${s}`)'", "node -e 'x.mainModule.exports(`${s}`)'",
  // ruby and perl run a backtick string as a shell command
  "ruby -e 'puts `${g} pr merge 5`'", "perl -e 'print `${g} pr merge 5`'", "ruby -e 'x = `#{g} pr merge 5`'",
  // a ${...} in a quoted string that is not a backtick one stays a filled word; the program the shell fills in is unread
  "node -e 'console.log(\"${x}\")'", "X='console.log(`${r}`)'; node -e \"$X\"", "node -e $'console.log(`${r}`)'",
];
// merging is the lead's: the same strings, for the seats that may not merge
const seatsRefused = [
  "node -e 'require(\"child_process\").execSync(`gh pr merge 5`)'", "node -e 'require(\"child_process\").execSync(`cb merge-green --go`)'",
  "node -e 'require(\"child_process\").execSync(`gh pr merge ${n}`)'", "node -e 'require(\"child_process\").execSync(`gh pr ${n} 5`)'",
];

test('#7516: a JS template in a single-quoted node -e program is data, its fields filled by the script', () => {
  const shut: string[] = [];
  for (const role of ROLES) for (const c of allowed) { const r = ask(c, role); if (!r.allow) shut.push(`${role}: ${c} -> ${r.reason?.slice(0, 80)}`); }
  assert.deepEqual(shut, []);
});

test('#7516: a literal command, a field after a program word, a double-quoted -e and ruby or perl stay refused', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const c of refused) if (ask(c, role).allow) open.push(`${role}: ${c}`);
  for (const role of ROLES.filter((r) => r !== 'lead')) for (const c of seatsRefused) if (ask(c, role).allow) open.push(`${role}: ${c}`);
  assert.deepEqual(open, []);
});
