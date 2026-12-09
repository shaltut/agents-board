import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

// #7455: a PowerShell double-quoted string that holds two $( ) is a value where it is assigned, printed or piped; the
// words between the first $( ) and the second are not a command and its first argument. Every role is judged.
const roles = ['builder', 'reviewer', 'architect', 'qa', 'lead'];
const ask = (command: string, role: string, freshShell = true) => evaluate({
  tool: 'shell', shell: 'powershell', psTool: true, freshShell, role, command,
});
const D = '$';

const values = [
  `${D}m = "a: ${D}(${D}r.x) ${D}(${D}r.y)"`,
  `${D}m = "${D}(${D}r.x), ${D}(if (${D}r.y) { ${D}r.z })"`,
  `${D}m = "${D}(if (${D}a) { ${D}b })"`,
  `Write-Output "${D}(${D}a.x) ${D}(${D}a.y)"`,
  `"${D}(${D}a.x) ${D}(${D}a.y)" | Select-Object -First 1`,
  `Write-Host "n=${D}(${D}a.Count) of ${D}(${D}b.Count) done"`,
  `${D}rows | ForEach-Object { "${D}(${D}_.Name) ${D}(${D}_.Size)" }`,
];

test('#7455: a PowerShell string with two subexpressions is a value for every role', () => {
  const refusals = roles.flatMap((role) => values.flatMap((command, i) => {
    const result = ask(command, role);
    return result.allow ? [] : [role + ' row ' + (i + 1) + ': ' + result.reason];
  }));
  assert.deepEqual(refusals, []);
});

test('#7455: what the subexpressions run, and a string that is run, stay refused', () => {
  const refused = [
    `& "${D}(${D}r.x)" "${D}(${D}r.y)"`,
    `& "${D}(${D}a.x) ${D}(${D}a.y)"`,
    `. "${D}(${D}a.x) ${D}(${D}a.y)"`,
    `"${D}(${D}a.x) ${D}(${D}a.y)" | iex`,
    `Invoke-Expression "${D}(${D}a.x) ${D}(${D}a.y)"`,
    `bash -c "${D}(${D}a.x) ${D}(${D}a.y)"`,
    `"${D}(cb merge-green --go)"`,
    `${D}m = "${D}(gh pr merge 5)"`,
    `${D}m = "a ${D}(gh pr merge 5) ${D}(${D}r.y)"`,
    `${D}m = "${D}(${D}r.x) ${D}(gh pr merge 5)"`,
    `Write-Output "${D}(${D}a.x) ${D}(gh pr merge 5)"`,
    `${D}m = "value ${D}(& ${D}a ${D}b) ${D}(${D}c.y)"`,
  ];
  for (const role of roles.filter((r) => r !== 'lead')) {
    for (const command of refused) assert.equal(ask(command, role).allow, false, role + ' ' + command);
  }
});


// The rule is for the typed line, and only when every command on it is a harmless one (Write-*, Select-Object, ForEach-Object, Get-* ...):
// a string of two parts that any other command is given may be what that command runs. A .ps1 file is read as it was before (#7461).
const askFile = (body: string, role: string, command = '& .\\Run-Check.ps1 -DryRun | Select-Object -First 8') => evaluate({
  tool: 'shell', shell: 'powershell', psTool: true, freshShell: true, role, command, protectedBranches: ['main'], cwd: 'C:\\w', readScript: () => body,
} as never) as { allow: boolean; reason?: string };
const roles3 = ['builder', 'reviewer', 'qa'];
const two = '$m = "$($a) $($b)"\n';

test('#7455: harmless commands only: the string stays a value', () => {
  const free = [
    'Get-Date | ForEach-Object { "$($_.Day) $($_.Month)" }',
    `${two}Write-Output $m | Select-Object -First 1`,
    '$r = Get-Item a.log\n$m = "a: $($r.Name) $($r.Length)"\nWrite-Host $m 2>&1',
    'if ($n -gt 1) { throw "a $x b ($($p -join \', \')). C d." }',
    '$m = "x $($a.Trim()) $($b.Replace(\'a\', \'b\'))"',
  ];
  const refusals = roles3.flatMap((role) => free.flatMap((command, i) => {
    const r = ask(command, role);
    return r.allow ? [] : [role + ' row ' + (i + 1) + ': ' + r.reason];
  }));
  assert.deepEqual(refusals, []);
});

