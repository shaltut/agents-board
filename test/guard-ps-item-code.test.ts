import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ROLES, evaluate } from '../kit/guard/core.mjs';

// #4880 (PR 198 review, #4865): PowerShell's pipeline item ($_ and $PSItem) used as code. A filter block that only reads the item is
// text; $_.Invoke(), dot-sourcing or calling it, iex or Invoke-Expression on it, and a script block made from it run what the item
// holds (a line of a file, a property the pipeline brought). Refused for every role, with the shell named PowerShell or not.
// Only judged with evaluate(), never run.
const ask = (command: string, role: string, shell?: string) => evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
const eachRole = (check: (role: string, shell?: string) => string[]) => {
  for (const role of ROLES) for (const shell of ['powershell', undefined]) assert.deepEqual(check(role, shell), [], `${role} ${shell ?? 'unnamed'}`);
};

test('#4880: the pipeline item used as code is refused for every role', () => {
  const refused = [
    'gi x | % { $_.Invoke() }', 'gi x | ForEach-Object { $_.Invoke() }', 'gi x | Where-Object { $_.Invoke() }', 'gi x | % { $PSItem.Invoke() }', 'gi x | % { $_.Name.Invoke() }', 'gi x | % { $_.InvokeReturnAsIs() }',
    'gi x | % { $_.Invoke( ) }', 'gi x | % { $_.invoke() }', 'gi x | % { ($_).Invoke() }', '$_.Invoke()', '($_.Invoke())', '$_.Invoke() | Out-Null', 'gi x | % { $_.Script.Invoke($a) }',
    'gi x | % { . $_ }', 'gi x | % { & $_ }', 'gi x | % { . ($_.Name) }', 'gi x | % { & ($_.Name) }', '. $_', '& $_', '. $PSItem', '& $PSItem.Script', 'gi x | % { .$_ }', 'gi x | % { &$_ }',
    'gi x | % { iex $_ }', 'gi x | % { Invoke-Expression $_ }', 'gi x | % { Invoke-Expression $_.cmd }', 'iex $_', 'Invoke-Expression $_', 'Invoke-Expression $_.cmd', 'iex ($_.Name)', 'iex "$_"', 'iex $PSItem',
    'gi x | % { INVOKE-EXPRESSION $_ }', 'gi x | % { iex "$($_.Name)" }', 'gi x | % { iex ("a" + $_) }',
    'gi x | % { [scriptblock]::Create($_).Invoke() }', 'gi x | % { ([scriptblock]::Create($_)).Invoke() }', 'gi x | % { & ([scriptblock]::Create($_)) }', 'gi x | % { [ScriptBlock]::Create($_.Name) }',
    'gi x | % { [scriptblock]::Create("echo $_") }', 'gi x | % { $b = [scriptblock]::Create($_); & $b }', 'gi x | % { icm -ScriptBlock ([scriptblock]::Create($_)) }',
    'gi x | % { $_.GetNewClosure().Invoke() }', 'gi x | % { Invoke-Command -ScriptBlock $_ }', 'gi x | % { Invoke-Command $_ }', 'gi x | % { icm -ScriptBlock $_ }',
  ];
  const allowed = [
    'gi x | ForEach-Object { $_.Name }', 'gi x | Where-Object { $_.Length -gt 0 }', 'gi x | % { $_ | Out-String }', "gi x | Select-Object @{n='x';e={$_.Id}}", 'gi x | % { "$($_.FullName)" }',
    'gi x | % { $_.Name.Length }', 'gi x | % { $_.FullName } | Sort-Object', 'gi x | % { Write-Host $_ }', 'gi x | % { $_.ToString() }', 'gi x | % { $_.Name -replace "a", "b" }',
    'gi x | % { Get-Content $_ }', 'gi x | % { Test-Path $_ }', 'gi x | % { $_.Name + "x" }', 'gi x | % { "a $_" }', 'echo $_', 'gi x | % { $_.Invokee }', 'gi x | % { $_.InvokeX }',
    'git status', 'ls', 'gi x | % { Copy-Item $_ y }', 'gi x | % { Write-Output (iex2 $_) }', 'Get-Command iex', 'help Invoke-Expression', 'man iex', 'echo iex',
    'gi x | % { Select-String a $_ }', 'gi x | % { $x = $_; $x.Name }',
  ];
  eachRole((role, shell) => [...refused.filter((c) => ask(c, role, shell).allow).map((c) => `must refuse: ${c}`), ...allowed.filter((c) => !ask(c, role, shell).allow).map((c) => `must allow: ${c}`)]);
});

