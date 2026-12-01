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
    "$p = 'push'; $a = $p,'origin','main'; git @a", "$a = 'push','origin','main'\ngit @a",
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

test('the readings stay linear', () => {
  const t0 = Date.now();
  ask(`${"$a = 'push','origin'; ".repeat(3000)}git @a`);
  ask(`${"Start-Process notepad -ArgumentList 'a','b'; ".repeat(2000)}ls`);
  ask(`git ${'@a '.repeat(5000)}`);
  ask(`Start-Process git -ArgumentList ${"'x',".repeat(8000)}'y'`);
  assert.ok(Date.now() - t0 < 8000, `took ${Date.now() - t0} ms`);
});