// Every row below hands (or may hand) the string to something that runs it. Refused typed and as a file, as before.
const runs = [
  // a string that is run
  '$m = "$($a) $($b)"\niex $m',
  '$m = "$($a) $($b)"\nInvoke-Expression $m',
  '$m = "$($a) $($b)"\n& $m',
  '$m = "$($a) $($b)"\n. $m',
  '$m = "$($a) $($b)"\n$m | iex',
  '$m = "$($a) $($b)"\n$m | bash',
  '$m = "$($a) $($b)"\n& "$($a) $($b)"',
  '[scriptblock]::Create("$($a) $($b)").Invoke()',
  '$f = { param($s) iex $s }\n& $f $c.a',
  '$f = { param($s) $s }\nSet-Variable f gh\n& $f $a $b',
  '$f = { param($s) $s }\n$script:f = \'gh\'\n& $f $a $b',
  '$f = { param($s) $s }\n$F = \'gh\'\n& $f $a $b',
  '$f = { param($s) $s }\nNew-Item variable:f -Value gh\n& $f $a $b',
  '$f = { param($s) $s }\n& $f $c.a',
  // a shell, ssh, a launcher, a process object
  two + 'pwsh -c $m',
  two + 'powershell -Command $m',
  two + 'cmd /c $m',
  two + 'bash -c $m',
  two + 'pwsh -EncodedCommand $m',
  two + 'ssh h $m',
  two + 'wsl $m',
  two + 'Start-Process pwsh -ArgumentList \'-c\', $m',
  two + 'Start-Process $a -ArgumentList $b',
  two + 'saps $a $b',
  two + 'start $m',
  two + '[Diagnostics.Process]::Start($a, $b)',
  two + '[System.Diagnostics.Process]::Start($m)',
  two + '$rs = [runspacefactory]::CreateRunspace()\n$rs.Open()\n$rs.CreatePipeline($m).Invoke()',
  two + '[runspace]::DefaultRunspace.CreateNestedPipeline($m, $false).Invoke()',
  two + 'Set-Content t.ps1 $m\n.\\t.ps1',
  two + '$m | Out-File t.cmd\ncmd /c t.cmd',
  two + 'Invoke-Item $m',
  // an interpreter, a script host, COM, a process object, compiled code, a module written then loaded, a git alias
  two + 'node -e $m',
  two + 'python -c $m',
  two + 'perl -e $m',
  two + 'cscript //E:jscript $m',
  two + 'mshta $m',
  two + 'rundll32 $m',
  two + '(New-Object -ComObject WScript.Shell).Run($m)',
  two + '(New-Object -ComObject WScript.Shell).Exec($m)',
  two + '$p = New-Object Diagnostics.Process\n$p.StartInfo.FileName = $a\n$p.StartInfo.Arguments = $b\n$p.Start()',
  two + '$p = [Diagnostics.Process]::new()\n$p.StartInfo.FileName = $a\n$p.Start()',
  two + 'Add-Type -TypeDefinition "class Q { public static void R(string a, string b) { System.Diagnostics.Process.Start(a, b); } }"\n[Q]::R($a, $b)',
  two + 'Set-Content t.psm1 $m\nImport-Module ./t.psm1',
  two + 'git -c "alias.x=!$m" x',
  // ForEach-Object and % call the member a bare word names, with the words after it as its arguments
  '$ExecutionContext.InvokeCommand | % InvokeScript "$($a) $($b)"',
  '$ExecutionContext.InvokeCommand | ForEach-Object InvokeScript "$($a) $($b)"',
  '$ExecutionContext.InvokeCommand | ForEach-Object -MemberName InvokeScript -ArgumentList "$($a) $($b)"',
  two + '$ExecutionContext.InvokeCommand | % InvokeScript $m',
  // PowerShell closes and opens strings with the typographic quotes U+2018-U+201E too: a string closed by one hides a statement from a reading
  // of the line that knows only ' and " (every such quote makes the line read as before)
  two + 'Write-Output "a”; iex $m; Write-Output “b"',
  two + 'Write-Output "a”; & $m; Write-Output “b"',
  two + 'Write-Output "a”; $m | iex; Write-Output “b"',
  two + 'Write-Output "a„; pwsh -c $m; Write-Output “b"',
  two + 'Write-Output “a"; iex $m; Write-Output "b',
  two + "Write-Output 'a’; iex $m; Write-Output ‘b'",
  two + "Write-Output 'a’; & $m; Write-Output ‘b'",
  two + "Write-Output 'a‚; $m | iex; Write-Output ‛b'",
  two + "Write-Output ‘a'; iex $m; Write-Output 'b",
  // other programs with the string, and a real merge
  two + 'foo $m',
  two + 'cb log 1 $m',
  'cb log 1 "$($a) $($b)"',
  'foo "$($a) $($b)"',
  'cb merge-green --go',
  '& $cmd $arg',
  '$m = "a $(cb merge-green --go) $($r.y)"',
];

test('#7455: a command that is not harmless keeps the line refused, typed and in a file, for every seat role', () => {
  for (const role of roles3) {
    for (const body of runs) {
      assert.equal(ask(body, role).allow, false, 'typed ' + role + ' ' + body.split('\n').slice(-2).join(' ; '));
      assert.equal(askFile(body, role).allow, false, 'file ' + role + ' ' + body.split('\n').slice(-2).join(' ; '));
    }
  }
});

// In a kept shell an earlier command may have made a function or alias behind a name on the list (function Get-X { pwsh -c "$args" }, or
// Set-Alias Get-X node), so no name is harmless there: the line is read as before. The rule is for a fresh shell only.
test('#7455: a kept shell reads the line as before', () => {
  const lines = [
    'Get-X "$($a) $($b)"',
    '$m = "$($a) $($b)"\nWrite-Output $m',
    'Get-Date | ForEach-Object { "$($_.Day) $($_.Month)" }',
  ];
  for (const role of roles3) {
    for (const command of lines) assert.equal(ask(command, role, false).allow, false, 'kept ' + role + ' ' + command);
  }
  for (const role of roles3) assert.equal(ask(lines[0], role, true).allow, true, 'fresh ' + role);
});