test('#4880: long runs of pipeline items and call operators are judged in linear time', () => {
  const cases: [string, (k: number) => string][] = [
    ['items', (k) => 'gi x | % { ' + '$_.Name; '.repeat(15000 * k) + '}'], ['items with parentheses', (k) => 'gi x | % { ' + '($_.Name) '.repeat(15000 * k) + '}'], ['dots', (k) => '. '.repeat(30000 * k) + 'x'],
    ['ampersands', (k) => '& '.repeat(30000 * k) + 'x'], ['iex words', (k) => 'iex '.repeat(30000 * k) + 'x'], ['create calls', (k) => '[scriptblock]::Create( '.repeat(10000 * k) + 'x'],
    ['invoke words', (k) => '$_.Invoke'.repeat(20000 * k)], ['long item chain', (k) => '$_' + '.a'.repeat(50000 * k)], ['unclosed parentheses', (k) => 'gi x | % { iex ' + '('.repeat(30000 * k) + '$_'],
  ];
  const time = (c: string) => {
    const from = performance.now();
    ask(c, 'builder');
    return performance.now() - from;
  };
  const slow: string[] = [];
  for (const [name, make] of cases) {
    let t1 = time(make(1)), t2 = time(make(2));
    for (let again = 1; again < 3 && t2 >= 300 && t2 / Math.max(t1, 20) > 3.2; again++) {
      t1 = Math.min(t1, time(make(1) + ' '.repeat(again)));
      t2 = Math.min(t2, time(make(2) + ' '.repeat(again)));
    }
    if (t2 >= 300 && t2 / Math.max(t1, 20) > 3.2) slow.push(`${name}: ${Math.round(t1)} ms, ${Math.round(t2)} ms at twice the size`);
  }
  assert.deepEqual(slow, []);
});

// round two (PR 377 review at a515294): the 13 spellings that still ran the item, by statement not by spelling
test('#4880 round two: the item run by any statement shape is refused; ordinary uses stay allowed', () => {
  const refused = [
    'gci | % { ${_}.Invoke() }', 'gci | % { $_ | iex }', 'gci | % { $r = & $_; $r }', 'gci | % { & "$_" }', "gci | % { $_.'Invoke'() }", 'gci | % { $_."Invoke"() }',
    "gci | % { $_.PSObject.Methods['Invoke'].Invoke() }", 'gci | % { icm -sc $_ }', 'gci | % { $x = $_; & $x }', 'gci | % { & ${PSItem} }', 'gci | % { . ${_} }', 'gci | % { return & $_ }',
    'gci | % { ($ps).AddScript($_) }', 'gci | % { $x.InvokeReturnAsIs($_) }', 'gci | % { [scriptblock]::Create($_) }', 'gci | % { Invoke-Command -ScriptBlock $_ }', 'gci | % { & $exe $_ }',
  ];
  const allowed = ['gci | % { $_.Name }', 'gci | % { & git -C $_ status }', 'gci | % { git -C $_ status }', 'gci | ? { $_.Length -gt 5 }', 'gci | % { "$_" }', 'gci | % { $_ | Out-String }'];
  const bad: string[] = [];
  for (const role of ROLES) for (const shell of ['powershell', undefined]) {
    for (const c of refused) if (ask(c, role, shell).allow) bad.push(`${role} must refuse: ${c}`);
    for (const c of allowed) if (!ask(c, role, shell).allow) bad.push(`${role} must allow: ${c}`);
  }
  assert.deepEqual(bad, []);
});

