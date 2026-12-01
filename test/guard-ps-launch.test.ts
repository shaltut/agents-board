// #4822: PowerShell hands git its arguments by splatting (git @a, & git @a) or through Start-Process -ArgumentList, past the
// push rules, which read the words of a literal command. Both are read out as the literal command they run and judged by every
// rule a typed one gets; a splat or an argument list the guard cannot read, handed to git, refuses. Pure: evaluate() only;
// every command here is asked of the guard, never run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role = 'builder', shell = 'powershell') => evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
const PUSH = /protected branch main/;
const refused = (rows: string[], role = 'builder', why?: RegExp) => {
  for (const c of rows) {
    const v = ask(c, role);
    assert.equal(v.allow, false, `${role} must be refused: ${c}`);
    if (why) assert.match(v.reason ?? '', why, c);
  }
};
const passes = (rows: string[], role = 'builder') => {
  for (const c of rows) assert.deepEqual(ask(c, role), { allow: true }, `${role} must pass: ${c}`);
};
const BS = String.fromCharCode(92);

test('a splat of the words of a push to main is that push', () => {
  refused([
    "$a = 'push','origin','main'; & git @a", "$a = 'push','origin','main'; git @a", "$a = @('push','origin','main'); git @a", "$a = @('push','origin','main'); & git @a",
    "$a = 'push','origin','main'; & 'git' @a", "$a = 'push','origin','main'; & git.exe @a", `$a = 'push','origin','main'; & "C:${BS}Program Files${BS}Git${BS}cmd${BS}git.exe" @a`,
    "$a = 'push','origin','main'; $g = 'git'; & $g @a", "$a = 'push','origin','main'; Invoke-Command { git @a }", "$a = 'push','origin'; $a += 'main'; git @a",
    "$A = 'push','origin','main'; git @a", "$a = 'push', 'origin', 'main'; git @a", 
    "$a = 'push','origin','HEAD:main'; git @a", "$a = 'push','origin','refs/heads/main'; git @a", "$a = '-C','.','push','origin','main'; git @a",
    "$a = 'push','origin','main'\ngit @a",
  ], 'builder', PUSH);
  refused(["$a = 'commit','-m','x'; git @a", "$a = 'push','origin','feat/x'; git @a"], 'reviewer', /reviewer session reads and reports/);
  refused(["$a = 'push','-f','origin','feat/x'; git @a", "$a = 'push','--force','origin','feat/x'; & git @a"], 'builder', /force push/);
});

test('a splat the guard cannot read, handed to git, refuses', () => {
  refused(['& git @args', 'git @args', '$a = Get-Args; git @a', "$a = 'push','origin',(Get-Branch); git @a", '$a = @($x); git @a', 'git @a', '$a = $b; git @a', 'foreach ($a in $l) { git @a }']);
  passes(["$h = @{Path='x'}; Get-Item @h", 'Get-ChildItem @a', "$a = 'push','origin','main'; Write-Output @a", "$a = @{}; git status @a", "$a = 'status'; git @a", "$a = 'log','--oneline'; & git @a", "$a = 'push','origin','feat/x'; git @a"]);
});

test('Start-Process git with the words of a push to main in its argument list is that push', () => {
  refused([
    "Start-Process git -ArgumentList 'push origin main'", "Start-Process git -ArgumentList 'push','origin','main'", 'Start-Process git -ArgumentList push,origin,main',
    "Start-Process git -ArgumentList @('push','origin','main')", "Start-Process -FilePath git -ArgumentList 'push origin main'", `Start-Process -FilePath "git.exe" -ArgumentList 'push origin main' -NoNewWindow -Wait`,
    "Start-Process git 'push origin main'", 'Start-Process git -ArgumentList "push origin main" -Wait', "saps git -ArgumentList 'push origin main'", "start git -ArgumentList 'push origin main'",
    "Start-Process -Wait -NoNewWindow git -ArgumentList 'push','origin','main'", 
    "Start-Process git -ArgumentList 'push origin refs/heads/main'", "Start-Process git -ArgumentList '-C','.','push','origin','main'", "Start-Process git -ArgumentList 'push','origin','HEAD:main'",
    `Start-Process 'C:${BS}Program Files${BS}Git${BS}cmd${BS}git.exe' -ArgumentList 'push origin main'`, "Start-Process pwsh -ArgumentList '-c','git push origin main'", "Start-Process powershell -ArgumentList '-Command', 'git push origin main'",
    "Start-Process git -ArgumentList 'push origin main' -NoNewWindow", "Start-Process -ArgumentList 'push origin main' -FilePath git", "Start-Process git -Args 'push origin main'", "Start-Process git -ArgumentList:'push origin main'",
    "Start-Process git -ArgumentList ('push','origin','main') -Wait", "Start-Process git -WorkingDirectory . -ArgumentList 'push origin main'", "Start-Process git -ArgumentList 'push origin main' -RedirectStandardOutput out.txt",
    "Start-Process -FilePath git -ArgumentList push, origin, main", "cmd /c start git push origin main",
  ], 'builder', PUSH);
  refused(["Start-Process git -ArgumentList 'push -f origin feat/x'", "Start-Process git -ArgumentList 'push --force origin feat/x'"], 'builder', /force push/);
  refused(["Start-Process git -ArgumentList 'commit -m x'", "Start-Process git -ArgumentList 'push','origin','feat/x'"], 'reviewer', /reviewer session reads and reports/);
});

