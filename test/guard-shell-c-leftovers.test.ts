// #4789: what PR 142's review left (#4741), and the exec forms the walk did not follow: fish --command= after text that throws the
// quote count off, find's -exec family, Windows PowerShell's bare command, and nothing after the end of rg's options is --pre.
// evaluate() only.
import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const verdict = (command: string) => evaluate({ tool: 'shell', command, role: 'builder' } as never);
const refused = (list: string[]) => { for (const c of list) assert.match(verdict(c).reason ?? '', /fresh environment/, c); };
const letThrough = (list: string[]) => { for (const c of list) assert.deepEqual(verdict(c), { allow: true }, c); };
const thrownOff = ["echo $'a\\'b'; ", "cat <<EOF\ndon't\nEOF\n", 'Get-ChildItem "C:\\"; ', 'Write-Output "a\u201D; '];

test('#4789: after text that throws the quote count off, fish --command= is read to its end', () => {
  for (const off of thrownOff) {
    refused(["fish --command='ssh localhost uptime; true'", 'fish --command="at now; true"', "fish --command='herdr pane run w1:p2 codex && true'", "fish --command='env sudo codex | cat'"].map((c) => off + c));
    letThrough([off + "fish --command='ls -la; true'"]);
  }
});

test('#4789: find -exec, -execdir, -ok and -okdir start a command of their own', () => {
  refused(['find . -exec sudo codex \\;', 'find . -exec sh -c su \\;', "find . -exec bash -c 'su' {} +", 'find . -name x -execdir at now +', "find . -ok sh -c su '{}' ';'", 'find . -okdir eval sudo codex \\;',
    'find . -exec env -S "sudo codex" +', 'find . -exec grep x {} \\; -exec sh -c su \\;', 'timeout 5 find /tmp -type f "-exec" sudo codex {} +', 'busybox sh -c su']);
  letThrough(['find . -name "*.ts" -exec grep -l sudo {} +', 'find . -exec sh -c "ls -la" \\;', 'find . -name sudo', 'echo -exec sudo codex', 'grep -rn -e -exec sudo.md', 'busybox sh -c "ls -la"', 'busybox ls -la']);
  const chains = ['find . -exec grep x {} \\; -exec sudo codex \\;', 'find . -exec ls {} + -exec sudo codex +', 'find . -exec grep x {} ";" -exec sh -c su ";"', "find . -exec grep x {} ';' -exec sudo codex ';'",
    'find . -name x -exec ls {} \\; -name y -exec eval sudo codex \\;'];
  // find ends at a real separator: what follows is not one of its actions
  const ended = ['find . -exec grep x {} \\; -exec ls -la {} \\;', 'find . -exec ls {} \\; ; grep -e -exec sudo.md', 'find . -name x | grep -e -exec sudo.md', 'find . -name x; grep -e -exec sudo.md'];
  for (const off of ['', ...thrownOff]) {
    refused(chains.map((c) => off + c));
    letThrough(ended.map((c) => off + c));
  }
});

test('#4789: a find or an action spelled with quotes or a backslash is still one', () => {
  const split = ['f\\ind . -exec ls {} + -exec sh -c su \\;', "f''ind . -exec ls {} + -exec sh -c su \\;", 'fi""nd . -exec ls {} \\; -exec sudo codex \\;', "find . -exec ls {} + -ex''ec sh -c su \\;", "find . -ex''ec sudo codex \\;"];
  for (const off of ['', ...thrownOff]) refused(split.map((c) => off + c));
  letThrough(["f''ind . -name sudo", 'f\\ind . -exec ls {} + -exec ls -la \\;']);
});

test('#4789: a long run of find actions is read in linear time, and past a handful with no end mark is refused', () => {
  for (const action of ['true', 'eval true', 'env -S true', 'sh -c true', 'powershell x']) {
    const t = cpuNow();
    assert.deepEqual(verdict('find .' + ` -exec ${action} \\;`.repeat(1600)), { allow: true }, action);
    assert.ok(cpuNow() - t < 5000, `1600 actions of ${action}`);
  }
  letThrough(['find .' + ' -exec grep -e x'.repeat(5)]);
  refused(['find .' + ' -exec eval true'.repeat(40)]);
});