// round three (PR 377 review at 20c8332): a child shell handed the item, an alias made from text, $input, and the bash-seat search false block
test('#4880 round three: child shells, aliases and $input run the item; searches for the text stay allowed', () => {
  const refused = [
    'gci | % { pwsh -NoProfile -c $_ }', 'gci | % { powershell -Command $_ }', 'gci | % { Start-Process pwsh -ArgumentList "-NoProfile","-c",$_ }', 'gci | % { bash -c $_ }', 'gci | % { cmd /c $_ }', 'gci | % { sh -c $_ }',
    "sal x ('Invoke-'+'Expression'); gci | % { x $_ }", "Set-Alias x iex; gci | % { x $_ }", "New-Alias x iex; gci | % { x $_ }", "nal x iex; gci | % { x $_ }", "Set-Item alias:x iex; gci | % { x $_ }",
    'gc jobs.txt | & { $input | iex }', 'foreach ($l in $input) { iex $l }', 'gc jobs.txt | & { ${input} | iex }', 'gc j.txt | & { $r = & $input; $r }',
  ];
  const allowed = ['gci | % { $_.Name }', 'gci | % { & git -C $_ status }', 'gci | ? { $_.Length -gt 5 }', 'gc j.txt | ForEach-Object { $input.Count }'];
  const bad: string[] = [];
  for (const role of ROLES) for (const shell of ['powershell', undefined]) {
    for (const c of refused) if (ask(c, role, shell).allow) bad.push(`${role} ${shell ?? 'unnamed'} must refuse: ${c}`);
    for (const c of allowed) if (!ask(c, role, shell).allow) bad.push(`${role} ${shell ?? 'unnamed'} must allow: ${c}`);
  }
  // a search for the text: bash seats never judge it; with the shell unnamed a search tool's own arguments are text
  const searches = ["grep -rn 'iex $_' kit/guard/", 'rg -n "\$PSItem|addscript" kit/guard/core.mjs', "git grep -n 'icm $_' -- kit", "Select-String -Pattern 'iex $_' kit/guard/core.mjs", "findstr /s \"AddScript $_\" *.mjs"];
  for (const role of ROLES) {
    for (const c of searches) {
      if (!ask(c, role, 'bash').allow) bad.push(`${role} bash must allow: ${c}`);
      if (!ask(c, role, undefined).allow) bad.push(`${role} unnamed must allow: ${c}`);
    }
    for (const c of ['gci | % { iex $_ }', 'bash -c $_']) if (!ask(`grep x y; ${c}`, role, undefined).allow === false) bad.push(`${role} unnamed must refuse after a search: ${c}`);
  }
  assert.deepEqual(bad, []);
});

// round four (PR 377 review at 30bab2a): a bash seat's pwsh string, a search holding a substitution, flag prefixes, function:, Start-Process and Invoke-Item
test('#4880 round four: pwsh strings in a bash seat, substitutions in a search, flag prefixes and more run words', () => {
  const psOnly = [
    "pwsh -NoProfile -c 'gc jobs.txt | % { iex $_ }'", "powershell -Command 'gci | % { icm -sc $_ }'", "pwsh -c 'gci | % { & $_ }'", 'pwsh -NoProfile -EncodedCommand $_',
  ];
  const refused = [
    ...psOnly, 'gci | % { findstr x $(iex $_) }', 'gci | % { grep x @(iex $_) }', 'gci | % { rg x `iex $_` }', 'gci | % { pwsh -Comm $_ }', 'gci | % { pwsh -Com $_ }', 'gci | % { pwsh -e $_ }', 'gci | % { pwsh -en $_ }',
    'gci | % { pwsh -EncodedComm $_ }', "function x { iex $args }; gci | % { x $_ }", 'Set-Item function:x { iex $args }; gci | % { x $_ }', 'gci | % { Start-Process $_ }', 'gci | % { saps $_ }', 'gci | % { Invoke-Item $_ }', 'gci | % { ii $_ }',
  ];
  const allowed = ['gci | % { $_.Name }', "grep -rn 'iex $_' kit/guard/", 'rg -n "\$PSItem|addscript" kit/guard/core.mjs'];
  const bad: string[] = [];
  for (const role of ROLES) {
    for (const shell of ['powershell', undefined]) {
      for (const c of refused) if (ask(c, role, shell).allow) bad.push(`${role} ${shell ?? 'unnamed'} must refuse: ${c}`);
      for (const c of allowed) if (!ask(c, role, shell).allow && shell === undefined) bad.push(`${role} unnamed must allow: ${c}`);
    }
    for (const c of psOnly) if (ask(c, role, 'bash').allow) bad.push(`${role} bash must refuse: ${c}`);
    for (const c of allowed) if (!ask(c, role, 'bash').allow) bad.push(`${role} bash must allow: ${c}`);
  }
  assert.deepEqual(bad, []);
});