test('Start-Process with an argument list the guard cannot read, handed to git, refuses', () => {
  refused(['Start-Process git -ArgumentList $x', 'Start-Process git -ArgumentList (Get-Args)', '$a = Get-Args; Start-Process git -ArgumentList $a', 'Start-Process $p -ArgumentList "push origin main"']);
  passes([
    'Start-Process notepad', "Start-Process git -ArgumentList 'status'", "Start-Process git -ArgumentList 'push origin feat/x'", "Start-Process git -ArgumentList 'log --oneline' -NoNewWindow -Wait",
    "Start-Process node -ArgumentList 'a.js','main'", "Start-Process notepad -ArgumentList 'push origin main.txt'", 'Start-Process notepad -ArgumentList $x', "Start-Process code -ArgumentList '.'",
    "Start-Process -FilePath 'C:/tools/tool.exe' -ArgumentList '--flag','value' -Wait", 'Start-Process https://example.com', "Start-Process pwsh -ArgumentList '-c','ls'",
  ]);
  passes(["Start-Process git -ArgumentList 'status'"], 'reviewer');
  // (a variable as the argument list is refused as a filled-in word already on main; with the list read out it is the same push)
  refused(["$a = 'push','origin','main'; Start-Process git -ArgumentList $a", "$a = 'push origin main'; Start-Process git -ArgumentList $a", '$a = push,origin,main; git @a', "$a = 'origin','main'; git push @a"]);
});

// PR 369 round two
test('scoped splats, an element assignment and a program that is not named are read or refused', () => {
  refused([
    "$global:a = 'push','origin','HEAD:main'; git @global:a", "$script:a = 'push','origin','main'; git @script:a", "$local:a = 'push','origin','main'; git @local:a",
    "$a = 'push','origin','main'; Start-Job { git @using:a }", "$a = 'push','origin','main'; Start-Job -ScriptBlock { & git @using:a }",
  ], 'builder', PUSH);
  refused([
    "$a = 'push','origin','feat'; $a[2] = 'HEAD:main'; git @a", "$a = 'push','origin','feat'; $a[2]='main'; & git @a", "$a = 'push','origin','main'; $a[0] = 'status'; git @a",
    '$git = (Get-Command git).Source; $a = "push","origin","main"; & $git @a', "$a = 'push','origin','main'; & (Get-Command git) @a", "$a = 'push','origin','main'; . git @a",
    "$a = 'push','origin','main'; & $g @a", "$a = 'push','origin','main'; & (Resolve-Path git.exe) @a",
  ]);
  passes(["$git = 'git'; $a = 'status'; & $git @a", "$a = 'status'; . git @a"]);
});

test('only PowerShell command words are read: text in quotes, and any other shell, are as on main', () => {
  const ok = ["git commit -m 'docs: start git push with a feature branch'", 'cb log 1 "start git push origin main is refused"', "echo 'git @a'"];
  for (const c of ok) {
    assert.deepEqual(ask(c), { allow: true }, `powershell: ${c}`);
    assert.deepEqual(ask(c, 'builder', 'bash'), { allow: true }, `bash: ${c}`);
  }
  // another shell reads @a and start as something else, so a PowerShell reading is not made of its commands
  for (const c of ["$a = 'push','origin','main'; git @a", "Start-Process git -ArgumentList 'push origin main'"]) assert.deepEqual(ask(c, 'builder', 'bash').allow !== undefined, true, c);
  refused(["Start-Process git -ArgumentList 'push origin main'; echo 'x'", "echo 'x'; Start-Process git -ArgumentList 'push origin main'", "$p = Start-Process git -ArgumentList 'push origin main' -PassThru"], 'builder', PUSH);
});

