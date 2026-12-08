// #7173: [Diagnostics.Process]::Start(program, arguments) starts the program with that argument string, as Start-Process does, so
// [Diagnostics.Process]::Start('cmd', '/c gh pr merge 5') runs cmd /c gh pr merge 5. The call is now read as that program typed with
// those words, where the line may be PowerShell; a call whose arguments are not plain strings is refused when its program is a shell,
// gh, git or az, or not known (as #7170 does for Start-Process). Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, LAUNCH_RISKY_PROGRAMS } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string) => (evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;
const SHELLS = ['powershell', undefined];

test('#7173: a .NET process start of a shell or gh that merges or pushes is refused', () => {
  const open: string[] = [];
  for (const c of [
    "[Diagnostics.Process]::Start('cmd', '/c gh pr merge 5')", "[System.Diagnostics.Process]::Start('cmd', '/c gh pr merge 5')",
    '[system.diagnostics.process]::start("cmd.exe", "/c gh pr merge 5")', "[Process]::Start('cmd', '/c gh pr merge 5')",
    "[Diagnostics.Process]::Start( 'cmd' , '/c gh pr merge 5' )", "[Diagnostics.Process]::Start('gh', 'pr merge 5')",
    "[Diagnostics.Process]::Start('pwsh', '-c gh pr merge 5')", "[Diagnostics.Process]::Start('cmd', '/c git push origin HEAD:main')",
    "$p = [Diagnostics.Process]::Start('cmd', '/c gh pr merge 5')", "Get-Date; [Diagnostics.Process]::Start('cmd', '/c gh pr merge 5').WaitForExit()",
    "[Diagnostics.Process]::Start('cmd', 'x', 'y')",
    // arguments it cannot read: refused for a shell, a guarded tool, or a program it does not know
    "[Diagnostics.Process]::Start('cmd', $a)", "[Diagnostics.Process]::Start($c, '/c gh pr merge 5')", '[Diagnostics.Process]::Start($psi)',
    "[Diagnostics.Process]::Start([Diagnostics.ProcessStartInfo]::new('cmd', '/c gh pr merge 5'))", '[Diagnostics.Process]::Start("cmd", "/c gh pr $m 5")',
    'Write-Output "$([Diagnostics.Process]::Start(\'cmd\', $a))"',
    // a readable call inside a subexpression, a parenthesised assignment, a block
    'Write-Output "$([Diagnostics.Process]::Start(\'cmd\', \'/c gh pr merge 5\'))"', "($x = [Diagnostics.Process]::Start('cmd', '/c gh pr merge 5'))",
    "if ($true) { [Diagnostics.Process]::Start('cmd', '/c gh pr merge 5') }",
    // R2 on a59c3241: the same start spelled another way. Where the line names the Process type, a Start the reading did not take is
    // refused; so is ::Start on a variable or a parenthesised type
    "([Diagnostics.Process])::Start('cmd', '/c gh pr merge 5')", "$t = [Diagnostics.Process]; $t::Start('cmd', '/c gh pr merge 5')",
    "[Diagnostics.Process]::Start.Invoke('cmd', '/c gh pr merge 5')",
    "[Diagnostics.Process]::new() | % { $_.StartInfo.FileName = 'cmd'; $_.StartInfo.Arguments = '/c gh pr merge 5'; $_.Start() }",
    "$t = [type]'System.Diagnostics.Process'; $t::Start('cmd', '/c gh pr merge 5')", "$t::Start('cmd', '/c gh pr merge 5')",
    "$p = New-Object System.Diagnostics.Process; $p.StartInfo.FileName = 'cmd'; $p.StartInfo.Arguments = '/c gh pr merge 5'; $p.Start()",
    // R2 on 57052a6f: a member name that is not a plain word, where the line names the Process type (quoted, a variable, a
    // subexpression, a backtick); and a Process object, however it was made, given a StartInfo and started
    `[Diagnostics.Process]::"Start"('cmd', '/c gh pr merge 5')`, "[Diagnostics.Process]::'Start'('cmd', '/c gh pr merge 5')",
    "[Diagnostics.Process]::$('Start')('cmd', '/c gh pr merge 5')", "$n = 'Start'; [Diagnostics.Process]::$n('cmd', '/c gh pr merge 5')",
    "[Diagnostics.Process]::St`art('cmd', '/c gh pr merge 5')",
    "$p = New-Object ('Diagnostics.Pro' + 'cess'); $p.StartInfo.FileName = 'cmd'; $p.StartInfo.Arguments = '/c gh pr merge 5'; $p.Start()",
    "$p = [Activator]::CreateInstance([type]::GetType('System.Diagnostics.' + 'Process')); $p.StartInfo.FileName = 'cmd'; $p.StartInfo.Arguments = '/c gh pr merge 5'; $p.Start()",
    "$p = New-Object ('Diagnostics.Pro' + 'cess'); $p.StartInfo.FileName = 'cmd'; $p.StartInfo.Arguments = '/c gh pr merge 5'; $p.'Start'()",
    // R2 on 57e001be: one rule, not one more spelling. Where the line names the Process type or holds StartInfo, any start word,
    // in quotes too, that is not a call the reading took (nor Start-Process, Start-Job, ...) is refused
    "$i = New-Object ('Diagnostics.ProcessStart' + 'Info') 'cmd', '/c gh pr merge 5'; $p = New-Object ('Diagnostics.Pro' + 'cess'); $p.StartInfo = $i; $p.psobject.Methods['Start'].Invoke()",
    "([Diagnostics.Process]).GetMethod('Start', [type[]]@([string],[string])).Invoke($null, @('cmd','/c gh pr merge 5'))",
    "[Diagnostics.Process].GetMethod(\"St`art\").Invoke($null, @('cmd','/c gh pr merge 5'))",
  ]) for (const role of ['reviewer', 'builder']) for (const shell of SHELLS) if (ask(c, role, shell)) open.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  for (const shell of SHELLS) if (ask('[Diagnostics.Process]::Start($psi)', 'lead', shell)) open.push(`lead/${shell ?? 'unnamed'}: unread start`);
  assert.deepEqual(open, []);
});

