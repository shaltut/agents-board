// #7355: a shell or PowerShell script file the guard reads (bash x.sh, ./x.sh, pwsh x.ps1) was held to the seat-variable, push and
// lead-only rules but never to the fence, so a script whose text writes .claude/settings.json (the hook settings) ran for a builder,
// where the same write in bash -c is refused. A script file's text is now held to the fence as bash -c's (pwsh -c's) is. Files other
// languages run (python3 x.py, node x.mjs) are not read here: that reader is #7026's. Pure: every script is only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';
import { machineBudget, sized, withinBudgetOrGrowth } from './guard-timing.ts';

const ask = (command: string, body: string, shell = 'bash') => (evaluate({ tool: 'shell', command, role: 'builder', shell, protectedBranches: ['main'],
  readScript: () => `${body}\n` } as never) as { allow: boolean }).allow;
const S = '.claude/settings.json';

test('#7355: a shell or PowerShell script file that writes a fenced path is refused, as the same write in bash -c is', () => {
  const open: string[] = [];
  for (const [command, body, shell] of [
    ['bash x.sh', `echo '{}' > ${S}`], ['sh x.sh', `cp /tmp/a ${S}`], ['bash x.sh', `cd sub\nrm -rf ~/.claude-board`], ['./x.sh', `#!/bin/bash\ntee ${S} < /tmp/a`],
    ['bash x.sh', 'echo x > .agents/skills/a/SKILL.md'], ['bash x.sh', 'echo x >> ~/.bashrc'], ['bash x.sh', 'cp a ~/.codex/config.toml'],
    ['pwsh -File x.ps1', `Set-Content ${S} '{}'`], ['pwsh x.ps1', 'Remove-Item -Recurse ~/.claude-board'],
    ['pwsh -File x.ps1', `Set-Content ${S} '{}'`, 'powershell'], ['./x.ps1', `Copy-Item a ${S}`, 'powershell'],
  ]) if (ask(command, body, shell)) open.push(`${command}: ${body}`);
  assert.deepEqual(open, []);
});

test('#7355: a script file that only reads a fenced path, names one in text, writes elsewhere or is only checked (bash -n) is allowed as before', () => {
  const shut: string[] = [];
  for (const [command, body, shell] of [
    ['bash x.sh', `cat ${S}`], ['bash x.sh', `echo "see ${S}"`], ['bash x.sh', 'echo x > out.log\ncp a b'], ['bash x.sh', `grep -n hooks ${S}`],
    ['pwsh -File x.ps1', `Get-Content ${S}`], ['pwsh -File x.ps1', "Set-Content out.json '{}'", 'powershell'],
    ['bash -n x.sh', `echo '{}' > ${S}`], ['sh -n x.sh', `cp a ${S}`],
  ]) if (!ask(command, body, shell)) shut.push(`${command}: ${body}`);
  assert.deepEqual(shut, []);
});

