// #7170: Start-Process (saps, start) hands its -ArgumentList, or its second positional argument, to the program it starts, so
// Start-Process cmd -ArgumentList '/c gh pr merge 5' runs cmd /c gh pr merge 5. The launch is now also read as that program typed
// with those words (a list joined with spaces, as PowerShell joins it), where the line may be PowerShell. A reading beside the
// others, so it only adds refusals. Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string) => (evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;
const SHELLS = ['powershell', undefined];

test('#7170: a launcher handing a shell an argument string that merges or pushes is refused', () => {
  const open: string[] = [];
  for (const c of [
    // (the card's "/c g$x push origin HEAD:main" is read as cmd /c g$x push ..., which main allows typed too: #7128's family)
    "Start-Process cmd -ArgumentList '/c gh pr merge 5'", 'Start-Process cmd -ArgumentList "/c gh p$x merge 5"', "Start-Process cmd.exe -ArgumentList '/c gh pr merge 5'",
    "Start-Process bash -ArgumentList '-c \"gh pr merge 5\"'", "saps cmd -ArgumentList '/c gh pr merge 5'", "start cmd '/c gh pr merge 5'",
    "Start-Process cmd '/c gh pr merge 5'", "Start-Process -FilePath cmd -ArgumentList '/c gh pr merge 5'", "Start-Process -ArgumentList '/c gh pr merge 5' cmd",
    "Start-Process cmd -ArgumentList '/c','gh pr merge 5'", "Start-Process cmd -ArgumentList @('/c','gh','pr','merge','5')", "Start-Process cmd -Args '/c gh pr merge 5' -Wait",
    "Start-Process cmd -ArgumentList:'/c gh pr merge 5'", "Start-Process cmd -NoNewWindow -ArgumentList '/c gh pr merge 5' -WindowStyle Hidden",
    "Start-Process \"cmd\" -ArgumentList '/c gh pr merge 5'", "Get-Date; Start-Process cmd -ArgumentList '/c gh pr merge 5'",
    // PowerShell's common parameters (seen in PR 679's list)
    "Start-Process cmd -ArgumentList '/c gh pr merge 5' -ErrorAction Stop", "Start-Process cmd -Verbose -ArgumentList '/c gh pr merge 5' -OutVariable p",
    // R2 on 7de9c248: a launch the reading cannot spell out is refused when its program is a shell, gh, git or az, or not known
    "Start-Process cmd -ArgumentList '/c gh pr merge 5' -NoNewWindow:$true", "Start-Process cmd -ArgumentList '/c gh pr merge 5' -Environment @{a='b'}",
    "$a='/c gh pr merge 5'; Start-Process cmd -ArgumentList $a", "Microsoft.PowerShell.Management\\Start-Process cmd '/c gh pr merge 5'", ". saps cmd '/c gh pr merge 5'",
    'Start-Process cmd -ArgumentList "$a"', "Start-Process $c -ArgumentList '/c gh pr merge 5'", 'Start-Process gh -ArgumentList $a', "Start-Process bash -ArgumentList $a",
    "Start-Process -NoNewWindow:$false cmd '/c gh pr merge 5'",
    "$p = Start-Process cmd -ArgumentList '/c gh pr merge 5' -PassThru", '$p = Start-Process cmd -ArgumentList $a -PassThru',
    // inside a PowerShell subexpression in double quotes, and after "x\" (in PowerShell a backslash escapes nothing: the string ends there)
    'Write-Output "$(saps cmd $a)"', 'Write-Output "x\\"; Start-Process cmd -ArgumentList $a; Write-Output "y"',
    // already refused on main: they stay so
    "Start-Process gh -ArgumentList 'pr merge 5'", 'Start-Process cmd -ArgumentList "/c git push origin HEAD:main"', "Start-Process powershell -ArgumentList '-c gh pr merge 5'",
  ]) for (const role of ['reviewer', 'builder']) for (const shell of SHELLS) if (ask(c, role, shell)) open.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  // what the guard cannot read is refused for the lead too
  for (const shell of SHELLS) if (ask('Start-Process pwsh -ArgumentList $args', 'lead', shell)) open.push(`lead/${shell ?? 'unnamed'}: unread launch`);
  assert.deepEqual(open, []);
});

test('#7170: everyday launches stay allowed', () => {
  const shut: string[] = [];
  for (const c of [
    "Start-Process cmd -ArgumentList '/c dir'", "Start-Process notepad -ArgumentList 'a.txt'", "Start-Process node -ArgumentList 'server.mjs' -PassThru",
    "Start-Process -FilePath node -ArgumentList @('a.mjs','--port','3000') -NoNewWindow -PassThru", "Start-Process node -ArgumentList 'server.mjs' -WindowStyle Hidden -PassThru",
    "Start-Process cmd -ArgumentList '/c gh pr view 5'", "Start-Process explorer .",
    // a launch the reading cannot spell out, of a program that is not a shell or a guarded tool; and text that only names a launch
    "Start-Process notepad -NoNewWindow:$true", "Start-Process node -ArgumentList $a -PassThru", "Start-Process node -Environment @{PORT='3000'} -ArgumentList 'server.mjs'",
    'Start-Process "$env:LOCALAPPDATA\\app\\tool.exe" --help', 'Write-Output "Start-Process cmd -ArgumentList $a"', "Write-Output 'saps cmd $a'",
    'Write-Output "docs: start $x; Start-Process cmd -ArgumentList $a"', "Start-Process cmd -ArgumentList '/c dir' -NoNewWindow:$true",
    // bash: a variable named start is no launch
    'start=$(date +%s); make; echo done', 'start=$SECONDS', 'START=$(date +%s)', 'docker run -e MODE=start bash -c x',
  ]) for (const role of ['reviewer', 'builder']) for (const shell of SHELLS) if (!ask(c, role, shell)) shut.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  // the lead may merge, launched or typed
  for (const shell of SHELLS) if (!ask("Start-Process cmd -ArgumentList '/c gh pr merge 5'", 'lead', shell)) shut.push(`lead/${shell ?? 'unnamed'}: merge`);
  assert.deepEqual(shut, []);
});
