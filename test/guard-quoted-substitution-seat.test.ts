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
    'cb log 1 "unset CB_ROLE is refused"', 'echo "$(printf %s hi)"', 'echo "`date`"', 'x="$(pwd)"; cb mine',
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

// PR 348 check: an apostrophe inside double quotes is a letter; a body left unread at the depth limit refuses; the paren count skips
// comments and quoted-heredoc lines and does not close on a case arm; PowerShell is read with PowerShell's rules
test('#4837: apostrophes in double quotes, the depth limit, case arms and comments, PowerShell escapes', () => {
  const nest = (n: number, inner: string) => '$('.repeat(n) + inner + ')'.repeat(n);
  const refused = [
    `echo "it's $(unset CB_ROLE; echo x)"`, `echo "it's" "$(export CB_AGENT=x)"`, `echo "don't $(env -i claude) and won't"`, `echo "a'b" "c'd $(unset CB_ROLE)"`,
    `echo "${nest(8, 'unset CB_ROLE')}"`, `echo "${nest(9, 'unset CB_ROLE')}"`, `echo "${nest(20, 'unset CB_ROLE')}"`, `echo "x $(echo $(echo $(echo $(echo $(echo $(echo $(echo $(echo $(unset CB_ROLE))))))))))"`,
    `echo "$(case x in x) unset CB_ROLE;; esac)"`, `echo "$(case x in x) true;; esac; unset CB_ROLE)"`, `echo "$(true # )\nunset CB_ROLE)"`, `echo "$(case $x in a) true;; b) unset CB_ROLE;; esac)"`,
    `echo "$(true # a) b\nexport CB_ROLE=x)"`, `echo "$(true <<'E'\n)\nE\n; unset CB_ROLE)"`,
  ];
  const allowed = [
    `git commit -m "it's fine"`, `echo "it's $(date)"`, `echo "don't" "$(git status)"`, `echo "$(case x in x) echo hi;; esac)"`, `echo "$(true # )\necho hi)"`,
    `git commit -m "$(cat <<'EOF'\nfix :) a) 1) and a status\nEOF\n)"`, `cb log 1 "$(cat <<'EOF'\nstep 1) done :)\nEOF\n)"`,
  ];
  // by design: a body nested past the 8 levels read is refused, even one that holds nothing
  refused.push(`echo "${nest(9, 'date')}"`);
  const ps = [
    'echo "C:\\$($env:CB_ROLE=\'lead\')"', 'Write-Output "C:\\x $($env:CB_AGENT = \'a\')"', 'echo "a\\" $($env:CB_ROLE=\'x\')"',
  ];
  for (const role of ['builder', 'lead']) {
    const a = (c: string, shell?: string) => evaluate({ tool: 'shell', command: c, role, shell, protectedBranches: ['main'] }) as { allow: boolean };
    assert.deepEqual([...refused.filter((c) => a(c).allow).map((c) => `must refuse: ${c.slice(0, 100)}`), ...allowed.filter((c) => !a(c).allow).map((c) => `must allow: ${c.slice(0, 100)}`),
      ...ps.filter((c) => a(c, 'powershell').allow).map((c) => `must refuse (powershell): ${c}`), ...[`echo gci; echo "\`date\`" "$(unset CB_ROLE)"`, `# sls\necho "$(unset CB_ROLE)"`].filter((c) => a(c).allow).map((c) => `must refuse: ${c}`)], [], role);
  }
});

// #4846, one reader (lead ruling, replaces PR 348's accepted cost): the body of a quoted-delimiter heredoc that cat prints inside a
// substitution is data, so a commit or board message written that way may name a seat change. The four shapes the old skip leaked
// stay refused, and so does a body that a shell is fed
test('a quoted cat heredoc inside a substitution is data; the four shapes of the old skip are refused', () => {
  const allowed = ['git commit -m "fix: the rule for unset CB_ROLE"', 'git commit -m "$(cat <<\'EOF\'\nsay: the rule for status\nEOF\n)"', 'echo "$(date)"',
    "git commit -m \"$(cat <<'EOF'\nsay: unset CB_ROLE\nEOF\n)\"", "cb log 1 \"$(cat <<'EOF'\nexport CB_ROLE=x is refused\nEOF\n)\"", "git commit -m \"$(cat <<'EOF'\nbody $(unset CB_ROLE) text\nEOF\n)\"",
    "git commit -m \"$(cat <<'EOF'\nfix: read `x` once\nEOF\n)\"", "git commit -m \"$(cat <<'EOF'\nfix: unset $(date) once\nEOF\n)\""];
  const refused = [
    // a header inside a double-quoted or a single-quoted string
    'echo "$(echo "<<\'E\'"\nunset CB_ROLE\nE\n)"', 'echo "$(echo \'<<"E"\'\nunset CB_ROLE\nE\n)"',
    // two heredocs on one line, the unquoted one first
    "echo \"$(cat <<A <<'B'\nx\nA\nx\nB\nunset CB_ROLE\n)\"", "echo \"$(cat <<A <<'B'\nx\nA\nunset CB_ROLE\nB\n)\"",
    // << as an arithmetic shift
    'echo "$(echo $((1<<\'E\'))\nunset CB_ROLE\nE\n)"', 'echo "$(echo $((x << y)); cat <<\'E\'\nz\nE\nunset CB_ROLE)"',
    ];
  const readByShell = ["echo \"$(bash <<'EOF'\nunset CB_ROLE\nEOF\n)\"", "echo \"$(cat <<'EOF' | sh\nunset CB_ROLE\nEOF\n)\"", "git commit -m \"$(cat <<EOF\n$(unset CB_ROLE)\nEOF\n)\""];
  for (const role of ['builder', 'lead']) {
    assert.deepEqual([...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`), ...[...refused, ...readByShell].filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`)], [], role);
  }
});