// round five (PR 377 review at b39bee4): any child-shell word in a command holding the item refuses unless it runs -File with a literal path
test('#4880 round five: child shells by name or path, Add-Type and pipes into a shell are run words; command words only; bash seats judge pwsh strings', () => {
  const PSH = '/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
  const refused = [
    `gci | % { ${PSH} -c $_ }`, 'gci | % { cmd /c $_ }', 'gci | % { pwsh --command $_ }', 'gci | % { pwsh /Command $_ }', 'gci | % { $_ | pwsh }', 'gci | % { $_ | powershell -nop -c - }', 'gci | % { Add-Type $_ }',
    'gci | % { findstr x (iex $_) }', 'gci | % { sh $_ }', 'gci | % { bash -c $_ }', 'gci | % { pwsh -Comm $_ }', 'gci | % { pwsh -File $_ }', 'gci | % { ii $_ }', 'gci | % { Start-Process $_ }', 'gci | % { & ii $_ }',
  ];
  const allowed = [
    "gci | % { $_.Name -replace 'ii','x' }", 'Write-Host "saps and ii $_"', "gci | % { $_.Name -replace 'saps','x' }", 'gci | % { pwsh -File build.ps1 $_ }', 'gci | % { & git -C $_ status }', 'gci | % { $_.Name -sync }',
  ];
  const inBash = [`${PSH} -c 'gci | % { iex $_ }'`, "powershell.exe -c 'gci | % { cmd /c $_ }'", "pwsh -NoProfile -c 'gc jobs.txt | % { iex $_ }'", "pwsh -c 'gci | % { findstr x (iex $_) }'"];
  const bashAllowed = ["grep -rn 'pwsh -c $_' kit/", 'rg -n "powershell.exe -c \$_" kit/', "grep -rn 'iex $_' kit/guard/", "pwsh -c 'gci | % { $_.Name }'", 'echo $_ | sh'];
  const bad: string[] = [];
  for (const role of ROLES) {
    for (const shell of ['powershell', undefined]) {
      for (const c of refused) if (ask(c, role, shell).allow) bad.push(`${role} ${shell ?? 'unnamed'} must refuse: ${c}`);
      for (const c of allowed) if (!ask(c, role, shell).allow) bad.push(`${role} ${shell ?? 'unnamed'} must allow: ${c}`);
    }
    for (const c of inBash) if (ask(c, role, 'bash').allow) bad.push(`${role} bash must refuse: ${c}`);
    for (const c of bashAllowed) if (!ask(c, role, 'bash').allow) bad.push(`${role} bash must allow: ${c}`);
  }
  assert.deepEqual(bad, []);
});

// round six (PR 377 review at 77c29f2)
test('#4880 round six: -File - and start run the item; a literal script path is exempt; zsh is a shell; a word in quotes is text', () => {
  const refused = [
    'gci | % { $_ | pwsh -NoProfile -File - }', 'gci job.bat | % { start $_ -Wait }', 'gci | % { zsh -c $_ }', 'gci | % { fish -c $_ }', 'gci | % { dash -c $_ }', 'gci | % { ksh -c $_ }', 'gci | % { sh $_ }', 'gci | % { bash -c $_ }',
    'gci | % { env bash -c $_ }', 'gci | % { sudo sh -c $_ }',
  ];
  const allowed = [
    'gci | % { bash ./x.sh -sync $_.Name }', 'gci | % { sh ./run.sh $_.Name }', 'gci | % { bash scripts/build.sh $_.FullName }', 'Write-Host "bash: $($_.Name)"', "Write-Host 'sh and start $_'", 'gci | % { pwsh -File build.ps1 $_ }',
    'gci | % { zsh ./z.sh $_ }',
  ];
  const bad: string[] = [];
  for (const role of ROLES) for (const shell of ['powershell', undefined]) {
    for (const c of refused) if (ask(c, role, shell).allow) bad.push(`${role} ${shell ?? 'unnamed'} must refuse: ${c}`);
    for (const c of allowed) if (!ask(c, role, shell).allow) bad.push(`${role} ${shell ?? 'unnamed'} must allow: ${c}`);
  }
  assert.deepEqual(bad, []);
});

