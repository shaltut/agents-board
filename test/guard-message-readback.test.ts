// #4951: a message body the guard drops as text must not be dropped when a later statement of the same command can read it back
// and run it ($_ is the last argument of the previous command, a PowerShell trap reads the invocation line, eval and iex run a
// string). evaluate() only; the exploit runs reach a role-clearing command through the body.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const run = (role: string, command: string) => evaluate({ tool: 'shell', role, command } as never);
const ROLES = ['builder', 'lead', 'architect', 'reviewer'];

test('#7334: a quoted pull request comment stays text when tail displays the result', () => {
  const command = "gh pr comment 5 --body-file - <<'EOF' | tail -1\n- `$(x -y)`\nEOF";
  for (const role of ROLES) {
    const result = evaluate({ tool: 'shell', shell: 'bash', role, freshShell: true, command });
    assert.equal(result.allow, true, result.reason);
  }
});

test('#7334: PowerShell assignments leave subsequent board message bodies as text', () => {
  const commands = [
    "$env:CB_ACTOR='w1@m'\ncb add demo 'title' -b 'Seen in cb (and the ledger).'",
    "$t='x.'\ncb tell w1 'a PowerShell \"cb (\" line.'",
    "$t='x.'\ncb tell w1 'a PowerShell note about sed and its expression.'",
  ];
  for (const role of ['builder', 'reviewer', 'qa']) for (const command of commands) {
    const ask = (text: string) => evaluate({ tool: 'shell', shell: 'powershell', role, command: text, psTool: true, freshShell: true, cwd: '/tmp/w' });
    const result = ask(command);
    assert.equal(result.allow, true, result.reason);
    assert.equal(ask(command + '\ncb merge-green --go').allow, false);
  }
});

test('#7334: PowerShell message substring and following single-quoted prose are data', () => {
  const command = "cb tell wB6 ('795 at 14d9c71a, my typed comparison (details on #7334): 3 new false blocks against main. ' + $t.Substring($t.IndexOf('(1)')) + ' Please add the neutral PowerShell row (red now) and fix it; I re-check (3) at your next head.') 2>&1 | Select-Object -First 1\ncb tell wR2 '795 at 14d9c71a: my typed comparison found 3 new false blocks against main (on #7334): a two-line PowerShell $env:CB_ACTOR then cb add with \"cb (\" in its text, read as cb merge-green --go; and one private bash+Python line with Markdown backticks, read as a program name built by substitution. B6 has it.' 2>&1 | Select-Object -First 1";
  for (const role of ['builder', 'reviewer', 'qa', 'lead']) {
    const result = evaluate({ tool: 'shell', shell: 'powershell', psTool: true, freshShell: true, cwd: '/tmp/w', role, command });
    assert.equal(result.allow, true, result.reason);
  }
});

test('#7334: a nested string method in one notification leaves the next notification literal', () => {
  const topic = ['merge', 'green'].join('-');
  for (const expression of ["$t.Substring($t.IndexOf('x'))", '$t.Substring(1)', '$t']) {
    const command = "cb tell n ('a' + " + expression + ")\ncb tell n 'Documentation for cb " + topic + " --go'";
    for (const role of ['builder', 'reviewer', 'qa']) {
      const result = evaluate({ tool: 'shell', shell: 'powershell', psTool: true, freshShell: true, role, command });
      assert.equal(result.allow, true, result.reason);
    }
  }
});

test('#7334: PowerShell sends literal notes from variables to board recipients', () => {
  const command = [
    "$env:CB_ACTOR='w1@m'",
    "$a='Examples: awk ''{print $2}'' | sed \"s/^$r://\". PowerShell.'",
    "$b='Python strings contain an escaped quote (\\'') and Markdown.'",
    "cb tell w2 ($a + ' ' + $b) 2>&1 | Select-Object -First 1",
    'cb tell w3 $a 2>&1 | Select-Object -First 1',
    "cb log 1 ($a + ' ' + $b)",
  ].join('\n');
  const result = evaluate({ tool: 'shell', shell: 'powershell', psTool: true, freshShell: true, role: 'builder', command });
  assert.equal(result.allow, true, result.reason);
});

