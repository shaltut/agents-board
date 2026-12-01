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
