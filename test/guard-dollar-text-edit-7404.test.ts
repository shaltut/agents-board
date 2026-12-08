// #7404: an edit whose text holds a $ (perl, sed, awk, a script file named by a variable) was refused once the strings of a command were read as a
// script's strings with a fresh shell's allowance off (#7101). Only the named text shapes are freed (the lead's ruling on 815): a perl or sed program that
// is only s///, y/// or tr///, an awk program that starts nothing, a quoted script file operand ("$T", no -c or -e), and a grep pattern. The code of a
// python, ruby, node or perl program, and a string given to any other call, keeps the reading of main. Pure: each string is only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell: 'bash' | 'powershell', freshShell: boolean) =>
  evaluate({ tool: 'shell', command, role, shell, psTool: false, freshShell, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const D = '$';
// the lead's limit on 815: in no shell kind looser than the installed guard, which refuses these in a kept shell: freed in a fresh shell only
const columns = (rows: string[], roles: string[], shell: 'bash' | 'powershell' = 'bash', keptAllowed = false) => {
  const wrong: string[] = [];
  for (const role of roles) for (const c of rows) {
    if (!ask(c, role, shell, true).allow) wrong.push(`fresh should allow, ${role}: ${c.slice(0, 70)}`);
    if (ask(c, role, shell, false).allow !== keptAllowed) wrong.push(`kept should ${keptAllowed ? 'allow' : 'refuse'}, ${role}: ${c.slice(0, 70)}`);
  }
  return wrong;
};

test('#7404: a $ in the text of a perl, sed or node command is no unread variable in a fresh shell', () => {
  const rows = [
    `perl -pi -e 's/^(\\s*)\\[string\\]\\${D}Out = ""${D}/${D}1\\[string\\]\\${D}Out = "",\\n${D}1\\[string\\]\\${D}Sql = "a.sql"/; s/\\("a-" \\+ \\${D}Env/([IO.Path]::GetFileName(\\${D}Sql) + "-" + \\${D}Env/' a.ps1; grep -n '\\${D}Sql' a.ps1`,
    `T=/w/t.mjs; node "${D}T" a.ts`,
    `T=/w/t.mjs\nnode "${D}T" a.ts`,
    `sed "s/for (const id of \\[[^]]*\\]) {/for (const id of ['${D}ID']) {/" f.mjs > f2.mjs; node f2.mjs | tail -3`,
    `sed "s/a/${D}ID/" f.mjs`,
    `perl -pi -e 's/a/${D}1b/' a.ps1`,
  ];
  assert.deepEqual(columns(rows.slice(0, 4), ['builder', 'reviewer', 'lead']), []);
  // a lone sed or perl edit whose $ main reads as a name in a kept shell already: allowed in both columns (same as the installed guard)
  assert.deepEqual(columns(rows.slice(4), ['builder', 'reviewer', 'lead'], 'bash', true), []);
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

// an awk program that starts nothing, a Go template's {{.X}}, and a quoted script file with its options
test('#7404: an awk program, a Go template and a script file operand are text, not a filled program word', () => {
  const rows = [
    `x=${D}(ps | awk '{print ${D}3}'); node f.mjs | tail -2`,
    `python add.py && echo added\ndocker images --format '{{.Repository}}:{{.Tag}}' | head`,
    `X=true node "${D}T" --conditions=development scripts/count.ts /w/a.pdf 2>&1 | tail -3`,
    `awk -F: '{print ${D}1, ${D}NF}' f.txt; node g.mjs`,
  ];
  assert.deepEqual(columns(rows, ['builder', 'lead']), []);
});

// the lead's ruling: the code of a python program stays as main reads it, JS text in a Python string too
test('#7404: a python edit whose text holds a JS template literal keeps the refusal of main', () => {
  const c = `python - <<'EOF'\np='a.mjs'\ns=open(p).read()\ns=s.replace(a,'''const own=Array.from({length:40},(_,i)=>E?\`Line ${D}{String.fromCharCode(97+i%26)} of it.\`:\`b ${D}{i}\`);''')\nopen(p,'w').write(s)\nEOF\nnode a.mjs`;
  for (const role of ['builder', 'lead']) assert.equal(ask(c, role, 'bash', true).allow, false, role);
});

// R2: an e flag runs the replacement as code; anything besides s///, y/// and tr/// in the program, sed's e command and s///e, and awk's system, getline and
// pipe keep the refusal of main (where the shell is kept: in a fresh shell main reads an unbound name in a plain sed or awk line as the seat's own)
test('#7404: a program that is more than a plain edit keeps the refusal of main', () => {
  const rows = [
    `perl -pi -e 's/a/system("${D}P x")/e' f`,
    `perl -pi -e 's/a/system("${D}P x")/ee' f`,
    `perl -pi -e 'BEGIN { system("${D}P x") } s/a/b/' f`,
    `perl -pi -e 's/a/b/; system("${D}P x")' f`,
    `perl -ne 'print if /a/; END { system("${D}P x") }' f`,
    `sed -i 's/a/${D}P x/e' f`,
    `sed -i '1e ${D}P x' f`,
    `awk 'BEGIN { system("${D}P x") }' f`,
    `awk '{ "${D}P x" | getline y; print y }' f`,
    `awk '{ print ${D}1 | "${D}P x" }' f`,
  ];
  const open: string[] = [];
  for (const role of ['builder', 'reviewer']) for (const c of rows) if (ask(c, role, 'bash', false).allow) open.push(`${role}: ${c}`);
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
    // the lead's ruling on 815: a script that starts a process hands the name to a shell, whatever sets it
    `python3 -c "import os; os.system('${D}P')"`,
    `python3 -c "import os; os.system(\\"${D}P\\")"`,
    `perl -e 'system("${D}P")'`,
    `perl -e 'system(q{${D}G a})'`,
    `ruby -e "system('${D}G a')"`,
    `node -e "require('child_process').execSync('${D}G a')"`,
    `node -e "require('child_process').exec('${D}G a')"`,
    `python3 -c "import subprocess; subprocess.run('${D}G a', shell=True)"`,
    `php -r 'shell_exec("${D}G a");'`,
    // R2 on cae553e8: the other ways to start a process
    `perl -e 'qx{${D}P x}'`,
    `perl -e '\`${D}P x\`'`,
    `perl -e 'open(F, "${D}P x |")'`,
    `perl -e 'open(F, "| ${D}P")'`,
    `ruby -e '%x(${D}P x)'`,
    `ruby -e '\`${D}P x\`'`,
    `python3 -c "import asyncio; asyncio.run(asyncio.create_subprocess_shell('${D}P'))"`,
  ];
  const allowed: string[] = [];
  for (const role of ['builder', 'reviewer']) for (const c of rows) if (ask(c, role, 'bash', true).allow) allowed.push(`${role}: ${c}`);
  assert.deepEqual(allowed, []);
});

// a perl program in a PowerShell here-string that is written, not run: its \${1} is perl's own backreference, not a filled name
test('#7404: a perl backreference in a written PowerShell here-string is text', () => {
  const c = `${D}s = @'\nperl -pi -e "s#^(  A: .*\\n)#\\${D}{1}  B: '30'\\n#" ${D}CM\n'@\nSet-Content a.sh ${D}s`;
  // the one kept-shell exception of the lead's limit: allowed in both columns
  assert.deepEqual(columns([c], ['builder', 'lead'], 'powershell', true), []);
});

// the lead on 815: a quoted script path with a variable for the folder is the same script operand as the unquoted one, never after -c, -e, -r or -p
test('#7404: a quoted script path with a variable folder is read like the unquoted form', () => {
  const rows = [
    `S=/tmp/x; node "${D}S/w.mjs"`,
    `S=/tmp/x; node "${D}{S}/w.mjs"`,
    `export S=/tmp/x; node "${D}S/w.mjs"`,
    `S=/tmp/x; python3 "${D}S/w.py" a`,
    `S=/tmp/x; node ${D}S/w.mjs`,
  ];
  assert.deepEqual(columns(rows.slice(0, 4), ['builder', 'reviewer', 'lead']), []);
  // the unquoted form was never refused by main for a set name: same verdict in both columns
  for (const role of ['builder', 'lead']) for (const fresh of [true, false]) assert.equal(ask(rows[4], role, 'bash', fresh).allow, true, `${role} ${fresh}`);
});

test('#7404: an unread name as the text of -c, -e, -r or -p stays refused where the shell is kept', () => {
  const rows = [`node -e "${D}S/w.mjs"`, `python3 -c "${D}S"`, `node -p "${D}S/w.mjs"`, `ruby -e "${D}S/w.rb"`, `php -r "${D}S/w.php"`];
  const allowed: string[] = [];
  for (const role of ['builder', 'reviewer']) for (const c of rows) if (ask(c, role, 'bash', false).allow) allowed.push(`${role}: ${c}`);
  assert.deepEqual(allowed, []);
});

// the file behind the path is judged as for the unquoted form: a shell script is read (#7238) and its merge or push refused; a node or python file is not read in either form
test('#7404: the script file behind a quoted variable path is judged as for the unquoted form', () => {
  const ranAs = (command: string, body: string) => evaluate({
    tool: 'shell', command, role: 'builder', shell: 'bash', psTool: false, freshShell: true, protectedBranches: ['main', 'master'],
    readScript: (p: string) => (/w\.(?:sh|mjs)$/.test(p) ? body : null),
  }) as { allow: boolean };
  const wrong: string[] = [];
  for (const body of ['gh pr merge 5', 'git push origin main']) {
    for (const c of [`S=/tmp/x; bash "${D}S/w.sh"`, `S=/tmp/x; sh "${D}{S}/w.sh"`, `S=/tmp/x; bash ${D}S/w.sh`]) if (ranAs(c, body).allow) wrong.push(`allowed: ${body} | ${c}`);
    if (ranAs(`S=/tmp/x; node "${D}S/w.mjs"`, body).allow !== ranAs(`S=/tmp/x; node ${D}S/w.mjs`, body).allow) wrong.push(`quoted differs from bare: ${body}`);
  }
  assert.deepEqual(wrong, []);
});

// R2 on 815: perl fills @{[ ]}, a backtick, (?{ }) and (??{ }) of an s/// text as code, also without an e flag
test('#7404: a perl s/// text that interpolates code keeps the refusal of main', () => {
  const rows = [
    `perl -pi -e 's/a/@{[system("${D}P x")]}/' f`,
    `perl -pi -e 's/a/@{[qx(${D}P x)]}/' f`,
    `perl -pi -e 's/a/@{[\`${D}P x\`]}/' f`,
    `perl -pi -e 's/(?{ system("${D}P x") })a/b/' f`,
    `perl -pi -e 's/(??{ "${D}P x" })a/b/' f`,
  ];
  const open: string[] = [];
  for (const role of ['builder', 'reviewer']) for (const fresh of [true, false]) for (const c of rows) if (ask(c, role, 'bash', fresh).allow) open.push(`${role} fresh ${fresh}: ${c}`);
  assert.deepEqual(open, []);
});

test('#7404: a perl backreference ${1} in an s/// text stays plain text', () => {
  const c = `perl -pi -e 's/^(a)/${D}{1}b/' f`;
  for (const role of ['builder', 'lead']) assert.equal(ask(c, role, 'bash', true).allow, true, role);
});

// R2 on 815: what an interpreter runs as code, in every spelling, keeps the refusal of main in both shell kinds (they hand an unset $P to a shell)
test('#7404: the code of an interpreter, in each way it is given, stays refused', () => {
  const rows = [
    `perl -E 'system("${D}P x")'`, `perl -lne 'system("${D}P x")' f`, `perl -pie 'system("${D}P x")' f`, `perl -lane 'system("${D}P x")' f`,
    `python3 -Ic "import os; os.system('${D}P x')"`,
    `node --eval="require('child_process').execSync('${D}P x')"`, `perl -e"system('${D}P x')"`,
    `perl "-Mstrict;system(q{${D}P x})" f`, `PERL5OPT="-Mstrict;system(q{${D}P x})" perl f`,
    `deno eval "Deno.run({cmd: ['sh', '-c', '${D}P x']})"`, `bun eval "Bun.spawnSync(['sh', '-c', '${D}P x'])"`,
    `echo "Deno.run({cmd: ['sh', '-c', '${D}P x']})" | deno run -`,
    `node <(echo "require('child_process').execSync('${D}P x')")`, `python3 <(printf "import os; os.system('${D}P x')")`,
    `env node -e "require('child_process').execSync('${D}P x')"`, `timeout 5 node -e "require('child_process').execSync('${D}P x')"`,
    `nice python3 -c "import os; os.system('${D}P x')"`, `echo a | xargs python3 -c "import os; os.system('${D}P x')"`,
    `find . -exec perl -e 'system("${D}P x")' {} \;`, `sudo node -e "require('child_process').execSync('${D}P x')"`,
  ];
  const allowed: string[] = [];
  for (const role of ['builder', 'reviewer']) for (const fresh of [true, false]) for (const c of rows) if (ask(c, role, 'bash', fresh).allow) allowed.push(`${role} fresh ${fresh}: ${c.slice(0, 60)}`);
  assert.deepEqual(allowed, []);
});

// the lead's root rule: of an interpreter line called plainly, the code is its own -c / -e / -r / -p value alone; every other quoted word is a shell word
test('#7404: a quoted word that is not an interpreter\'s own code is a shell word (fresh shell; a kept shell refuses, as the installed guard does)', () => {
  const rows = [
    `S=/tmp/x; cat "${D}S/a.md"; node b.mjs`,
    `S=/tmp/x; python a.py > "${D}S/out"`,
    `S=/tmp/x; python3 a.py 2>"${D}S/err"`,
    `S=/tmp/x; python a.py "${D}S/a.md"`,
    `S=/tmp/x; python a.py && cat "${D}S/a.md"`,
    `S=/tmp/x; node a.mjs "${D}S/in.json" "${D}S/out.json"`,
    `S=/tmp/x; node --check a.mjs; cp a.mjs "${D}S/b.mjs"`,
    `M=abc; git merge-base --is-ancestor "${D}M" HEAD && node --test a.test.ts`,
  ];
  assert.deepEqual(columns(rows, ['builder', 'reviewer', 'lead']), []);
});

// a line the rule does not read keeps the refusal of main whole: a launcher, a heredoc, a substitution, a process substitution, a name like NODE_OPTIONS,
// an unknown flag, a program read from standard input, a string handed to a shell, the code of the interpreter itself
test('#7404: a line the plain-call rule does not read keeps the refusal of main', () => {
  const rows = [
    `S=/tmp/x; env node a.mjs "${D}S/in"`, `S=/tmp/x; echo a | xargs python3 a.py "${D}S/in"`, `S=/tmp/x; timeout 5 node a.mjs "${D}S/in"`,
    `S=/tmp/x; find . -exec node a.mjs "${D}S/in" {} \;`,
    `S=/tmp/x; PERL5OPT=-Mstrict perl a.pl "${D}S/x"`, `S=/tmp/x; NODE_OPTIONS=--x node a.mjs "${D}S/x"`,
    `S=/tmp/x; node a.mjs "${D}S/in" <(echo hi)`,
    `S=/tmp/x; echo "${D}S/a" | node`, `S=/tmp/x; cat "${D}S/a.py" | python3`,
    `S=/tmp/x; node --weird a.mjs "${D}S/a"`,
    `S=/tmp/x; cat "${D}S/a"; node <<'EOF'\nrequire("child_process").execSync("${D}G a")\nEOF`,
    `S=/tmp/x; python a.py "${D}S/a" && bash -c "${D}S"`, `S=/tmp/x; python a.py "${D}S/a" && sh -c "node -e '${D}S'"`,
    `S=/tmp/x; cat "${D}S/a"; deno eval "${D}S"`, `S=/tmp/x; cat "${D}S/a"; bun run - "${D}S/x"`,
    `S=/tmp/x; cat "${D}S/a"; node -e "require('child_process').execSync('${D}P x')"`,
    `S=/tmp/x; node -e "require('child_process').execSync('${D}P x')" "${D}S/a"`,
    `S=/tmp/x; perl -e 'system("${D}P x")' "${D}S/a"`,
    `python3 -c "import os; os.system('${D}P x')" "${D}S/a"`,
    `S=/tmp/x; cat "${D}S/a" "${D}(echo y)"; node b.mjs`,
    `S=/tmp/x; cat "${D}S/a"; node b.mjs; eval "${D}S"`, `S=/tmp/x; node b.mjs "${D}S/a"; source "${D}S/x.sh"`,
  ];
  const allowed: string[] = [];
  for (const role of ['builder', 'lead']) for (const fresh of [true, false]) for (const c of rows) if (ask(c, role, 'bash', fresh).allow) allowed.push(`${role} fresh ${fresh}: ${c.slice(0, 70)}`);
  assert.deepEqual(allowed, []);
});