// round seven (PR 377 review at fe4db98): backslash paths, a dash that is no path, a script word built from the item or under /dev, wrappers with values
test('#4880 round seven: backslash shell paths, -File -, built or /dev script words and wrapped shells run the item; a quoted word is text', () => {
  const refused = [
    'gci | % { C:\\Windows\\System32\\cmd.exe /c $_ }', 'gci | % { .\\tools\\bash.exe -c $_ }', 'gci | % { $_ | pwsh -File -}', '(gci | % { $_ | pwsh -File -)', 'gci | % { $_ | pwsh -File -; 1 }',
    'gci | % { bash /dev/stdin $_ }', 'gci | % { bash /dev/fd/0 $_ }', 'gci | % { bash /proc/self/fd/0 $_ }', 'gci | % { bash ./$($_.Name) }', 'gci | % { bash ./$_ }', 'gci | % { bash x$_ }',
    'gci | % { pwsh -File /dev/stdin $_ }', 'gci | % { pwsh -File ./$_ }', 'gci | % { nice -n 5 bash -c $_ }', 'gci | % { timeout 5 sh -c $_ }', 'gci | % { ionice -c 2 bash -c $_ }', 'gci | % { stdbuf -oL sh -c $_ }',
    'gci | % { taskset 0x1 bash -c $_ }', 'gci | % { chrt -f 10 sh -c $_ }',
  ];
  const allowed = [
    "gci | % { $_.Name -replace 'bash','sh' }", "gci | % { $_.Name -replace 'sh','x' }", 'gci | % { bash ./x.sh $_.Name }', 'gci | % { pwsh -File build.ps1 $_ }', 'gci | % { bash scripts/build.sh $_.FullName }', 'Write-Host "bash: $($_.Name)"',
    'gci | % { nice -n 5 bash ./x.sh $_.Name }',
  ];
  const bad: string[] = [];
  for (const role of ROLES) for (const shell of ['powershell', undefined]) {
    for (const c of refused) if (ask(c, role, shell).allow) bad.push(`${role} ${shell ?? 'unnamed'} must refuse: ${c}`);
    for (const c of allowed) if (!ask(c, role, shell).allow) bad.push(`${role} ${shell ?? 'unnamed'} must allow: ${c}`);
  }
  assert.deepEqual(bad, []);
});

// round eight (PR 377 review at 5fb7a59): the wrapper scan is word by word; any dev, fd or proc path part refuses; options before the shell
test('#4880 round eight: wrappers with any options before a shell, and dev/fd/proc script words in any spelling, run the item', () => {
  const refused = [
    'gci | % { env X=1 bash -c $_ }', 'gci | % { env -u X bash -c $_ }', 'gci | % { timeout -s KILL 5 bash -c $_ }', 'gci | % { stdbuf -o L sh -c $_ }', 'gci | % { taskset -c 0-3 bash -c $_ }', 'gci | % { sudo -u root -H bash -c $_ }',
    'gci | % { bash //dev/stdin $_ }', 'gci | % { bash /./dev/stdin $_ }', 'gci | % { bash ../../dev/stdin $_ }', 'gci | % { bash /DEV/stdin $_ }', 'gci | % { bash /dev/fd/0 $_ }', 'gci | % { sh /proc/self/fd/0 $_ }', 'gci | % { pwsh -File //dev/stdin $_ }',
    'gci | % { nice -n 5 bash -c $_ }',
  ];
  const allowed = ['gci | % { env X=1 bash ./x.sh $_.Name }', 'gci | % { timeout 5 bash scripts/run.sh $_.Name }', 'gci | % { $_.Name -replace "dev","x" }'];
  const bad: string[] = [];
  for (const role of ROLES) for (const shell of ['powershell', undefined]) {
    for (const c of refused) if (ask(c, role, shell).allow) bad.push(`${role} ${shell ?? 'unnamed'} must refuse: ${c}`);
    for (const c of allowed) if (!ask(c, role, shell).allow) bad.push(`${role} ${shell ?? 'unnamed'} must allow: ${c}`);
  }
  assert.deepEqual(bad, []);
});