// a long script's text is asked for a fenced path line by line (each line once per pass of the fence): a write on any line of it, or
// one a variable set lines before carries there, is still refused
const PAD = 'echo pad\n'.repeat(300);
test('#7355: a long script or command that writes a fenced path is still refused, on any line', () => {
  const open: string[] = [];
  const opencode = "Set-Content (Join-Path $env:ProgramData -ChildPath 'opencode\\opencode.json') x";
  for (const [command, body, shell] of [
    ['bash x.sh', `${PAD}cp /tmp/a ${S}\n${PAD}`], ['bash x.sh', `d=~/.claude\n${PAD}cp /tmp/a "$d/settings.json"`],
    ['pwsh -File x.ps1', `${PAD}${opencode}`], ['pwsh -File x.ps1', `${PAD}${opencode}`, 'powershell'],
    // #7388 read line by line: jq made another program lines above keeps every filter, as in a short text
    ['bash x.sh', `jq() { cp x "$1"; }\n${PAD}jq '.claude/settings.json'\n`], ['bash x.sh', `alias jq='cp x'\n${PAD}jq '.c*/settings.json'\n`],
    ['bash x.sh', `hash -p /bin/cp jq\n${PAD}jq '.claude/settings.json'\n`],
  ]) if (ask(command, body, shell)) open.push(`${command}: ${body.slice(-80)}`);
  const typed = (command: string, shell: string) => (evaluate({ tool: 'shell', command, role: 'builder', shell, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;
  if (typed(`${PAD}cp /tmp/a ${S}`, 'bash')) open.push('typed: a long command that copies to the hook settings');
  if (typed(`${PAD.replaceAll('echo', 'Write-Output')}${opencode}`, 'powershell')) open.push('typed: Join-Path to the machine-wide OpenCode folder');
  assert.deepEqual(open, []);
});

test('#7355: a long script of the shape that runs every reading of the fence is read in linear time', () => {
  // a header with a default, a replacement, a filled variable, a cd, a ../ path, a glob, an interpreter's code, a $'..' string, a
  // continued line and a ) . gap; then many lines that hold a .c... word (40 KB against 10 KB)
  const head = 'R=/tmp/r0\nn=${N:-0}; p=${R}/out; q=${n/x/y}\ncd "$p"\nfor f in "$p"/*.txt; do grep -c x "$f" || true; done\n' +
    "node -e 'console.log(1)' \\\n  \"$n\" | tr $'\\t' ' '\nls $(pwd) .\ncp ../a ../b\n";
  const script = (kb: number) => { let s = head; for (let k = 1; s.length < kb * 1000; k++) s += `gh pr view ${k} --json comments --jq '.comments | length' > out/c.${k}.txt\n`; return s; };
  const run = (text: string) => sized((again: number) => evaluate({ tool: 'shell', command: 'bash x.sh' + ' '.repeat(again), role: 'lead', shell: 'bash',
    protectedBranches: ['main'], readScript: () => text } as never), text);
  withinBudgetOrGrowth('#7355 long script of every reading', run(script(40)), run(script(10)), machineBudget());
});

test('#7355: a long script that names a fenced path is held to the fence in linear time', () => {
  // the fence's prefilter passes (a fenced name in the text), then every line is a pipeline with a redirect (200 KB against 50 KB)
  const script = (kb: number) => `cat ${S}\n` + 'a | b > c\n'.repeat(kb * 100);
  const run = (text: string) => sized((again: number) => evaluate({ tool: 'shell', command: 'bash x.sh' + ' '.repeat(again), role: 'builder', shell: 'bash',
    protectedBranches: ['main'], readScript: () => text } as never), text);
  withinBudgetOrGrowth('#7355 long script held to the fence', run(script(200)), run(script(50)), machineBudget());
});

// R4 (#2550): an interpreter the command names (bash FILE) says the file is shell text whatever its name; only the shell reading of the file's text
// may depend on the interpreter, never on the filename. The interpreter and the body are held fixed, the filename varies.
test('#7355: a file bash is told to run is held to the fence whatever its name', () => {
  const open: string[] = [];
  for (const name of ['x.sh', 'x.txt', 'x.py', 'x.ps1', 'x.conf', 'x.tmpl', '.hidden', 'run.d/x.cfg', 'x.1', 'x'])
    for (const body of [`echo '{}' > ${S}`, `cp /tmp/a ${S}`, 'echo x >> ~/.bashrc'])
      for (const command of [`bash ${name}`, `bash ./${name}`, `cd sub && bash ${name}`, `cat a | bash ${name}`])
        if (ask(command, body)) open.push(`${command}: ${body}`);
  assert.deepEqual(open, []);
});

test('#7355: an explicit bash on a file with another name only checked (bash -n), read or written elsewhere is allowed as before', () => {
  const shut: string[] = [];
  for (const [command, body] of [['bash -n x.txt', `echo '{}' > ${S}`], ['bash x.txt', `cat ${S}`], ['bash x.py', 'echo x > out.log'], ['bash x.tmpl', `echo "see ${S}"`]])
    if (!ask(command, body)) shut.push(`${command}: ${body}`);
  assert.deepEqual(shut, []);
});

// R4 (#2557): every shell the command names carries, not only bash (sh, zsh, dash, ksh, source, .), and a second call of the same file that names
// no interpreter (./x.txt) must not hide the one that does
test('#7355: a file any shell is told to run is held to the fence whatever its name, and a plain call of it beside does not hide that', () => {
  const open: string[] = [];
  for (const name of ['x.txt', 'x.py', 'x.ps1', 'x.conf', '.hidden', 'x'])
    for (const body of [`echo '{}' > ${S}`, 'echo x >> ~/.bashrc'])
      for (const command of ['sh', 'zsh', 'dash', 'ksh', 'source', '.'].map((s) => `${s} ./${name}`)
        .concat([`sh ${name}`, `cd sub && sh ${name}`, `cat a | sh ${name}`, `./${name}; sh ./${name}`, `sh ./${name}; ./${name}`, `bash ./${name}; sh ./${name}`]))
        if (ask(command, body)) open.push(`${command}: ${body}`);
  assert.deepEqual(open, []);
});

test('#7355: sh on a file only checked (sh -n), read or written elsewhere is allowed as before', () => {
  const shut: string[] = [];
  for (const [command, body] of [['sh -n x.txt', `echo '{}' > ${S}`], ['sh x.txt', `cat ${S}`], ['zsh x.py', 'echo x > out.log'], ['source x.tmpl', `echo "see ${S}"`], ['. x.txt', 'cp a b']])
    if (!ask(command, body)) shut.push(`${command}: ${body}`);
  assert.deepEqual(shut, []);
});

// R4 (#2563): pwsh -File names PowerShell for the file whatever its name (pwsh tries other extensions off Windows), from a bash or a PowerShell hook,
// and a plain call of the same file beside it must not hide that
test('#7355: a file pwsh is told to run (-File) is held to the fence whatever its name, from either hook shell', () => {
  const open: string[] = [];
  for (const shell of ['bash', 'powershell'])
    for (const name of ['x.txt', 'x.sh', 'x.py', 'x.conf', 'x.ps1', 'x'])
      for (const body of [`Set-Content ${S} '{}'`, 'Remove-Item -Recurse ~/.claude-board'])
        for (const command of [`pwsh -File ${name}`, `pwsh -NoProfile -File ./${name}`, `cd sub; pwsh -f ${name}`, `./${name}; pwsh -File ./${name}`, `pwsh -File ./${name}; ./${name}`])
          if (ask(command, body, shell)) open.push(`${shell}: ${command}: ${body}`);
  assert.deepEqual(open, []);
});

test('#7355: pwsh -File on a harmless file, a file only checked or read, or written elsewhere is allowed as before', () => {
  const shut: string[] = [];
  for (const shell of ['bash', 'powershell'])
    for (const [command, body] of [['pwsh -File x.txt', `Get-Content ${S}`], ['pwsh -File x.py', "Set-Content out.json '{}'"], ['pwsh -File x.conf', 'Write-Output hi'], ['pwsh -File x.tmpl', 'Get-ChildItem']])
      if (!ask(command, body, shell)) shut.push(`${shell}: ${command}: ${body}`);
  assert.deepEqual(shut, []);
});
