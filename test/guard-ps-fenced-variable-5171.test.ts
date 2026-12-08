// #5171: a fenced path held in a PowerShell variable was written past the fence ($a='x','.claude/settings.json'; Remove-Item
// $a): the fence read only the written word, $a, and #7010's reading of a variable knows bash's name=value only. A PowerShell
// variable the command itself sets (an assignment, a typed or scoped one, +=, a foreach loop word, Set-Variable) is read as
// unknown, so a write through it is refused where the command names a fenced path. Set-Location into ~/.config then a
// relative write (the card's second shape) is refused on main already; its rows pin it. A repo's .gemini stays open (review
// 68-I1: only ~/.gemini is agy's config). Pure: every string is only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string) =>
  (evaluate({ tool: 'shell', command, role, shell, freshShell: true, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;
const SHELLS = ['powershell', undefined];
const F = '.claude/settings.json';

test('#5171: a write through a PowerShell variable the command sets, where it names a fenced path, is refused', () => {
  const open: string[] = [];
  for (const c of [
    // the card's rows
    `$a='x','${F}'; Remove-Item $a`, `$a = 'x', '${F}'; rm $a`,
    // one value, an array, a named parameter, other writers, the home folder
    `$a='${F}'; Remove-Item $a`, `$a=@('x','${F}'); Remove-Item -Path $a`, `$a="${F}"; Set-Content $a 'x'`,
    `$a='x','${F}'; Set-Content -Path $a -Value y`, `$a='~/${F}'; Remove-Item $a`, `$p="$HOME/${F}"; Set-Content $p x`,
    `$t='${F}'; Copy-Item x.json $t`, `$t='${F}'; Move-Item x.json -Destination $t`, `$a='${F}'; Clear-Content $a`,
    // typed, scoped, braced, appended, a loop word, Set-Variable
    `[string[]]$a = 'x', '${F}'; Remove-Item $a`, `$script:a='${F}'; Remove-Item $script:a`, `\${a}='${F}'; Remove-Item \${a}`,
    `$a = @(); $a += '${F}'; Remove-Item $a`, `foreach ($f in 'x', '${F}') { Remove-Item $f }`,
    `Set-Variable a '${F}'; Remove-Item $a`, `Set-Variable -Name a -Value '${F}'; Remove-Item $a`,
    // the name case-blind, splatting, Set-Variable's short names and New-Variable, more writers
    `$A='${F}'; Remove-Item $a`, `$p=@{Path='${F}'}; Remove-Item @p`, `$a='x','${F}'; Remove-Item @a`, `set a '${F}'; Remove-Item $a`,
    `sv a '${F}'; Remove-Item $a`, `New-Variable a '${F}'; Remove-Item $a`, `nv -Name a -Value '${F}'; Remove-Item $a`,
    `$a='${F}'; 'x' | Out-File $a`, `$a='${F}'; Add-Content $a x`, `$a='${F}'; 'x' | Tee-Object -FilePath $a`,
    `$a='${F}'; Copy-Item x -Destination $a`, `$a='${F}'; echo x > $a`,
    // a computed value is no literal, though it starts with a word (R3 on b01aad13): it is set at run time
    `$p = Join-Path ~ ${F}; Set-Content $p x`, `$p = Join-Path $HOME '${F}'; Remove-Item $p`, `$f = Get-ChildItem ${F}; Remove-Item $f`,
    `$p = '~' + '/${F}'; Remove-Item $p`, `$p = x ${F}; Remove-Item $p`,
    // ...a bare word is a command run without arguments, and a value that goes on into a pipeline is its output (R3 on 14516cf0)
    `$p = Get-Clipboard; Remove-Item $p; Get-Content ${F}`, `$p = Get-Clipboard | Out-String; Remove-Item $p; Get-Content ${F}`,
    `$p = 'x' | Out-String; Remove-Item $p; Get-Content ${F}`, `$p = 'a', 'b' | % { $_ }; Set-Content $p y; Get-Content ${F}`,
    // ...and a list is never a literal: an array added to or piped on is computed (R3 on 75a5f170; lead: one quoted string or number only)
    `$p = @('x') + @(Get-Content list.txt); Remove-Item $p; Get-Content ${F}`, `$p = @('x') | Sort-Object; Set-Content $p y; Get-Content ${F}`,
    `$p = 'x', 'y'; Remove-Item $p; Get-Content ${F}`,
    // the card's second shape: refused on main already
    `Set-Location ~/.config; Set-Content opencode/opencode.json '{}'`, `cd ~/.config; Remove-Item opencode/opencode.json`,
    `sl ~/.config; ni opencode/opencode.json -Force`,
  ]) for (const role of ['builder', 'reviewer']) for (const shell of SHELLS) if (ask(c, role, shell)) open.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  assert.deepEqual(open, []);
});

test('#5171: ordinary variables, a fenced file only read, and a repo .gemini stay allowed', () => {
  const shut: string[] = [];
  for (const c of [
    `$files = Get-ChildItem *.ts; Remove-Item $files`, `$a='x','y'; Remove-Item $a`, `$n = 3; Remove-Item "out$n.txt"`,
    `$a='${F}'; Get-Content $a`, `$a = '${F}'; Get-Content $a; Remove-Item tmp.txt`, `Set-Location src; Set-Content a.txt x`,
    `foreach ($f in Get-ChildItem *.log) { Remove-Item $f }`, `Set-Content .gemini/styleguide.md x`,
    // a fenced file read into a variable's literal target: the literal is its value, as #7010 reads bash
    `$out='report.txt'; Get-Content ${F} > $out`, `$p = Join-Path src a.txt; Set-Content $p x`, `$n = 1 + 2; Remove-Item "out$n.txt"`,
    `$d = Get-Date; Remove-Item "log-$d.txt"`, `$n = 3; Remove-Item "out$n.txt"; Get-Content ${F}`, `$out = 'a.txt'; Get-Content ${F} | Set-Content b.txt; Remove-Item $out`,
  ]) for (const shell of SHELLS) if (!ask(c, 'builder', shell)) shut.push(`${shell ?? 'unnamed'}: ${c}`);
  assert.deepEqual(shut, []);
});