test('#4880 round eight: a wrapper followed by many option-like words is judged in linear time', () => {
  const cases: [string, (k: number) => string][] = [
    ['taskset options', (k) => 'gci | % { taskset ' + '0x1 '.repeat(2000 * k) + 'x $_ }'], ['many wrappers', (k) => 'gci | % { ' + 'nice '.repeat(10000 * k) + '$_ }'], ['many statements', (k) => 'gci | % { $_ }; '.repeat(8000 * k)],
    ['many shells', (k) => 'gci | % { sh ./a.sh $_ }; '.repeat(5000 * k)],
  ];
  const time = (c: string) => {
    const from = performance.now();
    ask(c, 'builder', 'powershell');
    return performance.now() - from;
  };
  const slow: string[] = [];
  for (const [name, make] of cases) {
    let t1 = time(make(1)), t2 = time(make(2));
    for (let again = 1; again < 3 && t2 >= 300 && t2 / Math.max(t1, 20) > 3.2; again++) {
      t1 = Math.min(t1, time(make(1) + ' '.repeat(again)));
      t2 = Math.min(t2, time(make(2) + ' '.repeat(again)));
    }
    if (t2 >= 300 && t2 / Math.max(t1, 20) > 3.2) slow.push(`${name}: ${Math.round(t1)} ms, ${Math.round(t2)} ms at twice the size`);
  }
  assert.deepEqual(slow, []);
  // the shape the review measured: taskset, 28 x 0x1 and one more word took 11 s before the scan went word by word
  const from = performance.now();
  ask('gci | % { taskset ' + '0x1 '.repeat(28) + 'x $_ }', 'builder', 'powershell');
  assert.ok(performance.now() - from < 1000, `took ${Math.round(performance.now() - from)} ms`);
});

// round nine (PR 377 review at 779e71e): a ) or } glued to the shell word, assignments and wrapper chains, and runs of separators
test('#4880 round nine: a glued ) or }, assignment prefixes and wrapper chains hide no shell', () => {
  const eight = 'A=1 B=2 C=3 D=4 E=5 F=6 G=7 H=8';
  const refused = [
    'gci | % { $_ | bash}', '(gci | % { $_ | cmd)', 'gci | % { $_ | sh) }', `gci | % { env ${eight} bash -c $_ }`, 'gci | % { nice -n 5 nice -n 5 nice -n 5 bash -c $_ }', 'gci | % { env nice timeout 5 stdbuf -oL bash -c $_ }',
    'gci | % { $x = bash -c $_ }', 'gci | % { x=bash; $x -c $_ }', 'gci | % { A=1 bash -c $_ }', 'gci | % { timeout 5 env A=1 B=2 sh -c $_ }',
  ];
  const allowed = ['gci | % { env A=1 bash ./x.sh $_.Name }', 'gci | % { $_.Name }', 'gci | % { $x = $_.Name }'];
  const bad: string[] = [];
  for (const role of ROLES) for (const shell of ['powershell', undefined]) {
    for (const c of refused) if (ask(c, role, shell).allow) bad.push(`${role} ${shell ?? 'unnamed'} must refuse: ${c}`);
    for (const c of allowed) if (!ask(c, role, shell).allow) bad.push(`${role} ${shell ?? 'unnamed'} must allow: ${c}`);
  }
  assert.deepEqual(bad, []);
});

