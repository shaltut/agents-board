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

// the rest of #7404's neutral rows: a { } of an awk program, a Go template, or JS text in a Python string is no format field
// of the script (a field is read as a filled word only where the command calls a format), and \{{ }} is a literal brace
test('#7404: braces that are no format field are text, not a filled program word', () => {
  const rows = [
    `python - <<'EOF'\np='a.mjs'\ns=open(p).read()\ns=s.replace(a,'''const own=Array.from({length:40},(_,i)=>E?\`Line ${D}{String.fromCharCode(97+i%26)} of it.\`:\`b ${D}{i}\`);''')\nopen(p,'w').write(s)\nEOF\nnode a.mjs`,
    `python - <<'EOF'\ns = s.replace(a, '''const own = \`line ${D}{String.fromCharCode(97 + i % 26)} of x\`;''')\nEOF`,
    `x=${D}(ps | awk '{print ${D}3}'); node f.mjs | tail -2`,
    `python add.py && echo added\ndocker images --format '{{.Repository}}:{{.Tag}}' | head`,
    `X=true node "${D}T" --conditions=development scripts/count.ts /w/a.pdf 2>&1 | tail -3`,
  ];
  const open: string[] = [];
  for (const role of ['builder', 'lead']) for (const c of rows) if (!ask(c, role, 'bash', true).allow) open.push(`${role}: ${c.slice(0, 70)}`);
  assert.deepEqual(open, []);
});

test('#7404: a format field that is the program word stays refused', () => {
  const Q = "'";
  const rows = [
    `python3 -c ${Q}import os; os.system("git push {} origin feat".format("-f"))${Q}`,
    `python3 -c ${Q}import os; os.system("{} push -f origin feat".format("git"))${Q}`,
    `python3 -c ${Q}import os; os.system("%s push -f origin feat" % "git")${Q}`,
  ];
  const allowed: string[] = [];
  for (const role of ['builder', 'reviewer']) for (const fresh of [false, true]) for (const c of rows) if (ask(c, role, 'bash', fresh).allow) allowed.push(`${role} fresh ${fresh}: ${c}`);
  assert.deepEqual(allowed, []);
});

// R2 on 815: a script that sets its own environment may run the name it set ($G): no allowance for any name then
test('#7404: a script that sets its environment and runs a name it set stays refused in a fresh shell', () => {
  const rows = [
    `node -e "process.env.G='sh'; require('child_process').execSync('${D}G a')"`,
    `perl -e '${D}ENV{G}="sh"; system(q{${D}G a})'`,
    `python3 -c "import os; os.environ['G']='sh'; os.system('${D}G a')"`,
    `ruby -e "ENV['G']='sh'; system('${D}G a')"`,
    `node -e "require('child_process').execSync('${D}G a', {env: {G: 'sh'}})"`,
    `python3 -c "import os; os.putenv('G','sh'); os.system('${D}G a')"`,
    `node <<'EOF'\nprocess.env.G = 'sh';\nrequire('child_process').execSync('${D}G a');\nEOF`,
  ];
  const allowed: string[] = [];
  for (const role of ['builder', 'reviewer']) for (const c of rows) if (ask(c, role, 'bash', true).allow) allowed.push(`${role}: ${c}`);
  assert.deepEqual(allowed, []);
});

// a perl program in a PowerShell here-string that is written, not run: its \${1} is perl's own backreference, not a filled name
test('#7404: a perl backreference in a written PowerShell here-string is text', () => {
  const c = `${D}s = @'\nperl -pi -e "s#^(  A: .*\\n)#\\${D}{1}  B: '30'\\n#" ${D}CM\n'@\nSet-Content a.sh ${D}s`;
  const shut: string[] = [];
  for (const role of ['builder', 'lead']) if (!ask(c, role, 'powershell', true).allow) shut.push(role);
  assert.deepEqual(shut, []);
});

// the lead's limit on 815: nothing freed in any shell kind that the installed guard (6235ece2) refuses. It refuses these in a kept shell, so a kept shell
// keeps the refusal of main; a fresh shell allows them. Both columns pinned.
const twelve = [
  `S=/tmp/x; node "${D}S/w.mjs"`,
  `export S=/tmp/x; node "${D}S/w.mjs"`,
  `S=/tmp/x; python3 "${D}S/w.py" a`,
  `S=/tmp/x; cat "${D}S/a.md"; node b.mjs`,
  `S=/tmp/x; python a.py > "${D}S/out"`,
  `S=/tmp/x; python3 a.py 2>"${D}S/err"`,
  `S=/tmp/x; python a.py "${D}S/a.md"`,
  `S=/tmp/x; python a.py && cat "${D}S/a.md"`,
  `S=/tmp/x; node a.mjs "${D}S/in.json" "${D}S/out.json"`,
  `S=/tmp/x; node --check a.mjs; cp a.mjs "${D}S/b.mjs"`,
  `M=abc; git merge-base --is-ancestor "${D}M" HEAD && node --test a.test.ts`,
  `x=${D}(ps | awk '{print ${D}3}'); node f.mjs | tail -2`,
  `python add.py && echo added\ndocker images --format '{{.Repository}}:{{.Tag}}' | head`,
];
test('#7404: the freed rows are allowed in a fresh shell and refused in a kept one, as the installed guard reads them', () => {
  const wrong: string[] = [];
  for (const role of ['builder', 'reviewer', 'lead']) for (const c of twelve) {
    if (!ask(c, role, 'bash', true).allow) wrong.push(`fresh should allow, ${role}: ${c.slice(0, 60)}`);
    if (ask(c, role, 'bash', false).allow) wrong.push(`kept should refuse, ${role}: ${c.slice(0, 60)}`);
  }
  assert.deepEqual(wrong, []);
});

// left open on purpose (the small build): "${S}" in a script's strings is read as a JS template field ($X), the same text a #7101 row hands to a shell
test('#7404: a quoted ${S} path stays refused in both shells (the field reading of #7101)', () => {
  const c = `S=/tmp/x; node "${D}{S}/w.mjs"`;
  for (const fresh of [true, false]) assert.equal(ask(c, 'builder', 'bash', fresh).allow, false, `fresh ${fresh}`);
});

// R2: perl's %ENV and node's process["env"] set the environment too
test('#7404: perl %ENV and process["env"] count as setting the environment', () => {
  const rows = [
    `perl -e '%ENV = (P => q{sh}); system(q{${D}P a})'`,
    `node -e "process['env'].P = 'sh'; require('child_process').execSync('${D}P a')"`,
    `node -e "process[\\"env\\"].P = 'sh'; require('child_process').execSync('${D}P a')"`,
  ];
  const allowed: string[] = [];
  for (const role of ['builder', 'reviewer']) for (const c of rows) if (ask(c, role, 'bash', true).allow) allowed.push(`${role}: ${c}`);
  assert.deepEqual(allowed, []);
});