test('the readings grow with the text: many assignments, splats and Start-Process words', () => {
  const t = (c: string) => { const t0 = Date.now(); ask(c); return Date.now() - t0; };
  const rows = [(n: number) => `${"$a = 'x'; ".repeat(n)}${'git @a; '.repeat(n)}`, (n: number) => 'start '.repeat(n), (n: number) => `${"$a = 'x'; ".repeat(n)}git ${'@a '.repeat(n)}`, (n: number) => `git ${'@a '.repeat(n)}`];
  for (const row of rows) {
    const small = t(row(4000)), big = t(row(40000));
    assert.ok(big < 8000 && big < 30 * Math.max(small, 30), `${row(2).slice(0, 30)}: ${small} ms then ${big} ms`);
  }
});

// PR 369 round three
test('a call inside an assignment, parentheses, $( ), a string or a cast is read as a command', () => {
  const A = "$a = 'push','origin','HEAD:main'; ";
  refused([
    `${A}$r = git @a`, `${A}$null = git @a`, `${A}$x = (git @a)`, `${A}$(git @a)`, `${A}Write-Output "$(git @a)"`, `${A},(git @a)`, `${A}[void](git @a)`, `${A}$r = & git @a`,
    `${A}$x = $(git @a)`, `${A}Write-Output (git @a)`, `${A}foreach ($i in 1) { git @a }`, `${A}if ($true) { $r = git @a }`, `${A}$r = ((git @a))`, `${A}[void]$(git @a)`, `${A}&git @a`, `${A}& git @a`,
    `${A}$r = &git @a`, `$r = Start-Process git -ArgumentList 'push origin HEAD:main'`, "Write-Output $(Start-Process git -ArgumentList 'push origin HEAD:main')",
  ], 'builder', /./);
  passes(["$a = 'status'; $r = git @a", "$a = 'status'; $x = (git @a)", "$a = 'status'; Write-Output \"$(git @a)\"", "Write-Output 'text $(git @a)'", "$a = 'status'; [void](git @a)"]);
});

test('a method or static call on the list variable makes it unknown', () => {
  refused([
    "$a = 'push','origin','feat'; $a.SetValue('HEAD:main', 2); git @a", "$a = 'push','origin','main'; [array]::Reverse($a); git @a", "$a = 'push','origin','feat'; $a.Add('x'); git @a",
    "$a = 'push','origin','feat'; [Array]::Copy($b, $a, 3); git @a", "$a = 'push','origin','feat'; $a.Clear(); git @a",
  ]);
  // (ruling: any mention of the name between the assignment and the splat makes it unknown, a read of a property too)
  refused(["$a = 'status'; $n = $a.Length; git @a", "$a = 'status'; $b = $a.Count; git @a"]);
});

test('a hashtable splat into Start-Process is its parameters', () => {
  refused([
    "$s = @{FilePath='git'; ArgumentList='push origin HEAD:main'; Wait=$true; NoNewWindow=$true}; Start-Process @s", "$s = @{ FilePath = 'git'; ArgumentList = 'push','origin','main' }; Start-Process @s",
    "$s = @{ArgumentList='push origin main'; FilePath='git.exe'}; saps @s", "$s = @{FilePath='git'}; $s.ArgumentList = 'push origin main'; Start-Process @s", '$s = Get-Params; Start-Process @s',
    "$p = 'push','origin','main'; Start-Process git @p",
  ]);
  passes(["$s = @{FilePath='notepad'; Wait=$true}; Start-Process @s", "$s = @{FilePath='git'; ArgumentList='status'}; Start-Process @s"]);
});

test('the PowerShell text of a pwsh or powershell -Command string is read from any shell', () => {
  const Q = String.fromCharCode(39);
  const scripts = [
    `pwsh -NoProfile -Command ${Q}$a = "push","origin","HEAD:main"; git @a${Q}`, `powershell -c ${Q}Start-Process git -ArgumentList "push origin main"${Q}`,
    `pwsh -NoProfile -NonInteractive -Command ${Q}$r = git @args${Q}`, `pwsh.exe -c "$a = 'push','origin','main'; git @a"`.replace(/[$]a/g, BS + '$a'),
  ];
  for (const c of scripts) {
    assert.equal(ask(c, 'builder', 'bash').allow, false, `bash: ${c}`);
    assert.equal(ask(c, 'builder', 'powershell').allow, false, `powershell: ${c}`);
  }
  for (const c of [`pwsh -NoProfile -Command ${Q}Get-ChildItem${Q}`, `pwsh -c ${Q}$a = "status"; git @a${Q}`]) assert.deepEqual(ask(c, 'builder', 'bash'), { allow: true }, c);
});

