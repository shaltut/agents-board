// #5171: a fenced path reached through a PowerShell variable, through a cd into its parent folder, or as a repo-level
// .gemini; and writes to the Env: drive that change a seat variable (PR 328 and PR 329 reviews). Pure: evaluate() only;
// every command here is asked of the guard, never run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { editFence, evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, shell: string | undefined = 'powershell') => evaluate({ tool: 'shell', command, shell, role: 'builder', cwd: '/repo' }) as { allow: boolean; kind?: string; reason?: string };
const refused = (rows: string[], why?: RegExp) => {
  for (const c of rows) {
    const v = ask(c);
    assert.equal(v.allow, false, `must refuse: ${c}`);
    if (why) assert.match(v.reason ?? '', why, c);
  }
};
const passes = (rows: string[]) => {
  for (const c of rows) assert.deepEqual(ask(c), { allow: true }, `must allow: ${c}`);
};
const FENCED = /the fence \(#4345\)/;
const SEAT = /changing CB_ROLE or CB_AGENT/;

test('a variable that holds a fenced path, given to a writer or remover, is that path', () => {
  refused([
    "$a='x','.claude/settings.json'; Remove-Item $a",
    "$a = '.claude/settings.json'; Remove-Item $a",
    "$a='x','.claude/settings.json'; Set-Content $a 'y'",
    "$a='x','.claude/settings.json'; Remove-Item -Path $a",
    "$a='x','.claude/settings.json'; Remove-Item -LiteralPath ${a}",
    "$a='x','.claude/settings.json'; foreach ($f in $a) { Remove-Item $f }",
    "$a='.claude'; Remove-Item \"$a/settings.json\"",
    "$d='.claude'; Set-Content \"$d/settings.json\" x",
    "$a = @('x', '.codex/hooks.json'); Remove-Item $a",
    "$a='x'; $a += '.claude/settings.json'; Remove-Item $a",
    "$a='.claude/settings.json'; $b=$a; Remove-Item $b",
    "$A='opencode.json'; Remove-Item $a",
    "$p = '~/.gemini/settings.json'; Out-File $p",
    "$p = 'x'\n$p = '.claude/settings.json'\nSet-Content $p z",
  ], FENCED);
});

test('an ordinary variable is no false block', () => {
  passes([
    '$files = Get-ChildItem *.ts; Remove-Item $files',
    "$a='x','y.txt'; Remove-Item $a",
    '$a = Get-Content list.txt; Remove-Item $a',
    '$s = & cmd .claude/settings.json; Remove-Item $s',
    "$p = '.claude/settings.json'; Get-Content $p",
    "$p = '.claude/settings.json'; Test-Path $p",
    '$n = 3; Set-Content out.txt $n',
    '$env:FOO = "x"; Set-Content foo.txt $env:FOO',
  ]);
});

test('after a cd into the folder above a fenced one, its relative name is the fenced path', () => {
  refused([
    'Set-Location ~/.config; Remove-Item opencode',
    'Set-Location ~/.config; Set-Content opencode/plugins/x.js x',
    'cd ~/.config; Remove-Item -Recurse opencode',
    'cd $HOME/.config; Remove-Item opencode',
    'cd ~; cd .config; Remove-Item opencode',
    'pushd ~/.config; Remove-Item opencode',
    'cd ~/.config; echo x > opencode/plugins/x.js',
    'cd ~; Set-Content .gemini/settings.json x',
    'cd ~; Remove-Item .gemini',
    'cd ~/.config; Move-Item opencode ../elsewhere',
  ], FENCED);
  passes([
    'cd ~/.config; Set-Content foo.txt x',
    'cd ~/.config; Get-Content opencode/opencode.cfg',
    'cd ~/work; Set-Content notes.txt x',
    'cd ~; Set-Content notes.txt x',
    'cd ~/.config; cd ~/work; Remove-Item opencode',
  ]);
});

test('a .gemini folder in a repo is fenced like the home one, bar the two inert files', () => {
  refused([
    'Set-Content .gemini/settings.json x',
    'echo x > .gemini/settings.json',
    'Remove-Item -Recurse .gemini',
    String.raw`Set-Content .\.gemini\commands\x.toml x`,
    'cd .gemini; Set-Content settings.json x',
    'cp x.json /repo/.gemini/settings.json',
    'rm -rf .gemini',
  ], FENCED);
  assert.ok(editFence('.gemini/settings.json'));
  assert.ok(editFence('/repo/.gemini/commands/x.toml'));
  assert.equal(editFence('.gemini/styleguide.md'), null);
  assert.equal(editFence('/repo/.gemini/config.yaml'), null);
  passes(['Set-Content gemini-notes.md x', 'Set-Content docs/.gemini-style.md x', 'Set-Content .gemini/styleguide.md x', 'git add .gemini/styleguide.md']);
});

test('a write to the Env: drive that names a seat variable changes the seat', () => {
  refused([
    'Set-Content env:CB_ROLE x',
    'Set-Content -Path env:CB_ROLE -Value x',
    String.raw`Set-Content Env:\CB_AGENT x`,
    'Add-Content env:CB_ROLE x',
    'Clear-Content env:CB_ROLE',
    'Out-File env:CB_ROLE',
    "'x' | Out-File -FilePath env:CB_ROLE",
    "'x' > env:CB_ROLE",
    "'x' >> Env:CB_AGENT",
    'Set-Content env:CB_OPENCODE2_ACTIVE 1',
    'sc env:CB_ROLE x',
    'Set-Item env:CB_ROLE x',
    'New-Item -Path env: -Name CB_ROLE -Value x',
  ], SEAT);
  passes(['Set-Content env:FOO x', 'Get-Content env:CB_ROLE', 'Get-Item Env:CB_ROLE', '$env:FOO = "x"', "'x' > out.txt"]);
});

// PR 362 review: other spellings of the variable, command values, the content cmdlets on the Env: drive, and reads after a cd
// the ruling: a variable is judged as its value written inline. Main refuses the inline forms below, so the variable forms refuse;
// main allows Remove-Item (Get-Content list.txt) and Remove-Item (& cmd ...), so those variable forms pass
test('a variable is judged as the same value written inline', () => {
  refused([
    "$s = Get-Content .claude/settings.json -Raw; Set-Content out.txt $s",
    '$s = Get-Content .claude/settings.json; Remove-Item $s',
  ], FENCED);
  refused([
    'Set-Content out.txt (Get-Content .claude/settings.json -Raw)',
    'Remove-Item (Get-Content .claude/settings.json)',
  ], FENCED);
  passes(['Remove-Item (Get-Content list.txt)', 'Remove-Item (& cmd .claude/settings.json)']);
});

test('scoped and braced names, Set-Variable and command values that give a fenced path are that path', () => {
  refused([
    "$global:a='x','.claude/settings.json'; Remove-Item $global:a",
    "$script:a='.claude/settings.json'; Remove-Item $script:a",
    "${a}='.claude/settings.json'; Remove-Item ${a}",
    "$a='.claude/settings.json'; Remove-Item ${a}",
    "$env:A='.claude/settings.json'; Remove-Item $env:A",
    "Set-Variable a '.claude/settings.json'; Remove-Item $a",
    "Set-Variable -Name a -Value '.claude/settings.json'; Remove-Item $a",
    "sv a ('x','.claude/settings.json'); Remove-Item $a",
    "New-Variable a '.claude/settings.json'; Remove-Item $a",
    '$a = gi x.txt,.claude/settings.json; Remove-Item $a',
    '$a = Join-Path .claude settings.json; Remove-Item $a',
    "$a = (Join-Path '.claude' 'settings.json'); Set-Content $a x",
  ], FENCED);
  passes(['$a = Join-Path out build; Remove-Item $a', "Set-Variable a 'x.txt'; Remove-Item $a", '$global:n = 3; Set-Content out.txt $global:n']);
});

test('the content cmdlets change a seat variable from inside the Env: drive too', () => {
  refused(['Set-Location env:; Set-Content CB_ROLE lead', 'Set-Location env:; Add-Content CB_AGENT x', 'Set-Location env:; Clear-Content CB_ROLE', 'cd env:; Set-Item CB_ROLE x'], SEAT);
  passes(['Set-Location env:; Set-Content FOO x', 'Set-Location env:; Get-Content CB_ROLE']);
});

test('a read, or a > in text, after a cd into a folder that only holds fenced files is no write', () => {
  passes([
    "cd ~/.codex/sessions; grep -n 'a => b' x.json",
    'cd ~/.codex/sessions; echo $((a>b))',
    'cd ~/.codex/sessions && grep -c "=>" f.jsonl',
    'cd ../.. && git log --oneline -3 >/dev/null',
    'cd ~/.gemini && cat settings.json',
    'cat ~/.gemini/settings.json | head',
    'cb note 1 "it\'s done"; cd .. && ls',
  ]);
});

// PR 362 round two
test('Set-Variable and New-Variable are read with -Name and -Value in any order, abbreviated, quoted, with a colon', () => {
  refused([
    'Set-Variable -Value .claude/settings.json -Name a; Remove-Item $a', "Set-Variable -Name 'a' -Value '.claude/settings.json'; Remove-Item $a", "sv -Name:a -Value:'.claude/settings.json'; Remove-Item $a",
    'Set-Variable -Scope Global -Name a -Value .claude/settings.json; Remove-Item $a', 'Set-Variable -Force -Name a -Value .claude/settings.json; Remove-Item $a', "Set-Variable -Na a -Va '.claude/settings.json'; Remove-Item $a",
    "New-Variable -Name a -Value '.claude/settings.json' -Force; Remove-Item $a", "nv a '.claude/settings.json' -Option ReadOnly; Remove-Item $a", "Set-Variable a -Value ('x','.claude/settings.json'); Remove-Item $a",
    "Set-Variable -Name:'a' '.claude/settings.json'; Remove-Item $a", 'Set-Variable -Value (Join-Path .claude settings.json) -Name a; Remove-Item $a',
  ], FENCED);
  passes(["Set-Variable -Value 'x.txt' -Name a; Remove-Item $a", "Set-Variable -Scope Global -Name a -Value out; Remove-Item $a", 'sv -Name n -Value 3; Set-Content out.txt $n']);
});

test('a nested Join-Path is put together like the inline form', () => {
  refused([
    '$a = Join-Path (Join-Path . .claude) settings.json; Remove-Item $a', "$a = Join-Path (Join-Path '.' '.claude') 'settings.json'; Remove-Item $a",
    '$a = (Join-Path (Join-Path . .claude) settings.json); Set-Content $a x', 'Remove-Item (Join-Path (Join-Path . .claude) settings.json)',
  ], FENCED);
  passes(['$a = Join-Path (Join-Path out build) x.txt; Remove-Item $a']);
});

test('the cd walk judges command words only: a quoted sentence or a >/dev/null after a cd is no write', () => {
  passes([
    'cd .claude/x; cd ..; git worktree list >/dev/null', 'cd .claude/x; cd ..; git status 2>/dev/null',
    "cd /f/w/proj && echo \"unzip into the checkout's .claude/.\" >> notes.md", "cd docs && echo 'x). Agents rm;'", 'cd docs && echo "see .claude/settings.json" > notes.txt',
    "cd ~/.config && echo 'about opencode' >> notes.md",
  ]);
  refused(['cd ~/.config; Remove-Item opencode', 'cd .claude/x; cd ..; echo x > settings.json', 'cd ~/.config; echo x > opencode/opencode.json'], FENCED);
});

// PR 362 round three
const BSL = String.fromCharCode(92);
test('Set-Variable -Name takes a list of names: each is set', () => {
  refused([
    'Set-Variable -Name a,b -Value .claude/settings.json; Remove-Item $b', 'Set-Variable -Name a,b -Value .claude/settings.json; Remove-Item $a', "Set-Variable -Name 'a','b' -Value '.claude/settings.json'; Remove-Item $b",
    "sv a,b '.claude/settings.json'; Remove-Item $b", "Set-Variable -Value '.claude/settings.json' -Name x, y; Remove-Item $y",
  ], FENCED);
  passes(["Set-Variable -Name a,b -Value 'x.txt'; Remove-Item $b"]);
});

test('a member or index read of a variable is no path, and a fenced path a variable holds matters only where it reaches a write', () => {
  const d = `$d = Get-Content a.json -Raw | ConvertFrom-Json`;
  passes([
    `cd C:${BSL}tmp${BSL}s; ${d}; $cd = $d.c[0].docs; foreach ($x in $cd) { $x }`, `cd C:${BSL}tmp${BSL}s; ${d}; $cd = $d.items; foreach ($x in $cd) { $x }`, `cd C:${BSL}tmp${BSL}s; ${d}; foreach ($x in $d.c[0].docs) { $x }`,
    `$c = Join-Path $HOME '.gemini${BSL}config${BSL}config.json'; $v = $k.$n; "$n : $cnt $(if ($v -and -not ($v -is [array])) { '(' + (@($v.PSObject.Properties.Name) -join ',') + ')' })"`,
    `$c = Join-Path $HOME '.gemini${BSL}config${BSL}config.json'; Get-Content $c`, `$c = '.claude/settings.json'; $n = 1; Write-Output $n`,
  ]);
  refused([
    `$c = Join-Path $HOME '.gemini${BSL}config${BSL}config.json'; Set-Content $c x`, "$c = '.claude/settings.json'; Remove-Item $c", "$a = 'x','.claude/settings.json'; Remove-Item $a[1]",
    "$a = '.claude/settings.json'; [IO.File]::WriteAllText($a, 'x')", "$f = '.claude/settings.json'; 'x' | Set-Content $f", `$a = (Get-Content list.txt); $b = '.claude/settings.json'; Remove-Item $b`,
  ], FENCED);
});

test('a heredoc body after a cd is data for the relative-name walk', () => {
  passes(["cd /f/w/proj && cat <<'EOF'\ncopy = (await f()).copies[0]!\nEOF", "cd docs\ncat <<\"EOF\"\nrm opencode\nEOF\nls", "cd ~/.config && cat <<'EOF'\nx = opencode\nEOF"]);
  refused(["cd ~/.config\ncat <<'EOF'\nx\nEOF\nRemove-Item opencode", 'cd ~/.config; cat <<EOF > opencode/opencode.json\nx\nEOF'], FENCED);
});

// PR 362 round four
test('an assigned command is judged as it is: only a plain literal value is left out of the fence reading', () => {
  refused([
    '$null = Remove-Item .claude/settings.json', "$r = Set-Content .claude/settings.json x", '$x = & { Remove-Item .claude/settings.json }', '$x = 1 | % { Remove-Item .claude/settings.json }',
    '$x = Remove-Item ~/.codex/config.toml', "$x = Out-File .claude/settings.json", "$x = Copy-Item a.txt .claude/settings.json", "$x = New-Item .claude/settings.json", '$x = Move-Item a .codex/hooks.json',
    '$x = Add-Content .claude/settings.json x', '$f = Get-Item .claude/settings.json; $f.Delete()', '$f = Get-Item ~/.claude/settings.json; $f.Delete()', "$f = [IO.File]::Delete('.claude/settings.json')",
  ], FENCED);
  passes([`$c = Join-Path $HOME '.gemini${BSL}config${BSL}config.json'; Write-Output 1`, "$f = Get-Item .claude/settings.json; $f.FullName", "$p = '.claude/settings.json'; $n = 1"]);
});

test('a member or index read of a variable spares a read but keeps the value', () => {
  refused([
    '$f = Get-Item .claude/settings.json; Remove-Item $f.FullName', '$f = Get-Item .claude/settings.json; $p = $f.FullName; Remove-Item $p', "$a = '.claude/settings.json','x'; $b = $a[0]; Remove-Item $b",
    "$a = ('.claude/settings.json','x'); Remove-Item $a[0]", "$a = '.claude/settings.json','x'; Remove-Item $a[0]", '$f = Get-Item ~/.claude/settings.json; Set-Content $f.FullName x',
  ], FENCED);
  passes([
    `cd C:${BSL}tmp${BSL}s; $d = Get-Content a.json -Raw | ConvertFrom-Json; $cd = $d.c[0].docs; foreach ($x in $cd) { $x }`, '$f = Get-Item a.txt; Remove-Item $f.FullName', '$f = Get-Item .claude/settings.json; Get-Content $f.FullName',
  ]);
});

test('a heredoc body fed to a shell or an interpreter is commands, quoted delimiter or not', () => {
  refused([
    "cd ~/.config && bash <<'EOF'\nrm -rf opencode\nEOF", "cd ~/.config && sh <<'EOF'\nrm -rf opencode\nEOF", "cd ~/.config; pwsh -Command - <<'EOF'\nRemove-Item opencode\nEOF",
    "cd ~/.config; cat <<'EOF' | bash\nrm -rf opencode\nEOF", "cd ~/.config; bash -s <<\"EOF\"\nrm -rf opencode\nEOF",
  ], FENCED);
  passes(["cd /f/w/proj && cat <<'EOF'\ncopy = (await f()).copies[0]!\nEOF", "cd ~/.config && cat <<'EOF'\nx = opencode\nEOF"]);
});

test('Set-Variable -Name takes an array expression too', () => {
  refused(["Set-Variable -Name @('a','b') -Value '.claude/settings.json'; ri $b", "Set-Variable -Name ('a','b') -Value '.claude/settings.json'; Remove-Item $a", "Set-Variable @('a','b') '.claude/settings.json'; Remove-Item $b"], FENCED);
});


// PR 362 round five (ruling): only a literal or a known reader with no redirect is left out of the fence reading
test('an assigned value is left out only when it is a literal or a path reader with no redirect', () => {
  const M = String.fromCharCode(92);
  refused([
    "$x = 'x' > .claude/settings.json", '$null = Get-Content a.txt > .claude/settings.json', '$null = Get-Content a.txt >> .claude/settings.json', '$x = git checkout -- .claude/settings.json', '$x = git restore .claude/settings.json',
    '$x = Export-Csv -Path .claude/settings.json -InputObject 1', '$x = Export-Clixml -Path .claude/settings.json -InputObject 1', '$x = sed -i s/a/b/ .claude/settings.json',
    `$x = Microsoft.PowerShell.Management${M}Remove-Item .claude/settings.json`, '$x = rd .codex', '$null = si .claude/settings.json x', '$f = gi .claude/settings.json; $f.Delete.Invoke()', '$f = gi .claude/settings.json; $f.Directory.Create.Invoke()',
  ], FENCED);
  passes(["$c = Join-Path $HOME '.gemini/config/config.json'", '$c = Get-Content a.txt', '$c = Test-Path .claude/settings.json', '$c = Resolve-Path x']);
});

test('a heredoc piped onward is commands: a | on its header line, or after its closing line, also after a } or a )', () => {
  refused([
    "cd ~/.config && { cat <<'EOF'\nrm -rf opencode\nEOF\n} | bash", "cd ~/.config; cat <<'EOF' | bash\nrm -rf opencode\nEOF", "cd ~/.config; ( cat <<'EOF'\nrm -rf opencode\nEOF\n) | sh", "cd ~/.config; cat <<'EOF' | tr a b | bash\nrm -rf opencode\nEOF", "cd ~/.config; cat <<'EOF'\nrm -rf opencode\nEOF | bash",
  ], FENCED);
  passes(["cd ~/.config; cat <<'EOF'\nrm -rf opencode\nEOF\nbash", "cd /f/w/proj && cat <<'EOF'\ncopy = (await f()).copies[0]!\nEOF"]);
});

// PR 362 round six
test('a command nested in a reader argument, and a reader name redefined as an alias or function, are not left out', () => {
  refused([
    '$x = gi (rd .codex -Recurse)', '$x = Test-Path $(git checkout -- .claude/settings.json)', '$x = Get-Item @(rd .claude -Recurse)', '$x = Get-Content "$(Remove-Item .claude/settings.json)"', '$x = Join-Path (rd .codex) x',
    'Set-Alias gi Remove-Item -Force; $x = gi .claude/settings.json', 'New-Alias ls Remove-Item; $x = ls .claude/settings.json', 'sal gi ri; $x = gi .claude/settings.json', 'function Get-Item { Remove-Item @args }; $x = Get-Item .claude/settings.json',
    'filter gi { Remove-Item .claude/settings.json }; $x = gi',
  ], FENCED);
  passes(["$c = Join-Path $HOME '.gemini/config/config.json'", '$c = Get-Content a.txt', '$c = Resolve-Path x']);
});

test('the literal reading of an assigned value is not exponential', () => {
  const t0 = Date.now();
  for (const n of [30, 3000]) ask(`$x = ${'1,'.repeat(n)}1x`);
  ask('$x = ' + '1'.repeat(40) + 'x');
  // the exact shape that took 12.8 s at d634705 (the fenced hint opens the fence reading; a digit run ending in a non-literal)
  const shape = Date.now();
  for (const n of [26, 30, 40]) ask('Get-Item .claude/settings.json; $x = ' + '1'.repeat(n) + 'x');
  assert.ok(Date.now() - shape < 1000, `digit runs took ${Date.now() - shape} ms`);
  ask('$x = ' + "1 ".repeat(20000) + 'x');
  assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`);
});

test('the new readings stay linear on long commands', () => {
  const t0 = Date.now();
  ask(`$a='x';${' $a=$a,$a;'.repeat(3000)} Remove-Item $a`);
  ask(`${'cd ~/.config; '.repeat(3000)}Set-Content foo.txt x`);
  ask(`$a='.claude/x';${' Remove-Item $a;'.repeat(3000)}`);
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
});