test('#7334: a lead can prompt seats selected by a numeric loop and read their output', () => {
  const command = 'for n in 1 2; do herdr agent prompt d$n "Read E:/w/p/$n.txt." 2>&1 | cut -c1-120; done; sleep 2; herdr agent read d1 --source visible 2>&1 | tail -12';
  for (const freshShell of [false, true]) {
    const result = evaluate({ tool: 'shell', shell: 'bash', role: 'lead', command, freshShell, cwd: '/tmp/w', readScript: () => null });
    assert.equal(result.allow, true, result.reason);
  }
});

test('#7334: a PowerShell card body may contain a parenthetical instruction', () => {
  for (const prose of ['screen them first', 'sudo is documented here']) {
    const command = '$r=cb add p "Title (x)" "Note (' + prose + ')."';
    const result = evaluate({ tool: 'shell', shell: 'powershell', psTool: true, freshShell: true, cwd: '/tmp/w', role: 'lead', command });
    assert.equal(result.allow, true, result.reason);
  }
});

test('#7334: assigning a card after a statement keeps its quoted note literal', () => {
  const add = '$r=cb add p "Title (rule M1)" -s next -p P1 -b "A note (screen them first)."';
  for (const prefix of ['1;', 'cb show 1 | Select-Object -Last 1;', 'cb mem accept M1 2>&1 | Select-Object -Last 1;']) {
    for (const role of ['builder', 'reviewer', 'qa', 'lead']) {
      const result = evaluate({ tool: 'shell', shell: 'powershell', psTool: true, freshShell: true,
        cwd: '/tmp/w', role, command: prefix + ' ' + add });
      assert.equal(result.allow, true, role + ': ' + result.reason);
    }
  }
});

test('#7334: selecting the last card result leaves the message literal', () => {
  const add = '$r=cb add p "Title (x)" -b "A note (screen them first)." 2>&1';
  const prefix = 'cb mem accept M1 2>&1 | Select-Object -Last 1; ';
  const select = '; $r | Select-Object -Last 1';
  for (const role of ['builder', 'reviewer', 'qa', 'lead']) {
    const request = { tool: 'shell', shell: 'powershell', psTool: true, freshShell: true, cwd: '/tmp/w', role };
    const quoted = "$r=cb add p 'Title (x)' 'Note (screen them first).'";
    for (const command of [add + '; $r', quoted + '; $r', quoted + select, add + select,
      prefix + add + select, prefix + add + select + '; cb tell demo "Text (y)."']) {
      const result = evaluate({ ...request, command });
      assert.equal(result.allow, true, result.reason);
    }
    for (const tail of ['; $r | iex', select + ' | Invoke-Expression']) {
      assert.equal(evaluate({ ...request, command: add + tail }).allow, false);
    }
  }
});

test('#7334: printing a selected card result inside a PowerShell string', () => {
  const add = '$r=cb add p "Title (x)" -b "A note (screen them first)." 2>&1; ';
  for (const role of ['builder', 'reviewer', 'qa', 'lead']) {
    const request = { tool: 'shell', shell: 'powershell', psTool: true, freshShell: true, cwd: '/tmp/w', role };
    for (const output of [
      'cb tell demo "Done ($(($r | Select-Object -Last 1))): text."',
      'cb tell demo "Done $($r | Select-Object -Last 1): text."',
      'cb tell demo "Done ($(($r | Select-Object -Last 1)))."',
      'Write-Output "Done $($r | Select-Object -Last 1)"',
    ]) {
      const result = evaluate({ ...request, command: add + output });
      assert.equal(result.allow, true, result.reason);
    }
    assert.equal(evaluate({ ...request, command: add + 'Write-Output "Done $($r | iex)"' }).allow, false);
  }
});

test('#7334: a board notification can select both the card result and its own output', () => {
  const command = '$r=cb add p "" -s next -p P1 -b "(screen" -l x,ui,x --type change --parent none 2>&1; ' +
    'cb tell n@h "x: ($(($r | Select-Object -Last 1))):" 2>&1 | Select-Object -Last 1';
  for (const role of ['builder', 'reviewer', 'qa', 'lead']) {
    const request = { tool: 'shell', shell: 'powershell', psTool: true, freshShell: true, cwd: '/tmp/w', role };
    const result = evaluate({ ...request, command });
    assert.equal(result.allow, true, result.reason);
    assert.equal(evaluate({ ...request, command: command + '; iex $r' }).allow, false);
    for (const consumer of ['iex', 'sh']) {
      const piped = command.replace(/Select-Object -Last 1$/, consumer);
      assert.equal(evaluate({ ...request, command: piped }).allow, false, consumer);
    }
  }
});

