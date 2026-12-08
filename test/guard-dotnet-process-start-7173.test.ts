// #7173: [Diagnostics.Process]::Start(program, arguments) starts the program with that argument string, as Start-Process does, so
// [Diagnostics.Process]::Start('cmd', '/c gh pr merge 5') runs cmd /c gh pr merge 5. The call is now read as that program typed with
// those words, where the line may be PowerShell; a call whose arguments are not plain strings is refused when its program is a shell,
// gh, git or az, or not known (as #7170 does for Start-Process). Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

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
  ]) for (const role of ['reviewer', 'builder']) for (const shell of SHELLS) if (!ask(c, role, shell)) shut.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  for (const shell of SHELLS) if (!ask("[Diagnostics.Process]::Start('cmd', '/c gh pr merge 5')", 'lead', shell)) shut.push(`lead/${shell ?? 'unnamed'}: merge`);
  assert.deepEqual(shut, []);
});
