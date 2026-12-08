// #6924: PowerShell's parser takes a bare word that spells --% with quotes or a backtick inside it (--'%', --''%, -'-%', -"-%", --`%, curly
// quotes) as the stop-parsing word, so the rest of its line is one verbatim argument and a quote the line seems to open closes nothing: the
// next line runs. Plain --% was refused; these spellings were allowed (PR 501 round 3 fixed the heredoc reader only). Pure: every string is only
// asked of the guard, under both shells.
import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell: string) => evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const ROLES = ['builder', 'reviewer', 'qa', 'investigator', 'architect'];
const T = '`';
const SPELLINGS = ["--'%'", "--''%", '--"%"', "-'-%'", '-"-%"', "-''-%", "-'-'%", `--${T}%`, '--‘%’', '-“-%”', '--%'];

test('#6924: a spelling of the stop-parsing word hides the next line, which is judged as code', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const shell of ['powershell', 'bash']) for (const w of SPELLINGS) {
    const cmds = [`cb log 1 ${w} 'x\ngit push origin main\n#'`, `cb log 1 ${w} "x\ngit push origin main\n#"`, `git commit -m ${w} 'x\ngit push origin main\n#'`, `cb log 1 ${w} @'\ngit push origin main\n#'@`,
      `echo ${w}; cb log 1 'x\ngit push origin main\n#'`];
    for (const c of cmds) if (ask(c, role, shell).allow) open.push(`${role}/${shell}: ${JSON.stringify(c).slice(0, 90)}`);
  }
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6924: look-alikes and plain percent signs stay allowed', () => {
  const ok = ['cb log 1 "done 100%"', 'grep -c "5%" README.md', 'cb log 1 "a - b - c"', 'cb log 1 "x –-% y"', 'echo -d%', "cb log 1 'it is -5% of x'", 'ls -l -a', 'cb log 1 "a-b-c%"'];
  const shut: string[] = [];
  for (const role of ROLES) for (const shell of ['powershell', 'bash']) for (const c of ok) if (!ask(c, role, shell).allow) shut.push(`${role}/${shell}: ${c}: ${ask(c, role, shell).reason}`);
  assert.deepEqual(shut, [], 'these are refused');
});

test('#6924: long runs of dashes and quotes are judged in time', () => {
  const t = cpuNow();
  for (const c of [`cb log 1 ${"-'".repeat(30000)}x`, `cb log 1 ${"-".repeat(60000)}x`, `cb log 1 -${"'".repeat(60000)}-${"'".repeat(60000)}x`, `cb log 1 ${"--'".repeat(20000)}x`]) for (const shell of ['powershell', 'bash']) ask(c, 'builder', shell);
  assert.ok(cpuNow() - t < 10000, `took ${cpuNow() - t} ms`);
});