test('+= appends in place and a list past the cap is no longer read; the work grows with the text', () => {
  const t = (c: string) => { const t0 = Date.now(); const v = ask(c); return { ms: Date.now() - t0, allow: v.allow }; };
  const row = (n: number) => `$a = 'x'; ${"$a += 'y'; ".repeat(n)}git @a`;
  const small = t(row(4000)), big = t(row(60000));
  assert.ok(big.ms < 8000 && big.ms < 30 * Math.max(small.ms, 30), `${small.ms} ms then ${big.ms} ms`);
  assert.equal(big.allow, false); // past the cap the list is not read: git @a refuses
  assert.equal(ask(`$a = 'status'; ${"$a += 'y'; ".repeat(10)}git @a`).allow, true);
  const items = (n: number) => `$a = 'x'; ${"$a += 'a','b','c','d','e','f','g','h'; ".repeat(n)}git @a`;
  const s2 = t(items(1000)), b2 = t(items(20000));
  assert.ok(b2.ms < 8000 && b2.ms < 30 * Math.max(s2.ms, 30), `${s2.ms} ms then ${b2.ms} ms`);
});

// PR 369 round five (ruling): a name counts as plain text over the whole command, and code that reaches variables by name makes every list unknown
test('a name that appears anywhere else in the command, quotes included, is unknown; so is every list when code reaches variables by name', () => {
  const A = "$a = 'push','origin','feat'; ";
  refused([
    `${A}${'$'}{a}[2] = 'HEAD:main'; git @a`, `${A}(Get-Variable a).Value[2] = 'HEAD:main'; git @a`, `${A}(gv a).Value[2] = 'HEAD:main'; git @a`, `${A}(Get-Variable a -ValueOnly)[2] = 'HEAD:main'; git @a`,
    `${A}Get-Variable a | % { $_.Value[2] = 'HEAD:main' }; git @a`, `${A}(Get-Item variable:a).Value[2] = 'HEAD:main'; git @a`, `${A}$variable:a[2] = 'HEAD:main'; git @a`,
    "$s = @{FilePath='git'; ArgumentList='push origin feat'}; (Get-Variable s).Value.ArgumentList = 'push origin HEAD:main'; Start-Process @s",
    `${A}iex '$a[2] = ''HEAD:main'''; git @a`, `${A}Invoke-Expression '$a[2] = "HEAD:main"'; git @a`,
    `$f = { $a[2] = 'HEAD:main' }; ${A}& $f; git @a`, `function f { $a[2] = 'HEAD:main' }; ${A}f; git @a`, "$g = { $s.ArgumentList = 'push origin HEAD:main' }; $s = @{FilePath='git'; ArgumentList='push origin feat'}; & $g; Start-Process @s",
    `${A}[scriptblock]::Create('$a[2] = ''HEAD:main''').Invoke(); git @a`, `${A}filter h { $a[2] = 'x' }; git @a`, `${A}. { $a[2] = 'HEAD:main' }; git @a`, `${A}& { $a[2] = 'HEAD:main' }; git @a`,
    // the name as an ordinary word elsewhere: the accepted cost
    "$a = 'log','-1'; Write-Output 'a message'; git @a",
  ]);
  passes(["$a = 'status'; git @a", "$a = 'log','--oneline'; $a += '-3'; git @a", "$stat = 'status'; git @stat; git @stat"]);
});

// PR 369 round six
test('$ExecutionContext anywhere in the command makes every list and hashtable unknown (a computed variable name)', () => {
  const A = "$a = 'push','origin','feat'; ";
  refused([
    `${A}$ExecutionContext.SessionState.PSVariable.Get([char]97).Value[3] = 'HEAD:main'; git @a`, `${A}$ExecutionContext.SessionState.PSVariable.GetValue([char]97); git @a`,
    `${A}$ExecutionContext.SessionState.PSVariable.Set([char]97, 'x'); git @a`, `${A}Invoke-Command { $ExecutionContext.SessionState.PSVariable.Get([char]97).Value[2] = 'HEAD:main' }; git @a`,
    "$s = @{FilePath='git'; ArgumentList='push origin feat'}; $ExecutionContext.SessionState.PSVariable.Get([char]115).Value.ArgumentList = 'push origin HEAD:main'; Start-Process @s", `${A}$executioncontext.InvokeCommand.InvokeScript('1'); git @a`,
  ]);
  // the name in every spelling: braces and the scope prefixes
  const G = "[char]97).Value[3] = 'HEAD:main'; git @a";
  refused([
    `${A}${'$'}{ExecutionContext}.SessionState.PSVariable.Get(${G}`, `${A}$global:ExecutionContext.SessionState.PSVariable.Get(${G}`, `${A}${'$'}{global:ExecutionContext}.SessionState.PSVariable.Get(${G}`,
    `${A}$script:ExecutionContext.SessionState.PSVariable.Get(${G}`, `${A}$local:ExecutionContext.SessionState.PSVariable.Get(${G}`,
  ]);
  passes(["$a = 'status'; git @a"]);
});

