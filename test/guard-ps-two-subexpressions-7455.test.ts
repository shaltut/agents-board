import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

// #7455: a PowerShell double-quoted string that holds two $( ) is a value where it is assigned, printed or piped; the
// words between the first $( ) and the second are not a command and its first argument. Every role is judged.
const roles = ['builder', 'reviewer', 'architect', 'qa', 'lead'];
const ask = (command: string, role: string) => evaluate({
  tool: 'shell', shell: 'powershell', psTool: true, freshShell: true, role, command,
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

// the reported form: a .ps1 file that a PowerShell tool runs (the seat's own script, read before it runs), judged for every seat role
const askFile = (body: string, role: string, command = '& .\\Run-Check.ps1 -DryRun | Select-Object -First 8') => evaluate({
  tool: 'shell', shell: 'powershell', psTool: true, freshShell: true, role, command, protectedBranches: ['main'], cwd: 'C:\\w', readScript: () => body,
} as never) as { allow: boolean; reason?: string };
const script = [
  'param([switch]$DryRun)',
  'function Add-Suffix($s) { $s.Trim() }',
  '$r = [pscustomobject]@{ x = 1; y = 2; reason = "" }',
  '$m = "a: $($r.x) $($r.y)"',
  '$r.reason = "b: $($r.x) $($r.y)"',
  'function Show($items) { $items | ForEach-Object { Write-Host $_ } }',
  'Show @("a ($($c.x))", "b $($c.y) $($c.z)")',
  'if ($n -gt 1) { throw "a $x b ($($p -join \', \')). C d." }',
  'switch ($k) { default { $w = \'A\'; $m = "b \'$($c.x)\'" } }',
  '$o.Add($part, \'file\', $q.n)',
  '$x = Add-Suffix $c.a',
  'Write-Host ("{0} {1}" -f $c.a, (Add-Suffix $c.b))',
].join('\n');
const roles3 = ['builder', 'reviewer', 'qa'];

test('#7455: a PowerShell script file with those shapes runs for every seat role', () => {
  const refusals = roles3.flatMap((role) => {
    const r = askFile(script, role);
    return r.allow ? [] : [role + ': ' + r.reason];
  });
  assert.deepEqual(refusals, []);
});

// A file that runs text (iex, a script block made from a string, a pipe into a shell, & or . on a variable or a string) is read as before: the
// string it builds may be what it runs. So is a real merge. These are refused whole, typed and in a file, for every seat role.
const runs = [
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
  // what a string of two parts reaches when it is handed to a runner: shells with -c, -Command, /c or -EncodedCommand, ssh, Start-Process and its
  // aliases, Process.Start, runspace pipelines, Invoke-Item, and a file written and then called in the same file
  '$m = "$($a) $($b)"\npwsh -c $m',
  '$m = "$($a) $($b)"\npowershell -Command $m',
  '$m = "$($a) $($b)"\ncmd /c $m',
  '$m = "$($a) $($b)"\nbash -c $m',
  '$m = "$($a) $($b)"\npwsh -EncodedCommand $m',
  '$m = "$($a) $($b)"\nssh h $m',
  '$m = "$($a) $($b)"\nwsl $m',
  '$m = "$($a) $($b)"\nStart-Process pwsh -ArgumentList \'-c\', $m',
  '$m = "$($a) $($b)"\nStart-Process $a -ArgumentList $b',
  '$m = "$($a) $($b)"\nsaps $a $b',
  '$m = "$($a) $($b)"\n[Diagnostics.Process]::Start($a, $b)',
  '$m = "$($a) $($b)"\n[System.Diagnostics.Process]::Start($m)',
  '$m = "$($a) $($b)"\n$rs = [runspacefactory]::CreateRunspace()\n$rs.Open()\n$rs.CreatePipeline($m).Invoke()',
  '$m = "$($a) $($b)"\n[runspace]::DefaultRunspace.CreateNestedPipeline($m, $false).Invoke()',
  '$m = "$($a) $($b)"\nSet-Content t.ps1 $m\n.\\t.ps1',
  '$m = "$($a) $($b)"\n$m | Out-File t.cmd\ncmd /c t.cmd',
  '$m = "$($a) $($b)"\nInvoke-Item $m',
  script + '\ncb merge-green --go',
  script + '\n& $cmd $arg',
  script + '\n$m = "a $(cb merge-green --go) $($r.y)"',
];

test('#7455: a file that runs text, or merges, stays refused for every seat role', () => {
  for (const role of roles3) {
    for (const body of runs) assert.equal(askFile(body, role).allow, false, role + ' ' + body.split('\n').slice(-2).join(' ; '));
  }
});
