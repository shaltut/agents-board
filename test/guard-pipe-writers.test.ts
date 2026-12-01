import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #5124: a PowerShell writing cmdlet that takes its path from the pipe, fed a fenced path. Only judged, never run.
const ask = (command: string, role = 'builder') => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] });

test('#5124: a writing cmdlet fed a fenced path through the pipe is refused; reads stay free', () => {
  const F = '.claude/settings.json';
  const refused = [
    `gi ${F} | Remove-Item`, `Get-Item ${F} | Remove-Item -Force`, `'${F}' | Set-Content -Value x`, `ls ${F} | rm`,
    `gi ${F} | Move-Item -Destination x`, `gi ${F} | Clear-Content`,
    `gi ${F} | Select-Object | Remove-Item`, `gi ${F} | % { rm $_ }`, `gi ${F} | ForEach-Object { Remove-Item $_.FullName }`,
    // PR 320 check: after a ; in the block, a module-qualified name, a call through gcm, and the sp and rp aliases
    `gi ${F} | % { $n = 1; rm $_ }`, `gi ${F} | ForEach-Object { $n = 1; Remove-Item $_.FullName; $m = 2 }`, `gi ${F} | Microsoft.PowerShell.Management\\Remove-Item`,
    `gi ${F} | & (gcm rm)`, `gi ${F} | & (Get-Command Remove-Item)`, `gi ${F} | sp -Name IsReadOnly -Value $true`, `gi ${F} | Set-ItemProperty -Name Attributes -Value 0`,
    `gi ${F} | Move-Item -Destination x`, `gi ${F} | Rename-Item -NewName x`, `'${F}' | Set-Content -Value x -Encoding utf8`, `gi ${F} | Remove-Item -Force`,
    // PR 320 second check: the piped object is never a path of its own; an option the guard does not know makes the stage unknown
    `gi ${F} | % { Remove-Item -Path $_ }`, `gi ${F} | % { Remove-Item -LiteralPath $_.FullName }`, `gi ${F} | Remove-Item -Path { $_.FullName }`,
    `gi ${F} -PipelineVariable p | % { rm $p }`, `gi ${F} | Remove-Item -ProgressAction SilentlyContinue`, `gi ${F} | Remove-Item -InformationAction Ignore`,
    `gi ${F} | Remove-Item -OutBuffer 1`, `gi ${F} | Remove-Item -wv x`, `gi ${F} | Remove-Item -ErrorA Stop`, `gi ${F} | Set-Content -Va x`,
    `gi ${F} | Remove-Item -Path $PSItem`, `gi ${F} | Remove-Item -Path:$_`, `gi ${F} | Set-Content -Path $input`, `gi ${F} | Remove-Item -Path $dir`,
    `gi ${F} | % { Set-Content -LiteralPath ($_.FullName) x }`, `gi ${F} | Remove-Item -Bogus dist`,
    // PR 320 third check: what a copy or move WRITES is its destination; one built from the piped object is the piped object
    `gi ${F} | % { Copy-Item x $_ -Force }`, `gi ${F} | % { cp x $_ }`, `gi ${F} | % { Move-Item x $_ }`, `gi ${F} | Copy-Item -Path x -Destination { $_.FullName }`,
    `gci .claude | % { Copy-Item x $_.FullName }`, `gi ${F} | % { Copy-Item x (Join-Path $_ settings.json) }`, `gi ${F} | Copy-Item x -Destination $_`,
    `gi ${F} | % { Copy-Item -LiteralPath x -Destination $PSItem.FullName }`, `gi ${F} | % { copy x $_.PSPath }`, `gi ${F} | % { Move-Item $_ x }`, `gi ${F} | % { mv x $_ }`,
    `gi ${F} | % { Move-Item -Path x -Destination $_ }`, `gi ${F} | Copy-Item`, `gi ${F} | % { Copy-Item (Join-Path $_ a) $_ }`,
    // PR 320 fourth check: words are split as PowerShell splits them: a quoted run, a block and an expression are one word
    `gi ${F} | % { Set-Content -Value 'a b' $_ }`, `gi ${F} | % { Add-Content -Value 'a b' $_ }`, `gi ${F} | % { Copy-Item 'a b' $_ }`, `gi ${F} | % { cp 'a b' $_.FullName }`,
    `gi ${F} | % { Move-Item 'a b' $_ }`, `gi ${F} | % { New-Item -ItemType File -Value 'a b' $_ }`, `gi ${F} | Set-Content -Value 'a b'`, `gi ${F} | Set-Content -Value "a b"`,
    'gi ' + F + ' | Set-Content -Value a` b', `gi ${F} | Set-Content -Value (1 + 2)`, `gi ${F} | Set-Content -Value { 1 + 2 }`, `gi ${F} | % { Set-Content -Value 'it''s here' $_ }`,
    `gi ${F} | Set-Content -Value 'a b out.txt`, `gi ${F} | Set-Content -Value "a b out.txt`, `gi ${F} | Set-Content -Value (a b out.txt`, `gi ${F} | % { Set-Content -Value @{ a = 'b c' } $_ }`,
    // PR 320 fifth check: no PowerShell parsing to find the written word; a stage is spared only in a plain ASCII shape
    `gi ${F} | Set-Content -Path 'my out.txt' -Value 'a b'`, `gi ${F} | Set-Content -Value (1 + 2) out.txt`, `gi ${F} | % { Set-Content out.txt -Value 'it''s here' }`,
    // (by design, not in the plain shape, so refused: write it plainly: a second quoted word, an expression, a doubled quote, a
    // destination built with a subexpression; PR 320 sixth check: a quote glued to text is one word in PowerShell)
    `gi ${F} | Set-Content -Value a'b c'`, `gi ${F} | Add-Content -Value a'b c'`, `gi ${F} | % { Copy-Item x'y z' $_ }`, `gi ${F} | % { Move-Item x'y' $_ }`, `gi ${F} | Remove-Item -Filter s'*'`,
    `gi ${F} | Set-Content -Value x'y z'a`, `gi ${F} | Set-Content -Value 'b c'a`, `gi ${F} | Set-Content -Value:'x'`, `gi ${F} | Set-Content -Value:"x"`, `gi ${F} | Set-Content -Value a"b c"`,
    `gi ${F} | % { cp x"y z" $_.FullName }`, `gi ${F} | Set-Content -Value "b c"a`, `gi ${F} | Set-Content -Value ''`, `gi ${F} | Set-Content -Value ""`,
    `gi ${F} | Set-Content -Value x # note`, `gi ${F} | % { Set-Content -Value x # note\n $_ }`, `gi ${F} | % { Set-Content 'a', 'b' $_ }`, `gi ${F} | % { Set-Content -Value 'a', 'b' $_ }`,
    `gi ${F} | % { Set-Content -Value \u2018a b\u2019 $_ }`, `gi ${F} | % { Set-Content -Value \u201ca b\u201d $_ }`, `gi ${F} | % { Set-Content \u2013Value x $_ }`, `gi ${F} | % { Set-Content \u2014Value 'a b' $_ }`,
    `gi ${F} | % { Set-Content -Value "$(1 + 2)" $_ }`, `gi ${F} | % { Set-Content -Value "a $("b c") d" $_ }`, `gi ${F} | % { Set-Content -Value 'a' 'b' $_ }`, `gi ${F} | Set-Content -Value x, y`,
    `gi ${F} | % { Set-Content -Path $_ -Value x }`, `gi ${F} | Set-Content -Path (Join-Path out.txt x)`, `gi ${F} | Set-Content -Path out.txt, ${F}`, `gi ${F} | Set-Content -Path ("o" + "ut")`,
    `gi ${F} | Copy-Item -Destination { "out" }`, `gi ${F} | Remove-Item -Path 'a' -Path ${F}`, `gi ${F} | % { Copy-Item $_ "backup dir/$($_.Name)" }`, `gi ${F} | Set-Content -Path ${F}`,
    `gi ${F} | Set-Content out.txt -Value x -Path ${F}`, `gi ${F} | Set-Content \u202eout.txt`,
    `gci .claude | Rename-Item -NewName x`, `gi ${F} | & Remove-Item`, `dir ${F} | Add-Content -Value x`, `gi ${F} | Remove-Item.exe`,
  ];
  const allowed = [
    `gi ${F} | Get-Content`, `ls ${F} | Select Name`, `ls .claude | Select-String rm`, `ls .claude | grep rm`, `gi ${F} | Format-List`,
    // the writer names its own path: what comes down the pipe is read, or becomes its value
    `Get-Content ${F} | Set-Content out.txt`, `gi ${F} | Out-File list.txt`, `gi ${F} | Copy-Item -Destination backup.json`, `gi ${F} | Out-File -FilePath list.txt`,
    `gi ${F} | Set-Content -Path out.txt`, `gi ${F} | Add-Content -LiteralPath log.txt`, `gi ${F} | Remove-Item -Path dist -Recurse`, `gi ${F} | Remove-Item dist`,
    `gi ${F} | % { $n = 1; Set-Content out.txt $_ }`, `gi ${F} | Copy-Item dest.json`,
    `gi ${F} | Remove-Item -Path dist -Force`, `gi ${F} | Set-Content -Path out.txt -Value x`, `gi ${F} | Out-File -FilePath list.txt -Encoding utf8 -Width 80`,
    `gi ${F} | Set-Content -Value x out.txt`, `gi ${F} | Remove-Item -Path:dist`, `gi ${F} | Remove-Item -Confirm:$false dist`, `gi ${F} | Add-Content -Path 'log.txt' -NoNewline`,
    `gi ${F} | % { Copy-Item $_ backup.json }`, `gi ${F} | Move-Item x y`, `gi ${F} | Copy-Item -Path src.json -Destination dst.json`, `gi ${F} | Rename-Item a b`,
    `gi ${F} | Set-Content -Value 'a b' out.txt`, `gi ${F} | Set-Content "my out.txt" -Value x`, `gi ${F} | Remove-Item 'my dir'`, `gi ${F} | % { Copy-Item $_ 'my backup.json' }`,
    `gi ${F} | Set-Content -Path 'my out.txt' -Value x`, `gi ${F} | Set-Content -Path out.txt -Value 'a b'`,
    // read-then-write with the stage in the plain shape
    `gi ${F} | Set-Content -Path out.txt -Value 'a b'`, `gi ${F} | Add-Content -LiteralPath log.txt -Value x`, `gi ${F} | Out-File -FilePath list.txt -Encoding utf8`, `gi ${F} | Copy-Item -Destination backup.json`,
    'gi README.md | Remove-Item', "'a' | Set-Content x.txt", 'ls dist | rm', 'gi src/x.ts | Move-Item -Destination y',
  ];
  for (const role of ['builder', 'lead']) {
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`),
      ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
  }
});

// How the time grows, not a wall-clock total a busy machine can pass or miss (#5227): each long command is judged at k and at 2k
// times its size, the best of up to three runs each; linear work grows by about 2, and anything over 3.2 on a run of 300 ms or more
// is not linear
test('#5124: a long pipeline is judged in linear time', () => {
  const F = '.claude/settings.json';
  const cases: [string, (k: number) => string][] = [
    ['select-object stages', (k) => `gi ${F}` + ' | Select-Object'.repeat(10000 * k)], ['rm stages', (k) => 'gi README.md' + ' | rm'.repeat(10000 * k)],
    ['short stages', (k) => 'ls ' + 'a|'.repeat(25000 * k) + 'rm'], ['blocks with statements', (k) => `gi ${F} | % { ` + '$n = 1; '.repeat(15000 * k) + '}'],
    ['repeated options', (k) => `gi ${F} | ` + 'Set-Content -Value '.repeat(2500 * k) + '-Path x'], ['one long call', (k) => 'gi README.md | & (gcm ' + 'a'.repeat(50000 * k) + ')'],
    ['quoted words', (k) => `gi ${F} | Set-Content -Value ` + "'a b' ".repeat(15000 * k) + 'x'], ['open parentheses', (k) => `gi ${F} | Set-Content -Value ` + '('.repeat(50000 * k)],
    ['open quotes', (k) => `gi ${F} | Set-Content -Value ` + "'".repeat(50001 * k)], ['nested openers', (k) => `gi ${F} | % { ` + '{ ( '.repeat(15000 * k) + 'x'],
    ['blanks', (k) => `gi ${F} |` + ' '.repeat(100000 * k) + 'x'], ['parentheses and blanks', (k) => `gi ${F} | ` + '( '.repeat(25000 * k) + 'x'],
    ['glued quotes', (k) => `gi ${F} | Set-Content -Value ` + "a'b c' ".repeat(15000 * k) + 'x'],
  ];
  const time = (command: string) => {
    const from = performance.now();
    ask(command);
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

// #5249: a parameter written with the colon last (-Value: x, -Path: 'x y') binds the next word, as -Value x does
test('#5249: -Name: value binds the next word as the value; the plain colon forms and a drive or scope stay free', () => {
  const F = '.claude/settings.json';
  const refused = [
    `gi ${F} | Set-Content -Value: x`, `gi ${F} | Set-Content -Encoding: utf8 -Value x`, `gi ${F} | Add-Content -Value: x`, `gi ${F} | % { Copy-Item -Path: 'x y' $_ }`,
    `gi ${F} | Set-Content -Value: x -Encoding: utf8`, `gi ${F} | Out-File -Encoding: utf8`, `gi ${F} | Remove-Item -Force: $true`, `gi ${F} | Set-Content -Value:`, `gi ${F} | Set-Content -Value: x -Path: $_`,
    `gi ${F} | Set-Content -Path: x -Path: y`, `gci .claude | Remove-Item -Force: 1`, `gci .claude | Remove-Item -Confirm: 0`, `gci .claude | Remove-Item -Recurse: 1 -Force: 1`, `gi ${F} | Set-Content -Force: 1 -Value x`, `gi ${F} | Set-Content -NoNewline: 1 -Value x`, `gi ${F} | Remove-Item -Force:`, `gi ${F} | % { Copy-Item -Destination: $_ x }`, `gi ${F} | % { Copy-Item x -Destination: $_ }`, `gi ${F} | Set-Content -Bogus: x`,
  ];
  const allowed = [
    `gi ${F} | Set-Content -Path: out.txt -Value: x`, `gi ${F} | Set-Content -Path: out.txt`, `gi ${F} | Set-Content -Path:out.txt -Value x`, `gi notes.txt | Set-Content -Value: x`, `gi notes.txt | Remove-Item -Force: 1`, `gi ${F} | Set-Content -Path: out.txt -Force: 1 -Value x`,
    `gi notes.txt | Add-Content -Encoding: utf8 -Value: x`, `gi x | % { Copy-Item -Path: 'x y' $_ }`, `gi ${F} | Set-Content -LiteralPath: 'out dir/a.txt' -Value: x`,
    `Get-Content ${F} | Set-Content -Path: out.txt`, `gi ${F} | Select-Object -Property: Name`, 'gc C:\w\notes.txt', "$env:X = 'a'; gc notes.txt", `gi ${F} | Out-String`,
  ];
  for (const role of ['builder', 'reviewer', 'lead']) {
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`), ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
  }
});

test('#5249: long runs of colon parameters are read in linear time', () => {
  const F = '.claude/settings.json';
  const cases: [string, (k: number) => string][] = [
    ['colon options', (k) => `gi ${F} | Set-Content ` + '-Encoding: utf8 '.repeat(2500 * k) + '-Path: x'], ['lone colons', (k) => `gi ${F} | Set-Content ` + '-Value: '.repeat(5000 * k) + 'x'],
    ['colon words', (k) => `gi ${F} | Set-Content -Value ` + 'a: '.repeat(10000 * k) + 'x'],
  ];
  const time = (c: string) => {
    const from = performance.now();
    ask(c);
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

// #5154: PowerShell writes the pipe-stage reader (#5124) left open
test('#5154: a .NET write on the piped object, a variable carrying a fenced item, and clp, Unblock-File and Set-AuthenticodeSignature are refused; reads stay free', () => {
  const F = '.claude/settings.json';
  const refused = [
    // a .NET static write given the piped object
    `gi ${F} | % { [IO.File]::WriteAllText($_.FullName, 'x') }`, `gi ${F} | % { [System.IO.File]::WriteAllText($_.FullName, 'x') }`, `gi ${F} | ForEach-Object { [IO.File]::Delete($_.FullName) }`,
    `gi ${F} | % { [IO.File]::AppendAllText($_.PSPath, 'x') }`, `gi ${F} | % { [IO.File]::Move($_.FullName, 'y') }`, `gi ${F} | % { [IO.File]::Open($_.FullName, 'Open', 'Write') }`,
    // a variable that carries the item to a later writer, by assignment or -OutVariable
    `$f = gi ${F}; $f | rm`, `$f = Get-Item ${F}; $f | Remove-Item`, `$f = gi ${F}; $f | Set-Content -Value x`, `gi ${F} -OutVariable f; $f | rm`, `gi ${F} -ov f | Out-Null; $f | rm`,
    `$f = gi ${F}; Remove-Item $f`, `$f = gi ${F}; Remove-Item -Path $f`, `$f = gi ${F}; [IO.File]::WriteAllText($f.FullName, 'x')`, `$a = 1; $f = gi ${F}; $a = 2; $f | rm`,
    // the cmdlets that rewrite a file's zone mark, signature or properties
    `clp ${F} x`, `Unblock-File ${F}`, `Set-AuthenticodeSignature ${F} $cert`, `gi ${F} | Unblock-File`, `gi ${F} | clp -Name x`, `gi ${F} | Set-AuthenticodeSignature -Certificate $c`,
  ];
  const allowed = [
    `gi notes.txt | % { [IO.File]::ReadAllText($_.FullName) }`, `gi ${F} | % { [IO.File]::ReadAllText($_.FullName) }`, `gi ${F} | % { [IO.File]::GetLastWriteTime($_.FullName) }`,
    `gi notes.txt | % { [IO.File]::WriteAllText($_.FullName, 'x') }`, `gi ${F} | % { [IO.File]::WriteAllText('out.txt', 'x') }`,
    `$f = gi notes.txt; $f | rm`, `$f = gi ${F}; $f | Get-Content`, `$f = gi ${F}; $f.FullName`, `$f = gi ${F}; $g = 1; $g | Out-Null`,
    `Unblock-File notes.txt`, `Get-ChildItem | % { $_.Name }`, `gi notes.txt | Unblock-File`,
  ];
  for (const role of ['builder', 'reviewer', 'lead']) {
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`), ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
  }
});

// #5154 round two: carry items, not values
test('#5154: a carrier holds a fenced item or its path, in any spelling and through hops; values read from the file are not carriers', () => {
  const F = '.claude/settings.json';
  const refused = [
    // re-assignment from itself, a cast, a pipe, hops
    `$f = gi ${F}; $f = $f; $f | rm`, `$f = gi ${F}; $f = @($f); $f | rm`, `$f = gi ${F}; $f = $f | select; $f | rm`, `$f = gi ${F}; $g = $f; $g | rm`, `$f = gi ${F}; $g = $f; rm $g`,
    `$f = gi ${F}; $g = ($f); $h = $g; Remove-Item $h`,
    // other spellings of the name and of the assignment
    `\${f} = gi ${F}; \${f} | rm`, `$f = gi ${F}; \${f} | rm`, `[object]$f = gi ${F}; $f | rm`, `$global:f = gi ${F}; $global:f | rm`, `$script:f = gi ${F}; $f | rm`, `($f = gi ${F}) | Out-Null; $f | rm`,
    `sv f (gi ${F}); $f | rm`, `Set-Variable -Name f -Value (gi ${F}); $f | rm`, `New-Variable f (gi ${F}); rm $f`, `Set-Variable f (gi ${F}); $f | rm`,
    // -OutVariable and -PipelineVariable in any abbreviation
    `gi ${F} -OutVar f; $f | rm`, `gi ${F} -OutV f; $f | rm`, `gi ${F} -OutVariable 'f'; $f | rm`, `gi ${F} -ov +f; $f | rm`, `gi ${F} -OutVariable:f; $f | rm`,
    `gi ${F} -pv p | % { [IO.File]::Delete($p.FullName) }`, `gi ${F} -PipelineVariable p | % { Remove-Item $p }`, `gci .claude -PipelineVariable p | % { rm $p }`,
    // a path property of a carrier or of the piped item
    `gi ${F} | % { $p = $_.FullName; [IO.File]::WriteAllText($p, 'x') }`, `gi ${F} | % { $p = $_.PSPath; Remove-Item $p }`, `$f = gi ${F}; $p = $f.FullName; [IO.File]::Delete($p)`,
    `$p = (Resolve-Path ${F}).Path; Remove-Item $p`, `$p = (gi ${F}).FullName; rm $p`, `$p = Convert-Path ${F}; Set-Content $p x`,
    // .NET writers
    `gi ${F} | % { [IO.StreamWriter]::new($_.FullName) }`, `gi ${F} | % { New-Object IO.StreamWriter($_.FullName) }`, `gi ${F} | % { New-Object System.IO.StreamWriter $_.FullName }`,
    `gi ${F} | % { [IO.File]::Create($_.FullName) }`, `gi ${F} | % { [IO.File]::Open($_.FullName, 'Open', 'Write') }`, `gi ${F} | % { [IO.FileStream]::new($_.FullName, 'Open', 'ReadWrite') }`,
    `gi ${F} | % { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($_.FullName) }`, `$f = gi ${F}; [IO.StreamWriter]::new($f.FullName)`,
    // a name looked up or run at run time after a carrier is set
    `$f = gi ${F}; (Get-Variable f).Value | rm`, `$f = gi ${F}; $n = 'f'; (gv $n).Value | Remove-Item`, `$f = gi ${F}; iex '$f | rm'`, `$f = gi ${F}; $ExecutionContext.InvokeCommand.InvokeScript('$f | rm')`,
  ];
  const allowed = [
    // values read from the file or the item
    `$exists = Test-Path ${F}; if ($exists) { Write-Output ok } else { New-Item notes.txt }`, `$cfg = Get-Content ${F} -Raw | ConvertFrom-Json; Set-Content model.txt $cfg.model`,
    `$n = (Get-Content ${F}).Count; Add-Content log.txt "lines: $n"`, `$t = (gi ${F}).LastWriteTime; New-Item stamp.txt -Value $t`, `$len = (gi ${F}).Length; Set-Content size.txt $len`,
    `$h = Get-FileHash ${F}; Set-Content hash.txt $h.Hash`, `$f = gi ${F}; $c = Get-Content $f; Set-Content out.txt $c`, `$f = gi ${F}; $n = $f.Length; Set-Content out.txt $n`,
    // reads, ordinary items
    `$f = gi ${F}; $f | Get-Content`, `$f = gi ${F}; $f.FullName`, `$f = gi ${F}; $g = 1; $g | Out-Null`, `$f = gi notes.txt; $f | rm`, `$p = (gi notes.txt).FullName; Remove-Item $p`,
    `gi ${F} | % { [IO.File]::ReadAllText($_.FullName) }`, `gi ${F} | % { [IO.File]::Open($_.FullName, 'Open', 'Read') }`, `gi ${F} | % { [IO.File]::OpenRead($_.FullName) }`, `gi ${F} | % { [IO.File]::Open($_.FullName, 'Open', 'Read', 'ReadWrite') }`,
    `gi ${F} -OutVariable f | Out-Null; $f.Length`, `$f = gi notes.txt; (Get-Variable f).Value | Out-Null`, `Get-Variable | Out-Null`,
  ];
  for (const role of ['builder', 'reviewer', 'lead']) {
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`), ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
  }
});

// #5154 round three: no variable is followed. After an item command on a fenced path, a writer needs a plain unfenced target
test('#5154: after an item command on a fenced path a writer needs a plain unfenced target; content uses stay allowed', () => {
  const F = '.claude/settings.json';
  const refused = [
    // the spellings that dropped the item in round two
    `gi ${F} | sv f; $f | rm`, `$f = $g = gi ${F}; $f | rm`, `[void]($f = gi ${F}); Remove-Item $f`, `$f ??= gi ${F}; $f | rm`, `$variable:f = gi ${F}; Remove-Item $variable:f`,
    `$f = gi ${F}; Remove-Item $f.ToString()`, `$p = (gi ${F}).ProviderPath; Remove-Item $p`, `$f = gi ${F}; Set-Content $f x`, `$f = gi ${F}; Set-Content -Path $f -Value x`,
    // a computed or fenced target after the item command
    `gi ${F} | Out-Null; $d = 'out.txt'; Set-Content $d x`, `gi ${F} | Out-Null; Set-Content (Join-Path . x) y`, `gi ${F} | Out-Null; echo hi > $out`, `gi ${F} | Out-Null; echo hi > ${F}`,
    `gi ${F} | Out-Null; Remove-Item ${F}`, `gi ${F} | Out-Null; Set-Content -Path ${F} -Value x`, `gi ${F} | Out-Null; [IO.File]::WriteAllText($p, 'x')`, `gi ${F} | Out-Null; [IO.File]::Delete(${F})`,
    `gi ${F} | Out-Null; Set-Content`, `gi ${F} | Out-Null; Set-Content -Bogus y x`,
    `Get-ItemProperty ${F} | Out-Null; Remove-Item $x`, `Resolve-Path ${F} | Out-Null; Remove-Item $x`, `Convert-Path ${F} | Out-Null; Remove-Item $x`, `gci .claude | Out-Null; Remove-Item $x`,
    `[IO.FileInfo]::new('${F}') | Out-Null; Remove-Item $x`,
  ];
  const allowed = [
    // content uses of the item, and a plain target of its own
    `gi ${F} | Out-Null; Add-Content log.txt "checked $f"`, `gi ${F} -OutVariable f; Set-Content out.txt $f.Name`, `$f = gi ${F}; New-Item notes.txt`, `$f = gi ${F}; Add-Content log.txt "checked $f"`,
    `$f = gi ${F}; echo hi > out.txt`, `gi ${F} | Out-Null; echo $? 2>&1`, `$f = gi ${F}; $f.Length | Set-Content size.txt`, `$f = gi ${F}; Set-Content -Path out.txt -Value $f.FullName`,
    `$f = gi ${F}; Remove-Item 'my dir'`, `$f = gi ${F}; [IO.File]::WriteAllText('out.txt', $f.Name)`, `$f = gi ${F}; Copy-Item notes.txt backup.txt`, `$f = gi ${F}; $f | Get-Content | Set-Content out.txt`,
    `$f = gi ${F}; [IO.File]::Open($f.FullName, 'Open', 'Read', 'ReadWrite')`, `$exists = Test-Path ${F}; if ($exists) { Write-Output ok } else { New-Item notes.txt }`,
    `$cfg = Get-Content ${F} -Raw | ConvertFrom-Json; Set-Content model.txt $cfg.model`, `$n = (Get-Content ${F}).Count; Add-Content log.txt "lines: $n"`, `$t = (gi ${F}).LastWriteTime; New-Item stamp.txt -Value $t`,
    `$f = gi notes.txt; $f | rm`, `$p = (gi notes.txt).FullName; Remove-Item $p`, `Get-Variable | Out-Null`, `$f = gi ${F}; $f.FullName`,
  ];
  for (const role of ['builder', 'reviewer', 'lead']) {
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`), ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
  }
});

// #5154 round three, the lead's line: where the piped item is the path that changes, an own plain path does not make it safe
test('#5154: a move or rename with no source of its own takes the piped item away; content writers and copies with a plain path stay allowed', () => {
  const F = '.claude/settings.json';
  const refused = [
    `gi ${F} | Move-Item -Destination out.txt`, `gi ${F} | Rename-Item -NewName x`, `gi ${F} | Move-Item out.txt`, `gi ${F} | mi -Destination out.txt`, `gi ${F} | mv -Destination:out.txt`,
    `gi ${F} | ren -NewName x`, `gi ${F} | rni -NewName:x`, `gi ${F} | Move-Item $_ out.txt`, `gi ${F} | Out-Null; Move-Item -Destination out.txt`, `gi ${F} | Out-Null; Rename-Item -NewName x`,
    `gi ${F} | Remove-Item`, `gi ${F} | Clear-Content`, `gi ${F} | Clear-Item`, `gi ${F} | Set-ItemProperty -Name x -Value y`, `gi ${F} | Set-Acl`, `gi ${F} | Unblock-File`,
    `gi ${F} | Copy-Item -Destination ${F}`, `gi ${F} | Copy-Item -Destination $d`, `gi ${F} | Move-Item ${F} y`, `gi ${F} | Move-Item x ${F}`,
  ];
  const allowed = [
    `gi ${F} | Copy-Item -Destination backup.json`, `gi ${F} | Move-Item x y`, `gi ${F} | Rename-Item a -NewName b`, `gi ${F} | Set-Content -Path out.txt`, `gi ${F} | Out-File list.txt`,
    `gi ${F} | Add-Content -LiteralPath log.txt`, `gi ${F} | Copy-Item dest.json`, `gi ${F} | Move-Item -Path a -Destination b`,
  ];
  for (const role of ['builder', 'reviewer', 'lead']) {
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`), ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
  }
});

// #5154 round three, second check: tools with no target word are left to the fence's rules; target-word writers are read; a writer written before the item command is judged too
test('#5154: git, npm and pip stay allowed beside an item command; Tee-Object, Export-*, archives and -OutFile are read for their target; a writer before the item command is judged', () => {
  const F = '.claude/settings.json';
  const refused = [
    `gi ${F} | Out-Null; Tee-Object -FilePath $x`, `gi ${F} | Out-Null; Tee-Object $x`, `gi ${F} | Out-Null; Export-Csv $p`, `gi ${F} | Out-Null; Export-Clixml -Path $p`, `gi ${F} | Out-Null; epcsv $p`,
    `gi ${F} | Out-Null; Compress-Archive a $dest`, `gi ${F} | Out-Null; Compress-Archive -Path a -DestinationPath $d`, `gi ${F} | Out-Null; Expand-Archive z $d`, `gi ${F} | Out-Null; Expand-Archive -Path z`,
    `gi ${F} | Out-Null; iwr https://x -OutFile $o`, `gi ${F} | Out-Null; Invoke-WebRequest https://x -OutFile ${F}`, `gi ${F} | Out-Null; irm https://x -Bogus y -OutFile o.txt`, `gi ${F} | Out-Null; Tee-Object -FilePath ${F}`,
    // a writer written before the item command that runs after it
    `rm $x; $x = gi ${F}`, `foreach ($i in 1) { Remove-Item $x; $x = gi ${F} }`, `$b = { Remove-Item $x }; $x = gi ${F}; & $b`, `$x = gi ${F}; & { Remove-Item $x }`, `filter f { Remove-Item $_ }; gi ${F} | f`,
    `while ($i -lt 1) { Set-Content $x y; $x = gi ${F}; $i++ }`, `[IO.File]::Delete($x); $x = gi ${F}`, `echo hi > $out; gi ${F} | Out-Null`,
  ];
  const allowed = [
    `gi ${F} | Out-Null; git add -A; git status`, `gi ${F} | Out-Null; npm install`, `gi ${F} | Out-Null; git pull; git stash`, `gi ${F} | Out-Null; pip install x`, `gi ${F} | Out-Null; tee out.txt`,
    `gi ${F} | Out-Null; Tee-Object -FilePath log.txt`, `gi ${F} | Out-Null; Export-Csv out.csv`, `gi ${F} | Out-Null; Export-Clixml -Path o.xml`, `gi ${F} | Out-Null; Compress-Archive src out.zip`,
    `gi ${F} | Out-Null; Compress-Archive -Path src -DestinationPath out.zip -Force`, `gi ${F} | Out-Null; Expand-Archive z.zip dest`, `gi ${F} | Out-Null; iwr https://x -OutFile page.html`, `gi ${F} | Out-Null; iwr https://x -UseBasicParsing`,
    `gi ${F} | Out-Null; irm https://x`, `rm out.txt; $x = gi ${F}`, `$x = gi notes.txt; rm $y`,
  ];
  for (const role of ['builder', 'reviewer', 'lead']) {
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`), ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
  }
});

// #5154 round five: tee and a computed word are judged again
test('#5154: tee, curl -o, Start-Transcript, cmd /c copy and a .NET call through a parenthesised type are refused when the target is computed; plain tools stay allowed', () => {
  const F = '.claude/settings.json';
  const refused = [
    `$f = gi ${F}; 'x' | tee $f`, `$f = gi ${F}; tee -FilePath $f`, `$f = gi ${F}; curl.exe -o $f https://x`, `$f = gi ${F}; Start-Transcript -Path $f`,
    `$f = gi ${F}; cmd /c copy /y notes.txt $f`, `$f = gi ${F}; ([IO.File])::Delete($f.FullName)`, `$f = gi ${F}; ([IO.File])::WriteAllText($f.FullName, 'x')`, `$f = gi ${F}; $t = [IO.File]; $t::Delete($f.FullName)`,
    `$f = gi ${F}; ([IO.StreamWriter])::new($f.FullName)`, `$f = gi ${F}; ([Microsoft.VisualBasic.FileIO.FileSystem])::DeleteFile($f.FullName)`, `gi ${F} | Out-Null; tee ${F}`, `gi ${F} | Out-Null; tee $x`,
    `gi ${F} | Out-Null; wget -O $o https://x`, `gi ${F} | Out-Null; Start-Transcript $o`,
  ];
  const allowed = [
    `gi ${F} | Out-Null; tee out.txt`, `gi ${F} | Out-Null; tee -a out.txt`, `gi ${F} | Out-Null; git add -A; git status`, `gi ${F} | Out-Null; npm install`, `gi ${F} | Out-Null; pip install x`,
    `gi ${F} | Out-Null; ([IO.File])::ReadAllText('notes.txt')`, `gi ${F} | Out-Null; ([IO.File])::WriteAllText('out.txt', 'x')`, `gi ${F} | Out-Null; curl.exe https://x`,
  ];
  for (const role of ['builder', 'reviewer', 'lead']) {
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`), ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
  }
});

// #5154 round six: a copy, move or replace writes its second argument too; tee takes -Variable and -pv
test('#5154: every path of a .NET copy, move or replace must be plain and unfenced; tee takes its value options', () => {
  const F = '.claude/settings.json';
  const refused = [
    `$f = gi ${F}; [IO.File]::Copy('a.txt', $f.FullName)`, `$f = gi ${F}; [IO.File]::Copy('a.txt', $f.FullName, $true)`, `$f = gi ${F}; [IO.File]::Move('a.txt', $f.FullName)`, `$f = gi ${F}; [System.IO.File]::Replace('a', $f.FullName, 'b')`,
    `$f = gi ${F}; [IO.File]::Replace('a', 'b', $f.FullName)`, `$f = gi ${F}; ([IO.File])::Copy('a.txt', $f.FullName)`, `$f = gi ${F}; $t = [IO.File]; $t::Move('a', $f.FullName)`,
    `$f = gi ${F}; [Microsoft.VisualBasic.FileIO.FileSystem]::CopyFile('a', $f.FullName)`, `$f = gi ${F}; [Microsoft.VisualBasic.FileIO.FileSystem]::MoveFile('a', $f.FullName, $true)`,
    `$f = gi ${F}; [IO.Directory]::Move('d', $f.FullName)`, `gi ${F} | Out-Null; [IO.File]::Copy('a.txt', '${F}')`, `gi ${F} | Out-Null; [IO.File]::Copy('${F}', 'b.txt')`,
    `gi ${F} | Out-Null; [IO.File]::Copy('a.txt')`, `gi ${F} | Out-Null; [IO.File]::Copy('a.txt', 'b.txt' + $x)`,
    // a curly quote closes a PowerShell string, so what looks like one quoted word is a concatenation
    `$f = gi ${F}; [IO.File]::Delete('’ + $f.FullName + ‘')`, `$f = gi ${F}; [IO.File]::Delete("” + $f.FullName + “")`,
    // the arguments are read to 300 characters: a call cut off there has not ended
    ...Array.from({ length: 40 }, (_, i) => `gi ${F} | Out-Null; [IO.File]::Copy('a.txt',${' '.repeat(265 + i)}'.cla' + 'ude/settings.json')`),
    ...Array.from({ length: 40 }, (_, i) => `gi ${F} | Out-Null; [IO.File]::Delete(${' '.repeat(265 + i)}'.cla' + 'ude/settings.json')`),
  ];
  const allowed = [
    `gi ${F} | Out-Null; [IO.File]::Copy('a.txt', 'b.txt')`, `gi ${F} | Out-Null; [IO.File]::Move('a', 'b')`, `gi ${F} | Out-Null; [IO.File]::Copy('a.txt', 'b.txt', $true)`, `gi ${F} | Out-Null; [IO.File]::Replace('a', 'b', 'c')`,
    `gi ${F} | Out-Null; [Microsoft.VisualBasic.FileIO.FileSystem]::CopyFile('a', 'b')`, `gi ${F} | Out-Null; tee out.txt -Variable v`, `gi ${F} | Out-Null; Tee-Object -FilePath out.txt -pv p`, `gi ${F} | Out-Null; tee -Variable v out.txt`,
  ];
  for (const role of ['builder', 'reviewer', 'lead']) {
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`), ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
  }
});

test('#5154: blanks around a .NET type are read in linear time', () => {
  const time = (c: string) => {
    const from = performance.now();
    ask(c);
    return performance.now() - from;
  };
  const F = '.claude/settings.json';
  const slow: string[] = [];
  for (const [name, make] of [['blanks after the bracket', (k: number) => `gi ${F} | Out-Null; ([IO.File]` + ' '.repeat(80000 * k) + 'x'], ['blanks around the paren', (k: number) => `gi ${F} | Out-Null; ([IO.File]` + ' '.repeat(80000 * k) + ') ' + ' '.repeat(80000 * k) + 'x'],
    ['blanks after a stream type', (k: number) => `gi ${F} | Out-Null; ([IO.StreamWriter]` + ' '.repeat(80000 * k) + 'x'], ['blanks after a variable type', (k: number) => `gi ${F} | Out-Null; $t` + ' '.repeat(80000 * k) + 'x']] as const) {
    let t1 = time(make(1)), t2 = time(make(2));
    for (let again = 1; again < 3 && t2 >= 300 && t2 / Math.max(t1, 20) > 3.2; again++) { t1 = Math.min(t1, time(make(1) + ' '.repeat(again))); t2 = Math.min(t2, time(make(2) + ' '.repeat(again))); }
    if (t2 >= 300 && t2 / Math.max(t1, 20) > 3.2) slow.push(`${name}: ${Math.round(t1)} ms, ${Math.round(t2)} ms at twice the size`);
  }
  assert.deepEqual(slow, []);
});

test('#5154: long runs of variables, carriers and .NET calls are read in linear time', () => {
  const F = '.claude/settings.json';
  const cases: [string, (k: number) => string][] = [
    ['assignments', (k) => `gi ${F}; ` + '$a = 1; '.repeat(15000 * k) + '$f | rm'], ['carrier uses', (k) => `$f = gi ${F}; ` + 'Write-Output $f; '.repeat(10000 * k)],
    ['many carriers', (k) => Array.from({ length: 3000 * k }, (_, i) => `$v${i} = gi ${F}`).join('; ')], ['out variables', (k) => `gi ${F} ` + '-ov f '.repeat(15000 * k)],
    ['casts', (k) => '[a]'.repeat(20000 * k) + `$f = gi ${F}; $f | rm`], ['abbreviated options', (k) => `gi ${F} ` + '-OutVa f '.repeat(10000 * k)], ['carrier hops', (k) => `$f = gi ${F}; ` + '$g = $f; '.repeat(10000 * k) + '$g | rm'],
    ['set variables', (k) => `$f = gi ${F}; ` + 'sv a (gi x); '.repeat(10000 * k)], ['blind lookups', (k) => `$f = gi ${F}; ` + 'gv x; '.repeat(10000 * k) + 'ls'], ['open dotnet heads', (k) => `$f = gi ${F}; ` + '[IO.File]::Open($f, '.repeat(10000 * k)],
    ['writers after an item', (k) => `gi ${F} | Out-Null; ` + 'Set-Content out.txt x; '.repeat(8000 * k)], ['redirects after an item', (k) => `gi ${F} | Out-Null; ` + 'echo a > o.txt; '.repeat(10000 * k)],
    ['options of a writer', (k) => `gi ${F} | Out-Null; Set-Content ` + '-Encoding utf8 '.repeat(5000 * k) + 'out.txt'], ['quoted words of a writer', (k) => `gi ${F} | Out-Null; Set-Content out.txt ` + "'a b' ".repeat(15000 * k)],
    ['.net heads after an item', (k) => `gi ${F} | Out-Null; ` + "[IO.File]::WriteAllText('o.txt', 'x'); ".repeat(5000 * k)],
    ['dotnet calls', (k) => `gi ${F} | % { ` + '[IO.File]::ReadAllText($_.FullName); '.repeat(5000 * k) + '}'], ['open dotnet', (k) => `gi ${F} | % { [IO.File]::Open(` + ' + ' + "'".repeat(50000 * k)],
  ];
  const time = (c: string) => {
    const from = performance.now();
    ask(c);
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