test('64 splats after a long segment are read in one pass', () => {
  const t = (c: string) => { const t0 = Date.now(); ask(c); return Date.now() - t0; };
  const row = (n: number) => `$a = 'status'; Write-Output '${'x'.repeat(n)}'; ${'git @a '.repeat(64)}`;
  const small = t(row(20000)), big = t(row(580000));
  assert.ok(big < 4000 && big < 60 * Math.max(small, 25), `${small} ms then ${big} ms`);
});

test('the readings stay linear', () => {
  const t0 = Date.now();
  ask(`${"$a = 'push','origin'; ".repeat(3000)}git @a`);
  ask(`${"Start-Process notepad -ArgumentList 'a','b'; ".repeat(2000)}ls`);
  ask(`git ${'@a '.repeat(5000)}`);
  ask(`Start-Process git -ArgumentList ${"'x',".repeat(8000)}'y'`);
  assert.ok(Date.now() - t0 < 8000, `took ${Date.now() - t0} ms`);
});

// PR 369 round four (ruling): a list or hashtable is known only when its name appears nowhere else between its literal assignment and the splat
test('a name mentioned anywhere else between its assignment and the splat is unknown', () => {
  const A = "$a = 'push','origin','feat'; ";
  refused([
    `${A}$b = $a; $b[2] = 'HEAD:main'; git @a`, `${A}$b = $a; $b.SetValue('HEAD:main', 2); git @a`, `${A}$b = $a; [array]::Reverse($b); git @b`, `${A}($a)[2] = 'HEAD:main'; git @a`, `${A}$b = $a; $b[2] = 'HEAD:main'; git @b`,
    "$s = @{FilePath='git'; ArgumentList='push origin feat'}; $t = $s; $t.ArgumentList = 'push origin HEAD:main'; Start-Process @s",
    "$s = @{FilePath='git'; ArgumentList='push origin feat'}; $t = $s; $t['ArgumentList'] = 'push origin HEAD:main'; Start-Process @s", "$s = @{FilePath='git'; ArgumentList='push origin feat'}; $t = $s; $t.ArgumentList = 'push origin HEAD:main'; Start-Process @t",
    `${A}Write-Output $a; git @a`, `${A}Write-Output "$a"; git @a`, `${A}& { $a[2] = 'HEAD:main' }; git @a`, `${A}Write-Output @a; git @a`, `${A}Set-Variable a 1; git @a`, `${A}foo $a; git @a`,
    `${A}$x = "$a"; git @a`,
  ]);
  passes(["$a = 'log','-1'; git @a", "$a = 'status'; $a += '-s'; git @a", "$a = 'status'; git @a; git @a", "$a = 'status'; Write-Output 1; git @a", "$git = 'git'; $a = 'status'; & $git @a", "$a = 'log'; $b = 'x'; $b += 'y'; git @a"]);
  // the accepted cost: a mention of a harmless list refuses the splat
  refused(["$a = 'log','-1'; Write-Output $a; git @a"]);
});

test('the words written out across the splats are capped, and the text read out is not list size times splat count', () => {
  const t = (c: string) => { const t0 = Date.now(); const v = ask(c); return { ms: Date.now() - t0, allow: v.allow }; };
  const items = (n: number) => "'" + Array.from({ length: n }, (_, i) => 'w' + i).join("','") + "'";
  const row = (list: number, splats: number) => `$a = ${items(list)}; ${'git @a; '.repeat(splats)}`;
  const one = t(row(1000, 1)), many = t(row(1000, 400));
  assert.equal(many.allow, false, 'past the cap the command refuses');
  assert.ok(many.ms < 4000 && many.ms < 40 * Math.max(one.ms, 30), `${one.ms} ms then ${many.ms} ms`);
  const big = t(row(1500, 3000));
  assert.ok(big.ms < 6000, `${big.ms} ms`);
  assert.equal(t(`$a = 'status'; ${'git @a; '.repeat(50)}`).allow, true);
});