test('#7173: everyday .NET process calls stay allowed', () => {
  const shut: string[] = [];
  for (const c of [
    "[Diagnostics.Process]::Start('notepad', 'a.txt')", "[Diagnostics.Process]::Start('cmd', '/c dir')", "[Diagnostics.Process]::Start('node', $a)",
    "[Diagnostics.Process]::Start('explorer')", '[Diagnostics.Process]::GetCurrentProcess().Id', '[System.Diagnostics.Process]::GetProcessById(1234).ProcessName',
    "Write-Output '[Diagnostics.Process]::Start(cmd, $a)'", 'Write-Output "[Diagnostics.Process]::Start($c)"',
    "[Diagnostics.Process]::Start('code', $path)", '[Diagnostics.Process]::GetProcesses() | Select-Object -First 3', '$sw = [Diagnostics.Stopwatch]::StartNew(); $sw.Stop()',
    '$timer.Start()', "Write-Output '$t::Start(cmd)'",
    // R2's no-false-block rows; a StartInfo read without a start
    '[Diagnostics.Process]::GetProcessesByName("node") | Select-Object Id, StartTime', '(Get-Process -Id $PID).StartTime', 'Start-Job { 1 }; Start-Sleep 1',
    "git log --format='%h start'", '$t = New-Object Timers.Timer; $t.Start()', '(Get-Process -Id $PID).StartInfo.FileName',
    "[IO.Path]::Combine('a', 'b')",
  ]) for (const role of ['reviewer', 'builder']) for (const shell of SHELLS) if (!ask(c, role, shell)) shut.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  for (const shell of SHELLS) if (!ask("[Diagnostics.Process]::Start('cmd', '/c gh pr merge 5')", 'lead', shell)) shut.push(`lead/${shell ?? 'unnamed'}: merge`);
  assert.deepEqual(shut, []);
});

// one list of the programs whose unread launch is refused, shared by Start-Process and the .NET start (and #7224's launchers)
test('#7173: the launch rules share one exported list of risky programs', () => {
  assert.ok(Object.isFrozen(LAUNCH_RISKY_PROGRAMS));
  const open: string[] = [];
  for (const p of LAUNCH_RISKY_PROGRAMS) for (const c of [`Start-Process ${p} -ArgumentList $a`, `[Diagnostics.Process]::Start('${p}', $a)`])
    if (ask(c, 'reviewer', 'powershell')) open.push(c);
  assert.deepEqual(open, []);
});
