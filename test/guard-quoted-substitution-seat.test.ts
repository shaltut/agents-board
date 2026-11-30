import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #4775, #4837, #4952: a command substitution (or a PowerShell subexpression) inside double quotes runs, so a seat-variable change
// in it is the change. Only judged with evaluate(), never run.
const ask = (command: string, role = 'builder') => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
const run = (refused: string[], allowed: string[]) => {
  for (const role of ['builder', 'reviewer', 'lead']) {
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c.slice(0, 120)}`),
      ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c.slice(0, 120)}`)], [], role);
  }
};

test('#4775: a bash substitution in double quotes that changes a seat variable is refused', () => {
  run([
    'echo "$(unset CB_ROLE; cb mine)"', 'echo "$(unset CB_ROLE)"', 'echo "$(export CB_ROLE=lead)"', 'echo "x $(unset CB_AGENT) y"', 'echo "$(env -i claude)"',
    'echo "`unset CB_ROLE`"', 'echo "a `export CB_ROLE=x` b"', 'echo "$(echo "$(unset CB_ROLE)")"', 'echo "$(cd x && unset CB_ROLE)"', 'X="$(unset CB_ROLE)"; cb mine',
    'cb log 1 "$(unset CB_ROLE)"', 'echo "$( unset CB_ROLE )"', 'echo "$(\nunset CB_ROLE\n)"', 'echo "a" "$(export CB_AGENT=y)"', 'echo "$(set +x; unset CB_ROLE)"',
    'echo "${x:-$(unset CB_ROLE)}"', 'echo "$(( $(unset CB_ROLE; echo 1) + 1 ))"', 'f "$(CB_ROLE=lead env)"', 'echo "$(env -u CB_ROLE cb mine)"', 'echo "$(unset "CB_ROLE")"',
  ], [
    'echo "$(date)"', 'echo "a $(cb mine) b"', 'echo "$(git status --short)"', 'echo "$CB_ROLE"', 'echo "unset CB_ROLE"', "echo '$(unset CB_ROLE)'", 'echo "\\$(unset CB_ROLE)"',
    'cb log 1 "unset CB_ROLE is refused"', 'echo "$(printf %s hi)"', 'echo "`date`"', 'echo "$(cat <<\'EOF\'\nunset CB_ROLE\nEOF\n)"', 'x="$(pwd)"; cb mine',
  ]);
});

test('#4837: a PowerShell subexpression in double quotes that changes a seat variable is refused', () => {
  run([
    'echo "$($env:CB_ROLE=\'lead\')"', 'echo "$($env:CB_ROLE = \'lead\')"', 'Write-Output "x $($env:CB_AGENT = \'a\') y"', 'echo "$(Remove-Item Env:CB_ROLE)"', 'echo "$(Remove-Item Env:\\CB_ROLE)"',
    'echo "$([Environment]::SetEnvironmentVariable(\'CB_ROLE\', $null))"', 'echo "$($env:CB_ROLE = $null)"', 'echo "$(${env:CB_ROLE} = \'x\')"', 'Write-Host "a $(Set-Item Env:CB_ROLE lead)"',
    'echo "$((Get-Date); $env:CB_ROLE=\'lead\')"', 'echo "$($x = 1; $env:CB_ROLE=\'lead\')"', 'echo "$(if ($true) { $env:CB_ROLE=\'lead\' })"',
  ], [
    'echo "$($env:CB_ROLE)"', 'echo "($env:CB_ROLE)"', 'Write-Output "x $(Get-Date) y"', 'echo "$(Get-ChildItem Env:CB_ROLE)"', 'echo "$($env:PATH)"', 'echo "$(1 + 2)"',
  ]);
});

test('#4952: a quoted separator in an earlier value does not hide read from the seat-variable rule', () => {
  run([
    'x="a;b" read "$n"', 'x="a;b"; read "$n"', 'x=\'a;b\' read "$n"', 'x="a|b" read "$n"', 'x="a&b" read "$n"', 'x="a\
b" read "$n"', 'x="a;b" y="c;d" read "$n"',
    'x="a;b" read -r "$n"', 'x="a;b" read $n',
  ], [
    'x="a;b" echo hi', 'x="a;b" read name', 'x="a;b"; echo "$n"', 'echo "a;b" "$n"',
  ]);
});

test('a quoted heredoc message with a substitution stays allowed; one a shell reads is judged', () => {
  const allowed = ["git commit -m \"$(cat <<'EOF'\nsay: unset CB_ROLE\nEOF\n)\"", "cb log 1 \"$(cat <<'EOF'\nexport CB_ROLE=x is refused\nEOF\n)\"", 'git commit -m "fix: the rule for unset CB_ROLE"',
    "git commit -m \"$(cat <<'EOF'\nbody $(unset CB_ROLE) text\nEOF\n)\""];
  const refused = ["echo \"$(bash <<'EOF'\nunset CB_ROLE\nEOF\n)\"", "echo \"$(cat <<'EOF' | sh\nunset CB_ROLE\nEOF\n)\"", "git commit -m \"$(cat <<EOF\n$(unset CB_ROLE)\nEOF\n)\""];
  for (const role of ['builder', 'lead']) {
    assert.deepEqual([...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`), ...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`)], [], role);
  }
});

test('long runs of substitutions are judged in linear time', () => {
  const started = Date.now();
  for (const command of ['echo "' + '$('.repeat(30000), 'echo "' + '$(a '.repeat(30000) + ')"', 'echo "' + '`a`'.repeat(40000) + '"', 'echo "' + '$(echo "'.repeat(5000), 'echo ' + '"$(x)" '.repeat(30000),
    'echo "' + '$(unset X) '.repeat(20000) + '"']) ask(command);
  assert.ok(Date.now() - started < 4000, `took ${Date.now() - started} ms`);
});
