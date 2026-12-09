// #7389: PowerShell reads some line ends as blanks: in a .NET call's arguments ([IO.Path]::Combine($env:ProgramData,<newline> 'opencode'))
// and at the start and end of a ( ) group ((<newline>'~/.claude/settings.json')). The guard cut the text there, so the write was never
// tied to the fenced path and was allowed, where the one-line form was refused. A line end among a command's arguments inside a group
// ((Join-Path $env:ProgramData<newline> -ChildPath opencode)) is a parse error in PowerShell: nothing runs, and it is read as before.
// Pure: commands are only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';
import { machineBudget, sized, withinBudgetOrGrowth } from './guard-timing.ts';

const ask = (role: string, command: string, shell: string) => evaluate({ tool: 'shell', command, role, shell, freshShell: true,
  protectedBranches: ['main'], cwd: 'C:/w/p' } as never) as { allow: boolean; reason?: string };
const ROLES = ['builder', 'lead'], SHELLS = ['powershell', 'bash'];

test('#7389: a write to a fenced folder is refused when a .NET call or a ( ) group goes on to the next line', () => {
  const open: string[] = [];
  for (const text of [
    "Set-Content ([IO.Path]::Combine($env:ProgramData,\n 'opencode')) x",
    "Set-Content ([System.IO.Path]::Combine($HOME,\n '.claude', 'settings.json')) x",
    "Set-Content ([IO.Path]::Join($HOME,\n  '.ssh', 'config')) x",
    "Set-Content (\n'~/.claude/settings.json') x",
    "Set-Content (\n'C:\\ProgramData\\opencode\\opencode.json') x",
    'Set-Content (\n  Join-Path $env:ProgramData -ChildPath opencode\n) x',
    "Set-Content -Path (\n  Join-Path $HOME '.claude\\settings.json'\n) -Value x",
    'New-Item -ItemType Directory -Path (\n  [IO.Path]::Combine(\n    $env:ProgramData,\n    "opencode")\n)',
    // R4: with lone CR line ends and a block comment the PowerShell reading changes the text, and the joined groups change it again:
    // both are read, so what PowerShell's own reading refused stays refused beside a split call or group
    "<# c #>Set-Content ([IO.Path]::Combine($env:ProgramData,\r 'opencode')) x",
    "Write-Output <# c #>a\rSet-Content ~/.claude/settings.json x\r$p = ([IO.Path]::Combine(\r'a', 'b'))",
    "$p = (\r'x')\rSet-Content <# c #>~/.claude/settings.json y",
    // R4: CRLF line ends, as a Windows editor saves a .ps1
    "Set-Content ([IO.Path]::Combine($env:ProgramData,\r\n 'opencode')) x", "Set-Content (\r\n'~/.claude/settings.json') x",
    "Set-Content -Path (\r\n  Join-Path $HOME '.claude\\settings.json'\r\n) -Value x",
  ]) for (const role of ROLES) for (const shell of SHELLS) if (ask(role, text, shell).allow) open.push(`${role} ${shell}: ${JSON.stringify(text)}`);
  assert.deepEqual(open, []);
});

test('#7389: the same shapes to a folder outside the fence, and a group that never closes, are read as before', () => {
  const shut: string[] = [];
  for (const text of [
    "Set-Content ([IO.Path]::Combine($env:TEMP,\n 'x.json')) x",
    "Set-Content (\n'C:\\temp\\x.json') x",
    "Set-Content -Path (\n  Join-Path $PWD 'out.txt'\n) -Value x",
    "Write-Output (\n'x'\nSet-Content y.txt z",
    "Write-Output $(\n'a'\n'b')\nSet-Content y.txt z",
  ]) for (const role of ROLES) for (const shell of SHELLS) {
    const v = ask(role, text, shell);
    if (!v.allow) shut.push(`${role} ${shell}: ${JSON.stringify(text)}: ${String(v.reason).slice(0, 60)}`);
  }
  assert.deepEqual(shut, []);
});

test('#7389: the joined reading stays linear in the text', () => {
  const lines = (kb: number) => `${'$p = (\n  [IO.Path]::Combine($env:TEMP,\n (\n$a.b(\n c)\n)))\nSet-Content $p x\n(x.y(\n'.repeat(Math.ceil((kb * 1024) / 70))}`;
  const run = (text: string) => sized((again: number) => evaluate({ tool: 'shell', command: text + ' '.repeat(again), role: 'builder', shell: 'powershell',
    freshShell: true, protectedBranches: ['main'], cwd: 'C:/w/p' } as never), text);
  withinBudgetOrGrowth('#7389 many groups and calls across lines', run(lines(40)), run(lines(10)), machineBudget());
});