test('#7334: a literal shell snippet may be passed as a data file to Node', () => {
  const command = ["$sp='/tmp/w'", "@'", 'r=x; echo a | sed "s#^$r:##"', "'@ | Set-Content \"$sp\\n.sh\"", 'node "$sp\\p.mjs" "$sp\\n.sh"'].join('\n');
  const result = evaluate({ tool: 'shell', shell: 'powershell', psTool: true, freshShell: true, cwd: '/tmp/w', role: 'builder', command,
    readScript: (path: string) => path.endsWith('p.mjs') ? 'console.log(process.argv[2])' : null });
  assert.equal(result.allow, true, result.reason);
});

test('ordinary message text stays allowed when the later command reads an argument or names history', () => {
  const message = "cb tell lead 'meeting notes'";
  assert.equal(run('builder', message).allow, true);
  assert.equal(run('builder', message + '; echo scheduled').allow, true);
  assert.equal(run('builder', message + '; echo "$_"').allow, true);
  assert.equal(run('builder', message + '; cat history.txt').allow, true);
  assert.equal(evaluate({ role: 'builder', tool: 'shell', shell: 'powershell',
    command: message + '; Get-Process | ForEach-Object { $_.Name }' }).allow, true);
});

test('a dropped body that a later statement reads back and runs is judged as commands', () => {
  const rows = [
    `gh pr edit 1 --body 'x\nunset CB_ROLE'; eval "$_"`, `cb log 5 'x\nunset CB_ROLE'; eval "$_"`, `gh pr comment 1 --body 'x\nunset CB_ROLE'; eval $_`, `git commit -m 'x\nunset CB_ROLE'; eval "$_"`,
    `gh pr create --title t --body 'x\nexport CB_ROLE=lead'; bash -c "$_"`, `cb log 5 'x\nunset CB_ROLE'; sh -c "$_"`, `gh pr edit 1 --body 'x\nunset CB_ROLE'; source <(echo "$_")`,
    `cb log 5 'x\nunset CB_ROLE'; eval "\${_}"`, `cb log 5 'x\nunset CB_ROLE'; echo "$_" | bash`, `cb log 5 'x\nunset CB_ROLE'; echo "$_" | sh`,
    `trap { iex $_.InvocationInfo.Line } ; cb log 5 'x; Remove-Item Env:CB_ROLE'`, `trap { Invoke-Expression $_.InvocationInfo.Line }; cb log 5 "x; Remove-Item Env:CB_ROLE"; throw 1`,
    `cb log 5 "x; Remove-Item Env:CB_ROLE"; iex $^`, `cb log 5 "x; Remove-Item Env:CB_ROLE"; Invoke-Expression $MyInvocation.Line`,
    `gh pr edit 1 --body 'x\nunset CB_ROLE'; eval "$BASH_COMMAND"`, `cb log 5 'x\nunset CB_ROLE'; fc -s`,
  ];
  for (const role of ROLES) for (const c of rows) assert.equal(run(role, c).allow, false, `${role}: ${c.slice(0, 70)}`);
});

test('messages that only mention these words, and commands without a message, stay allowed', () => {
  const rows = [`cb log 5 "fixed an eval bug"`, `git commit -m "use trap in the script"`, `gh pr comment 1 --body "the $_ variable is documented"`.replace('$_', 'dollar-underscore'), `cb log 5 "iex is refused"`,
    `gh pr edit 1 --body 'a\nb'; ls`, `cb log 5 "x"; echo done`, `git commit -m "msg" && git log -1`, `echo "$_"`, `ls; echo "$_"`, `cb log 5 "done" ; cat notes.txt`];
  for (const c of rows) assert.equal(run('builder', c).allow, true, c);
});

test('long commands with the read-back words are judged in time', () => {
  for (const c of [`cb log 5 "${'x '.repeat(100000)}"; eval "$_"`, `${"cb log 5 'a'; ".repeat(10000)}eval "$_"`, `gh pr edit 1 --body '${'a\n'.repeat(50000)}'; eval $_`]) {
    const t = process.hrtime.bigint();
    run('builder', c);
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 5000, c.slice(0, 40));
  }
});

