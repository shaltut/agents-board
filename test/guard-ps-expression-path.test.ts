// #6947: PowerShell passes an expression's value as the argument, so Get-Content ('.e'+'nv') reads the env file and
// Set-Content ('.claude/settings'+'.json') x writes a fenced file. The guard read the pieces as written and saw neither name. The bash twins
// (cat $(echo .env), cat "$(printf .e)nv") are refused on main. Where the line is not bash, it is now also judged with PowerShell's literal
// expressions folded: 'a'+'b' joined, ('x') and $('x') unwrapped, and a $('x') inside a double-quoted string put in its place. Only quoted
// literals fold: a variable or a call (Join-Path) is no value the guard knows, as $f is not for bash. From R2's PR 547 review. Pure.
import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, shell?: string) =>
  evaluate({ tool: 'shell', command, role: 'builder', shell, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const Q = "'";
const lit = (s: string) => `${Q}${s}${Q}`;

test('#6947: a secret or fenced path spelled as a PowerShell literal expression is read as its value', () => {
  const refused = [
    `Get-Content (${lit('.e')}+${lit('nv')})`, `Get-Content $(${lit('.e')}+${lit('nv')})`, `Get-Content "$(${lit('.e')})nv"`,
    `Set-Content (${lit('.claude/settings')}+${lit('.json')}) x`, `cat (${lit('.e')} + ${lit('nv')})`, `gc ("." + "env")`,
    `Get-Content ((${lit('.e')})+${lit('nv')})`, `Get-Content -Path (${lit('.e')}+${lit('n')}+${lit('v')})`, `type ($(${lit('.e')})+"nv")`,
    `Add-Content (${lit('.claude/')}+${lit('settings.json')}) x`,
  ];
  const open: string[] = [];
  for (const shell of [undefined, 'powershell']) for (const c of refused) if (ask(c, shell).allow) open.push(`${shell}: ${c}`);
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6947: ordinary expressions pass, and bash reads quotes and + as it always did', () => {
  const ok = [`Get-Content (${lit('README.md')})`, `Get-Content (Join-Path src x.ts)`, `Get-Content (${lit('src/')}+${lit('x.ts')})`, `Get-Content "$(${lit('a')})b.md"`,
    `Get-Content $f`, `Write-Output (${lit('.e')} + ${lit('x')})`];
  const open: string[] = [];
  for (const shell of [undefined, 'powershell']) for (const c of ok) { const r = ask(c, shell); if (!r.allow) open.push(`${shell}: ${c}: ${r.reason}`); }
  for (const c of [`echo ${lit('.e')}+${lit('nv')}`, `git commit -m ${lit('read .e')}+${lit('nv first')}`]) { const r = ask(c, 'bash'); if (!r.allow) open.push(`bash: ${c}: ${r.reason}`); }
  assert.deepEqual(open, [], 'these are refused');
});

test('#6947: long runs of quoted pieces, groups and substitutions are folded in linear time', () => {
  const started = cpuNow();
  for (const c of [`Get-Content ${`(${lit('a')}+`.repeat(20000)}`, `"${`$(${lit('a')})`.repeat(20000)}`, `${lit('a')}+`.repeat(30000), `"$(${Q}`.repeat(30000), `$(`.repeat(30000),
    // PR 557 review (R2): a double quote, then $('"') many times with no closing quote: each " inside the single-quoted piece restarted a scan
    `cb log 1 "${`$(${Q}"${Q})`.repeat(50000)}`, `Get-Content "${`$(${Q}"${Q})`.repeat(50000)}`])
    ask(c, 'powershell');
  assert.ok(cpuNow() - started < 6000, `took ${cpuNow() - started} ms`);
});