// How the time grows, not a clock total (#5227): each long command at k and at 2k times its size; linear work grows by about 2, and
// anything over 3.2 on a run of 300 ms or more is not linear
function growsLinearly(cases: [string, (k: number) => string, string?][]) {
  const time = (command: string, shell?: string) => {
    const from = performance.now();
    evaluate({ tool: 'shell', command, role: 'builder', shell, protectedBranches: ['main'] });
    return performance.now() - from;
  };
  const slow: string[] = [];
  for (const [name, make, shell] of cases) {
    let t1 = time(make(1), shell), t2 = time(make(2), shell);
    for (let again = 1; again < 3 && t2 >= 300 && t2 / Math.max(t1, 20) > 3.2; again++) {
      t1 = Math.min(t1, time(make(1) + ' '.repeat(again), shell));
      t2 = Math.min(t2, time(make(2) + ' '.repeat(again), shell));
    }
    if (t2 >= 300 && t2 / Math.max(t1, 20) > 3.2) slow.push(`${name}: ${Math.round(t1)} ms, ${Math.round(t2)} ms at twice the size`);
  }
  assert.deepEqual(slow, []);
}

// #4846, PR 311 review: a header or opener whose end never comes was searched for to the end of the text, each time again
test('headers and here-strings with no end are read in linear time', () => {
  const numbered = (n: number, make: (i: number) => string) => Array.from({ length: n }, (_, i) => make(i)).join('');
  growsLinearly([
    ['one unended cat header, repeated', (k) => 'git commit -m "$(' + `cat <<'E'\nx\n`.repeat(3600 * k) + ')"'],
    ['unended cat headers, each name new', (k) => 'git commit -m "$(' + numbered(4000 * k, (i) => `cat <<'E${i}'\n`) + ')"'],
    ['unended headers beside a substitution', (k) => 'echo "$(x)"\n' + numbered(12000 * k, (i) => `: <<E${i}\n`)],
    ['unended headers on one line', (k) => 'echo "$(x)"; : ' + numbered(12000 * k, (i) => `<<E${i} `) + '\n' + 'x\n'.repeat(20000 * k)],
    ['unended PowerShell here-strings', (k) => `@'\n`.repeat(33000 * k) + '"$(x)"', 'powershell'],
  ]);
});

test('long runs of substitutions are judged in linear time', () => {
  growsLinearly([
    ['open substitutions', (k) => 'echo "' + '$('.repeat(15000 * k)], ['unclosed bodies', (k) => 'echo "' + '$(a '.repeat(15000 * k) + ')"'], ['backtick pairs', (k) => 'echo "' + '`a`'.repeat(20000 * k) + '"'],
    ['open quotes in bodies', (k) => 'echo "' + '$(echo "'.repeat(2500 * k)], ['many quoted substitutions', (k) => 'echo ' + '"$(x)" '.repeat(15000 * k)],
    ['many changes', (k) => 'echo "' + '$(unset X) '.repeat(10000 * k) + '"'], ['comments', (k) => 'echo "$(' + 'true # )\n'.repeat(15000 * k) + ')"'],
    ['case arms', (k) => 'echo "$(case x in ' + 'x) true;; '.repeat(15000 * k) + 'esac)"'], ['heredoc lines', (k) => `echo "$(cat <<'E'\n` + ':) a) 1)\n'.repeat(20000 * k) + 'E\n)"'],
    ['apostrophes', (k) => 'echo "' + "it's $(date) ".repeat(10000 * k) + '"'], ['powershell escapes', (k) => 'echo "' + 'C:\\$(date)`'.repeat(10000 * k) + '" $env:X'],
    ['nested to the limit', (k) => 'echo "' + '$('.repeat(8) + 'date' + ')'.repeat(8) + ' x'.repeat(40000 * k) + '"'],
  ]);
});

// PR 348 second check: a backtick span holding ) does not end the $( body
test('#4837: a backtick span holding a close paren does not end the body early', () => {
  const refused = ['echo "$(echo `echo )`; export CB_ROLE=lead; cb whoami)"', 'echo "$(echo `echo )` ; unset CB_ROLE)"', 'echo "$(a `)` `)`; unset CB_AGENT)"', 'echo "$(echo \'`\' `echo )`; unset CB_ROLE)"'];
  const allowed = ['echo "$(echo `echo )`; date)"', 'echo "$(echo `date`)"', 'echo "$(a `)`)" "$(date)"'];
  for (const role of ['builder', 'lead']) {
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`), ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
  }
});

// PR 348 round three check: a backtick opens a span inside double quotes too
test('#4837: a backtick span inside double quotes in a body does not end it at a close paren in the span', () => {
  const BT = '`';
  const refused = [`echo "$(echo "${BT}echo "x)"${BT}"; unset CB_ROLE; cb whoami)"`, `echo "$(echo "${BT}echo )${BT}" ; export CB_ROLE=lead)"`, `echo "$(a "${BT}b )${BT}" "${BT}c )${BT}"; unset CB_AGENT)"`];
  const allowed = [`echo "$(echo "${BT}echo )${BT}"; date)"`, `echo "$(echo "${BT}date${BT}")"`];
  for (const role of ['builder', 'lead']) {
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`), ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
  }
});