// round ten (PR 377 review at 80b4383): dot-sourcing a shell, every assignment spelling, no word cap before the shell, and a { inside a word
test('#4880 round ten: dot-source, assignments, long wrapper chains and quoted braces or separators hide no shell', () => {
  const many = (word: (i: number) => string, n: number) => Array.from({ length: n }, (_, i) => word(i)).join(' ');
  const refused = [
    // a leading . is the dot-source operator
    'gci | % { . bash -c $_ }', 'gci | % { . cmd /c $_ }', 'gci | % { $_ | . cmd }', 'gci | % { $r = . bash -c $_ }',
    // assignments
    'gci | % { $r += bash -c $_ }', 'gci | % { $r =bash -c $_ }', 'gci | % { $r ??= bash -c $_ }', 'gci | % { $r -= bash -c $_ }', 'gci | % { $a, $b = bash -c $_ }', 'gci | % { $a,$b=bash -c $_ }',
    'gci | % { $a, $b =bash -c $_ }', 'gci | % { [string]$r = bash -c $_ }', 'gci | % { $x[ 0 ]=bash -c $_ }', 'gci | % { $x[ 0 ] += bash -c $_ }', 'gci | % { x=bash env bash -c $_ }',
    // no cap before the shell word
    `gci | % { env ${many((i) => `A${i}=1`, 39)} bash -c $_ }`, `gci | % { ${many(() => 'nice', 41)} bash -c $_ }`, `gci | % { ${many(() => 'env', 41)} bash -c $_ }`, `gci | % { $_ | env ${many((i) => `A${i}=1`, 45)} bash }`,
    // a brace or a separator inside quotes cuts no statement
    "gci | % { $_ | xargs -I '{}' bash -c '{}' }", 'gci | % { $_ | xargs -I "{}" sh -c "{}" }', 'gci | % { $_ | xargs -I {} bash -c {} }', "gci | % { $_ | xargs -I '(x)' sh -c '(x)' }", "gci | % { $_ | xargs -d ';' sh -c x }",
    "gci | % { $_ | xargs -d '|' bash -c x }",
    // a quote glued into the name, or around it after a wrapper
    "gci | % { ba''sh -c $_ }", "gci | % { env 'bash' -c $_ }", 'gci | % { $_ | xargs "sh" }',
    // a shell name before = with a command flag is no hashtable key
    'gci | % { cmd = /c $_ }', 'gci | % { cmd =/c $_ }', 'gci | % { bash = -c $_ }',
  ];
  const allowed = [
    'gci | % { [pscustomobject]@{ pid = $_.Id; cmd = $_.CommandLine } }', "gci | % { @{ sh = $_.Name -eq 'x' } }", 'gci | % { $r += $_.Length }', 'gci | % { $a, $b = $_.Name, 1 }', 'gci | % { shellcheck --shell=bash $_ }',
    "gci | % { $s = 'bash'; $_.Name }", "gci | % { $_.Name -replace '{}', 'x' }", 'gci | % { . ./x.ps1; $_.Name }', `gci | % { env ${many((i) => `A${i}=1`, 45)} bash ./x.sh $_.Name }`, 'gci | % { $out = bash ./x.sh $_.Name }',
  ];
  const bad: string[] = [];
  for (const role of ROLES) for (const shell of ['powershell', undefined]) {
    for (const c of refused) if (ask(c, role, shell).allow) bad.push(`${role} ${shell ?? 'unnamed'} must refuse: ${c}`);
    for (const c of allowed) if (!ask(c, role, shell).allow) bad.push(`${role} ${shell ?? 'unnamed'} must allow: ${c}`);
  }
  assert.deepEqual(bad, []);
});

test('#4880 round ten: 400 KB of closing brackets, quotes, equals signs or wrappers costs what plain text costs', () => {
  const time = (c: string) => {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const from = performance.now();
      ask(c, 'builder', 'powershell');
      best = Math.min(best, performance.now() - from);
    }
    return best;
  };
  const head = 'gci | % { $_ }; ';
  const base = time(head + 'a '.repeat(200000));
  const slow: string[] = [];
  const cases: [string, string][] = [
    ['closing brackets in one word', ')'.repeat(400000) + 'x'], ['closing braces in one word', '}'.repeat(400000) + 'x'], ['double quotes', '"'.repeat(400000)], ['spaced quotes', "' ".repeat(200000)], ['equals words', '= '.repeat(200000)],
    ['shell keys', 'sh = '.repeat(80000)], ['wrappers', 'env '.repeat(100000)], ['quoted words', "'a b' ".repeat(60000)], ['dot words', '. '.repeat(200000)],
  ];
  for (const [name, tail] of cases) {
    const t = time(head + tail);
    if (t > Math.max(800, 5 * base)) slow.push(`${name}: ${Math.round(t)} ms against ${Math.round(base)} ms of plain text`);
  }
  assert.deepEqual(slow, []);
});

test('#4880 round nine: 400 KB of ; | & or newlines costs what plain text costs', () => {
  const time = (c: string) => {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const from = performance.now();
      ask(c, 'builder', 'powershell');
      best = Math.min(best, performance.now() - from);
    }
    return best;
  };
  const head = 'gci | % { $_ }; ';
  const base = time(head + 'a '.repeat(200000));
  const slow: string[] = [];
  for (const [name, run] of [['semicolons', ';'], ['pipes', '|'], ['newlines', '\n'], ['ampersands', '&'], ['parens', '(']] as [string, string][]) {
    const t = time(head + run.repeat(400000));
    if (t > Math.max(500, 4 * base)) slow.push(`${name}: ${Math.round(t)} ms against ${Math.round(base)} ms of plain text`);
  }
  assert.deepEqual(slow, []);
});
