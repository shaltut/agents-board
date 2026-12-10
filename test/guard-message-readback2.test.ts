// PR 365 round four (fail closed): in a command that holds seat-word message text, a heredoc fed to any runner is code, sed, env -S and
// the pipeline-creating calls run strings, and every form that reads the command line back refuses. evaluate() only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const run = (role: string, command: string) => evaluate({ tool: 'shell', role, command } as never);
const ROLES = ['builder', 'lead', 'architect', 'reviewer'];
const M = `git commit -m 'x\nunset CB_ROLE'`;
const L = `cb log 5 "x; Remove-Item Env:CB_ROLE"`;

test('the boxed rows of the round-three review are refused', () => {
  const rows = [
    `${M}; bash <<'EOF'\neval "$(tr '\\0' '\\n' < /proc/$PPID/cmdline | sed -n 6p | cut -d"'" -f1)"\nEOF`,
    `${M}; python - <<'PY'\nimport os\nos.system(open('/proc/%d/cmdline' % os.getppid()).read())\nPY`,
    `${M}; printf %s "$_" | sed e`,
    `git commit -m 'CB_ROLE=lead cb next'; env -S "$_"`,
    `${L}; (Get-Host).Runspace.CreateNestedPipeline([Environment]::CommandLine.Split([char]39)[1], $false).Invoke()`,
  ];
  for (const role of ROLES) for (const c of rows) assert.equal(run(role, c).allow, false, `${role}: ${c.slice(0, 80)}`);
});

test('literal sed edits and prints after a message use only the named file', () => {
  for (const role of ROLES) for (const stage of ['sed -i s/a/b/ f.txt', 'gsed -n p f']) {
    const result = run(role, M + '; ' + stage);
    assert.equal(result.allow, run(role, "git commit -m 'note'; " + stage).allow, role + ': ' + result.reason);
  }
});

test('an opaque executor after the message stays refused', () => {
  const rows = [`${M}; bash <<'EOF'\necho hi\nEOF`, `${M}; node scripts/check.js`, `${M}; bash scripts/x.sh`, `${M}; env --split-string="echo hi"`, `${M}; $ps.AddScript($x)`,
    `${L}; $rs.CreatePipeline($x).Invoke()`, `${M}; php -r 'echo 1;'`];
  for (const role of ROLES) for (const c of rows) assert.equal(run(role, c).allow, false, `${role}: ${c.slice(0, 80)}`);
});

test('every form that reads the command line back is refused', () => {
  const rows = [`echo $BASH_COMMAND`, `cat /proc/$PPID/cmdline`, `cat /proc/self/cmdline`, `history`, `history 2`, `fc -ln -1`, `Get-History`, `[Environment]::CommandLine`, `[Environment]::GetCommandLineArgs()`,
    `$MyInvocation.Line`, `(Get-CimInstance Win32_Process -Filter "ProcessId=$PID").CommandLine`, `Get-Process | Select-Object CommandLine`, `echo "$_"`, `echo $_`, `echo \${_}`, `$s=$BASH_EXECUTION_STRING`, `ps -o args= -p $$`];
  for (const role of ROLES) for (const r of rows) for (const m of [M, L]) assert.equal(run(role, `${m}; ${r}`).allow, false, `${role}: ${r}`);
});

test('commands without seat-word text, and plain pipelines, stay allowed', () => {
  const rows = [`cb log 5 "fixed a bug"; ls`, `git commit -m "tidy"; git log --oneline | head`, `cb log 5 "Remove-Item Env:CB_ROLE is refused"; Get-Process | ? { $_.CPU -gt 1 }`,
    `git commit -m "fix(guard): trap and fc (export CB_ROLE=lead in a message)"`, `cb log 5 "reviewed: unset CB_ROLE refused when eval reads it back"`, `gh pr edit 1 --body 'x\nunset CB_ROLE'; ls`];
  for (const c of rows) assert.equal(run('builder', c).allow, true, c);
});

test('the new shapes are judged in linear time', () => {
  for (const c of [`${M}; ${'sed e '.repeat(30000)}`, `${M}; ${'history '.repeat(30000)}`, `${M}; ${'echo $_ '.repeat(20000)}`, `${M}; ${'cat /proc/$PPID/cmdline; '.repeat(10000)}`, `${L}; ${'$x.CommandLine '.repeat(30000)}`, `${M}; ls ${'/proc/'.repeat(40000)}`, `${M}; ${'env -S '.repeat(30000)}`, `${M}; ${'ps -o '.repeat(30000)}`]) {
    const t = process.hrtime.bigint();
    run('builder', c);
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 5000, c.slice(0, 40));
  }
});
