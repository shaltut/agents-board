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

test('#7355: a long script that names a fenced path is held to the fence in linear time', () => {
  // the fence's prefilter passes (a fenced name in the text), then every line is a pipeline with a redirect (200 KB against 50 KB)
  const script = (kb: number) => `cat ${S}\n` + 'a | b > c\n'.repeat(kb * 100);
  const run = (text: string) => sized((again: number) => evaluate({ tool: 'shell', command: 'bash x.sh' + ' '.repeat(again), role: 'builder', shell: 'bash',
    protectedBranches: ['main'], readScript: () => text } as never), text);
  withinBudgetOrGrowth('#7355 long script held to the fence', run(script(200)), run(script(50)), machineBudget());
});