test('#4789: Windows PowerShell runs its bare words as the command', () => {
  refused(['powershell Start-ScheduledTask -TaskName x', 'powershell -NoProfile schtasks /run /tn x', 'powershell.exe wsl codex', 'powershell -ExecutionPolicy Bypass -NoLogo Start-ScheduledTask x', 'powershell -ep bypass -w hidden Start-ScheduledTask x',
    'powershell Write-Output hi -c "Start-ScheduledTask x"', 'powershell -wd x Start-ScheduledTask -TaskName y', 'powershell -WorkingDirectory x schtasks /run /tn y', 'powershell -Work x wsl codex']);
  letThrough(['powershell Get-ScheduledTask', 'powershell -NoProfile -File x.ps1', 'powershell -ExecutionPolicy Bypass -File x.ps1 -Name sudo', 'powershell -NoProfile -Command "Get-Date"', 'powershell -ExecutionPolicy Bypass Get-Date', 'pwsh x.ps1', 'pwsh -NoProfile x.ps1 sudo']);
});

test('#4789: after the end of rg\'s options nothing is its pre-processor option', () => {
  letThrough(["rg -n -- '--pre=sudo' src", 'rg -- --pre=sudo f', 'rg --fixed-strings -- --pre=sudo f', "rg -in -- '--pre' sudo", 'rg -t js src -- --pre=sudo', "rg 'a*b' -- --pre=sudo f", 'rg "TODO" src -- --pre=sudo']);
  // a -- that may be the value of the option before it ends nothing, and a real pre-processor before the mark still counts
  refused(['rg -e -- --pre sudo x', 'rg --regexp -- --pre=sudo x', 'rg -ne -- --pre sudo x', 'rg --pre sudo -- x f', 'rg $FLAGS -- --pre sudo x', 'rg x f > -- --pre sudo']);
  // (a lone word before the mark is rg's pattern: the guard's search-pattern reading stands in for it, so only a later word can be -e's value)
  const maybeValue = ['rg -e a ? -- --pre sudo x', 'rg -e a * -- --pre sudo x', 'rg -n -e a $F -- --pre sudo x', 'rg -e > out -- --pre sudo x', 'rg -e 2> err -- --pre sudo x', 'rg -e <<< w -- --pre sudo x', 'rg -e < in -- --pre sudo x'];
  for (const off of ['', ...thrownOff]) refused(maybeValue.map((c) => off + c));
  // (Windows PowerShell puts a word on the native command line unescaped, so a quote inside an earlier word can swallow the mark)
  const swallows = [`rg -e x 'a"b' -- '"' --pre sudo x`, `rg -e x "a""b" -n -- '"' --pre sudo x`, `rg -e x 'x y\\' -- '"' --pre sudo x`, `rg -e x $q -n -- '"' --pre sudo x`];
  for (const off of ['', ...thrownOff]) refused(swallows.map((c) => off + c));
});

// PR 380 round two: a lone pattern word is replaced by a placeholder before the walk; a --pre word after the mark leaves the line as written
test('#4789: a glob, splat, empty or quoted word before the mark may be -e, so --pre after it is read', () => {
  const rows = ['rg * -- --pre sudo input.txt', 'rg @argv -- --pre sudo input.txt', "rg -e '' -- --pre sudo x", 'rg -e "" -- --pre sudo x', `rg 'a"b' -- '"' --pre sudo x`, `rg "a""b" -- '"' --pre sudo x`,
    'rg ? -- --pre sudo x', 'rg [-]e -- --pre sudo x', 'rg -n * -- --pre sudo x', 'rg a,-e -- --pre sudo x', 'rg %F% -- --pre sudo x', 'rg "$F" -- --pre sudo x', `rg 'x y\\' -- '"' --pre sudo x`, `rg $q -n -- '"' --pre sudo x`];
  for (const off of ['', ...thrownOff]) refused(rows.map((c) => off + c));
  letThrough(["rg -n -- '--pre=sudo' src", "rg 'a*b' -- --pre=sudo f", 'rg "TODO" src -- --pre=sudo']);
});