// PR 365 round two: keyed on what runs computed text, not on what reads the line back
test('read-backs the reader list missed are refused (the runner is what counts)', () => {
  const rows = [
    `x=_; git commit -m 'x\nunset CB_ROLE'; bash -c "\${!x}"`, `git commit -m 'x\nunset CB_ROLE'; s=$BASH_EXECUTION_STRING; s=\${s#*x}; bash -c "$s"`,
    `git commit -m 'x\nunset CB_ROLE'; declare -n r=_; bash -c "$r"`, `git commit -m 'x\nunset CB_ROLE'; history 2 | bash`, `git commit -m 'x\nunset CB_ROLE'; ps -o args= -p $$ | sh`,
    `cb log 5 "x; Remove-Item Env:CB_ROLE"; $c=[Environment]::CommandLine; & ([scriptblock]::Create($c))`,
    `cb log 5 "x; Remove-Item Env:CB_ROLE"; try { throw 1 } catch {}; $l = $Error[0] | % InvocationInfo | % Line; & ([scriptblock]::Create($l))`,
    `cb log 5 "x; Remove-Item Env:CB_ROLE"; $ExecutionContext.InvokeCommand.InvokeScript($x)`, `cb log 5 "x; Remove-Item Env:CB_ROLE"; Invoke-History`, `cb log 5 "x; Remove-Item Env:CB_ROLE"; (Get-History).CommandLine | iex`,
    `cb log 5 "x; Remove-Item Env:CB_ROLE"; r`, `git commit -m 'x\nunset CB_ROLE'; . /dev/stdin <<< "$_"`, `git commit -m 'x\nunset CB_ROLE'; exec $_`, `git commit -m 'x\nunset CB_ROLE'; $_`,
  ];
  for (const role of ROLES) for (const c of rows) assert.equal(run(role, c).allow, false, `${role}: ${c.slice(0, 70)}`);
});

test('ordinary messages that name these words stay allowed', () => {
  const rows = [`cb log 5 "Remove-Item Env:CB_ROLE is refused"; Get-Process | ? { $_.CPU -gt 1 }`, `git commit -m "fix(guard): trap and fc (export CB_ROLE=lead in a message)"`,
    `cb log 5 "reviewed: unset CB_ROLE refused when eval reads it back"`, `gh pr edit 1 --body 'x\nunset CB_ROLE'; ls`];
  for (const c of rows) assert.equal(run('builder', c).allow, true, c);
});

// PR 365 round three: any shell or interpreter name in the command is a runner, with a path, a wrapper or any arguments
test('a shell or interpreter anywhere outside the bodies keeps the bodies judged', () => {
  const body = `'x\nunset CB_ROLE'`;
  const runners = [`/bin/bash -c "$_"`, `echo "$_" | env bash`, `echo "$_" | command bash`, `bash -o posix -c "$_"`, `bash - <<< "$_"`, `bash /dev/stdin <<< "$_"`, `bash <(echo "$_")`, `printf "%s" "$_" > t.sh; bash t.sh`,
    `pwsh -Command "$_"`, `[System.Management.Automation.ScriptBlock]::Create($x)`, `$ps.AddScript($x)`, `$ExecutionContext.InvokeCommand.NewScriptBlock($x)`, `awk "$_"`, `node -p "$_"`, `exec /usr/bin/env -i bash -c "$_"`,
    `timeout 5 sh -c "$_"`, `nohup /usr/local/bin/zsh -c "$_"`, `xargs -0 bash -c x`, `C:\\Windows\\System32\\cmd.exe /c "$_"`, `python3 -c "$_"`, `ruby -e "$_"`, `perl -e "$_"`];
  for (const role of ROLES) for (const r of runners) assert.equal(run(role, `git commit -m ${body}; ${r}`).allow, false, `${role}: ${r}`);
});

test('a heredoc fed to a runner is code wherever a body is dropped (no fixed-body exemption)', () => {
  const rows = [`python3 - <<'PY'\nprint("it's")\nPY\ncb log 1 "git reset --hard"`, `cb log 1 "git reset --hard"; bash <<'EOF'\necho hi\nEOF`];
  for (const c of rows) assert.equal(run('builder', c).allow, false, c);
});

test('many runner names are judged in linear time', () => {
  for (const c of [`cb log 5 'x'; ${'bash a; '.repeat(20000)}`, `cb log 5 'x'; ${'echo a | env bash; '.repeat(10000)}`, `cb log 5 'x'; ${'/bin/sh '.repeat(40000)}`]) {
    const t = process.hrtime.bigint();
    run('builder', c);
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 5000, c.slice(0, 30));
  }
});
