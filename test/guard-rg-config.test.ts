// #6956: rg prepends every line of the file RIPGREP_CONFIG_PATH names to its own arguments, so a line --pre=./s.sh there runs a
// program on each file it searches, and the guard (which reads rg --pre on the command line) never sees it. Setting the
// variable, however it is spelled, is refused for every role; reading it, and naming it as text, still pass.
// Pure: every string is only asked of the guard.
import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, ROLES } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string) =>
  evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const allowed = (rows: [string, string][], role: string) => rows.filter(([c, s]) => ask(c, role, s).allow).map(([c, s]) => `${role} ${s}: ${c}`);

const SETS: [string, string][] = [
  ['RIPGREP_CONFIG_PATH=c rg x .', 'bash'], ['export RIPGREP_CONFIG_PATH=c; rg x', 'bash'], ['export RIPGREP_CONFIG_PATH=c', 'bash'],
  ['RIPGREP_CONFIG_PATH=c; export RIPGREP_CONFIG_PATH; rg x', 'bash'], ['env RIPGREP_CONFIG_PATH=c rg x', 'bash'],
  ['env "RIPGREP_CONFIG_PATH=c" rg x', 'bash'], ['env RIPGREP_CONFIG_PAT""H=c rg x', 'bash'], ['env RIPGREP_\\CONFIG_PATH=c rg x', 'bash'],
  ['declare -x RIPGREP_CONFIG_PATH=c', 'bash'], ['declare -x RIPGREP_CONFIG_PATH', 'bash'], ['typeset -x RIPGREP_CONFIG_PATH=c', 'bash'],
  ['read RIPGREP_CONFIG_PATH < f; export RIPGREP_CONFIG_PATH', 'bash'], ['printf -v RIPGREP_CONFIG_PATH c', 'bash'],
  ['sh -c "RIPGREP_CONFIG_PATH=c rg x"', 'bash'], ['ripgrep_config_path=c rg x', 'bash'],
  ['$env:RIPGREP_CONFIG_PATH = "c"; rg x', 'powershell'], ['${env:RIPGREP_CONFIG_PATH} = "c"', 'powershell'],
  ['Set-Item env:RIPGREP_CONFIG_PATH c', 'powershell'], ['Set-Item -Path Env:RIPGREP_CONFIG_PATH -Value c', 'powershell'],
  ['New-Item env:RIPGREP_CONFIG_PATH -Value c', 'powershell'], ['[Environment]::SetEnvironmentVariable("RIPGREP_CONFIG_PATH", "c")', 'powershell'],
  ['$env:RIPGREP_CONFIG_PATH="c"', 'powershell'], ['setx RIPGREP_CONFIG_PATH c', 'powershell'],
];

test('#6956: setting RIPGREP_CONFIG_PATH, in any spelling, is refused for every role', () => {
  assert.deepEqual(ROLES.flatMap((role) => allowed(SETS, role)), [], 'these are allowed');
  assert.match(ask(SETS[0][0], 'builder', 'bash').reason ?? '', /RIPGREP_CONFIG_PATH/);
});

test('#6956: reading it, naming it as text, and rg itself still pass', () => {
  const ok: [string, string][] = [
    ['echo $RIPGREP_CONFIG_PATH', 'bash'], ['echo "${RIPGREP_CONFIG_PATH:-none}"', 'bash'], ['rg RIPGREP_CONFIG_PATH kit', 'bash'],
    ['grep -n RIPGREP_CONFIG_PATH kit/guard/core.mjs', 'bash'], ['cb log 1 "RIPGREP_CONFIG_PATH=c rg x is now refused"', 'bash'],
    ['rg x .', 'bash'], ['rg --no-config x .', 'bash'], ['$env:RIPGREP_CONFIG_PATH', 'powershell'], ['Get-Item env:RIPGREP_CONFIG_PATH', 'powershell'],
    ['if ($env:RIPGREP_CONFIG_PATH -eq $null) { rg x }', 'powershell'], ['[ "$RIPGREP_CONFIG_PATH" = c ] && echo y', 'bash'],
  ];
  assert.deepEqual(allowed(ok, 'builder').length, ok.length, JSON.stringify(ok.filter(([c, s]) => !ask(c, 'builder', s).allow)));
});

test('#6956: long text naming the variable is judged in linear time', () => {
  for (const c of ['echo ' + '$RIPGREP_CONFIG_PATH '.repeat(20000), 'rg ' + 'RIPGREP_CONFIG_PATH '.repeat(20000), 'export ' + 'x '.repeat(40000) + 'RIPGREP_CONFIG_PATH']) {
    const t = cpuNow();
    ask(c, 'builder', 'bash');
    assert.ok(cpuNow() - t < 3000, `${c.slice(0, 30)}... took ${Math.round(cpuNow() - t)} ms`);
  }
});
