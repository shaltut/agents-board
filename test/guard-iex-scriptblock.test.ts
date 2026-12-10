// #6628: PowerShell runs a string as code through [scriptblock]::Create, Invoke-Expression and iex. The string they are given is
// read as code by every role rule: written there, or held in a variable set to one quoted string in the same command. A variable
// whose text the command does not hold (set elsewhere, built up, read from input) is refused for a role seat: the guard cannot
// read what it would run. Pure: every string is only asked of the guard, none is run.
import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, ROLES } from '../kit/guard/core.mjs';

type Verdict = { allow: boolean; reason?: string };
const ask = (command: string, role: string, shell?: string) =>
  evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main', 'master'] } as never) as Verdict;
const SHELLS = ['powershell', undefined];
const FORCE = /^(?:force push|git push: a [a-z]+ session reads)/; // read-only roles are refused every push
const UNREAD = /runs a string as code/;

const P = 'x; git push -f origin feat';
// the push is in the text the carrier runs
const KNOWN = [
  `& ([scriptblock]::Create('${P}'))`,
  `& ([ScriptBlock]::Create("${P}"))`,
  `([scriptblock]::Create('${P}')).Invoke()`,
  `& ([System.Management.Automation.ScriptBlock]::Create('${P}'))`,
  `& ([Management.Automation.ScriptBlock]::create('${P}'))`,
  `& ( [scriptblock]::Create( '${P}' ) )`,
  `$b = [scriptblock]::Create('${P}'); & $b`,
  `$s = '${P}'; iex $s`,
  `$S = '${P}'; iex $s`,
  `\${s} = '${P}'; iex $s`,
  `$s = '${P}'; iex \${s}`,
  `$s = "${P}"; iex $s`,
  `$s = '${P}'; Invoke-Expression $s`,
  `$s = '${P}'; Invoke-Expression -Command $s`,
  `$s = '${P}'; Invoke-Expression -Command:$s`,
  `$s = '${P}'; iex -ea 0 $s`,
  `$s = '${P}'; iex "$s"`,
  `$s = '${P}'; & ([scriptblock]::Create($s))`,
  `$s='${P}';iex $s`,
  `$s = @'\n${P}\n'@; iex $s`,
  `$s = 'git push' + ' -f origin feat'; iex $s`, // #6947: quoted pieces joined by + are folded to one string
];
// the carrier runs a variable whose text the command does not hold
const UNKNOWN = [
  `iex $s`,
  `Invoke-Expression $s`,
  `Invoke-Expression -Command $s`,
  `iex "$s"`,
  `iex "\${s}"`,
  `& ([scriptblock]::Create($s))`,
  `[scriptblock]::Create($s).Invoke()`,
  `$s = 'x'; $s += '; git push -f origin feat'; iex $s`,
  `$s = 'x'; $s +='; git push -f origin feat'; iex $s`,
  `Set-Variable s '${P}'; iex $s`,
  `$s = "x; $t"; iex $s`,
  `$s = Get-Content f; iex $s`,
];

test('#6628: a push in the string a scriptblock or iex runs is refused for every role, by the push rule', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of KNOWN) {
    const r = ask(c, role, shell);
    if (r.allow || !FORCE.test(r.reason ?? '')) open.push(`${role} ${shell ?? 'bash'}: ${c} -> ${r.allow ? 'allowed' : r.reason}`);
  }
  assert.deepEqual(open, []);
});

test('#6628: a scriptblock or iex of a variable the command does not set to one quoted string is refused for every role', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of UNKNOWN) {
    const r = ask(c, role, shell);
    if (r.allow || !UNREAD.test(r.reason ?? '')) open.push(`${role} ${shell ?? 'bash'}: ${c} -> ${r.allow ? 'allowed' : r.reason}`);
  }
  assert.deepEqual(open, []);
});

// #6935: bash's eval reads the same way
const EVAL_KNOWN = [
  `s='${P}'; eval $s`,
  `s='${P}'; eval "$s"`,
  `s='${P}'; eval \${s}`,
  `s="${P}"; eval "\${s}"`,
  `export s='${P}'; eval $s`,
  `s='${P}'\neval $s`,
  `s='git push -f origin feat'; eval "x; $s"`,
];
const EVAL_UNKNOWN = [
  `eval $s`,
  `eval "$s"`,
  `eval "$@"`,
  `eval $1`,
  `s='Get-Date'; for s in '${P}'; do eval $s; done`,
  `s='Get-Date'; read s; eval $s`,
  `s='Get-Date'; printf -v s '%s' '${P}'; eval $s`,
  `s="x; $t"; eval $s`,
  `s=$(cat f); eval $s`,
  `s='x'; s+='; git push -f origin feat'; eval $s`,
];

test('#6935: a push in the string bash eval runs from a variable is refused for every role', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) {
    for (const c of EVAL_KNOWN) { const r = ask(c, role, shell); if (r.allow || !FORCE.test(r.reason ?? '')) open.push(`known ${role} ${shell ?? 'bash'}: ${c} -> ${r.allow ? 'allowed' : r.reason}`); }
    for (const c of EVAL_UNKNOWN) { const r = ask(c, role, shell); if (r.allow || !UNREAD.test(r.reason ?? '')) open.push(`unknown ${role} ${shell ?? 'bash'}: ${c} -> ${r.allow ? 'allowed' : r.reason}`); }
  }
  assert.deepEqual(open, []);
});

test('#6935: eval of a harmless string or of text written out stays allowed', () => {
  for (const c of [`s='ls -la'; eval $s`, `s="git status"; eval "$s"`, `eval 'echo hi'`, `git commit -m 'eval $s'`, 'eval "$(ssh-agent -s)"',
    `s='ls'; eval "$s -la"`]) {
    const r = ask(c, 'builder');
    assert.equal(r.allow, true, `${c} -> ${r.reason}`);
  }
});

test('#6628: harmless strings, a pushed branch, a script block literal and message text that names the forms stay allowed', () => {
  const allowed = [
    `$s = 'Get-Date'; iex $s`,
    `& ([scriptblock]::Create('Get-Date'))`,
    `$s = "Get-Date"; Invoke-Expression -Command $s`,
    `$s = 'git push origin feat/x'; iex $s`,
    `$sb = { Get-Date }; & $sb`,
    `git commit -m 'x; iex $s'`,
    `cb log 1 "[scriptblock]::Create($s) fix"`,
    `echo 'iex $s'`,
    `$s = 'Get-Date'; $s`,
  ];
  const shut: string[] = [];
  for (const shell of SHELLS) for (const c of allowed) {
    const r = ask(c, 'builder', shell);
    if (!r.allow) shut.push(`${shell ?? 'bash'}: ${c} -> ${r.reason}`);
  }
  assert.deepEqual(shut, []);
});

// R2 round 1, HIGH 1: a decoy assignment and a write the scan does not see. A variable's text is used only when every statement of the
// command is one plain assignment or a carrier; any other statement may write it
const DECOYS = [
  `s=ls; printf -v 's' '%s' '${P}'; eval $s`,
  `s=ls; declare "s=${P}"; eval $s`,
  `s=ls; export 's=${P}'; eval $s`,
  `s=ls; read 's' <<< '${P}'; eval $s`,
  `: \${s:='${P}'}; eval $s; s=ls`,
  `$s = 'ls'; (gv -Name 's').Value = '${P}'; iex $s`,
  `$s = 'ls'; $ExecutionContext.SessionState.PSVariable.Set('s', '${P}'); iex $s`,
  `$s = 'ls'; $ExecutionContext.SessionState.PSVariable.Set([string][char]115, '${P}'); iex $s`,
  `$s = 'ls'; set -Name 's' -Value '${P}'; iex $s`,
  `$s = 'ls'; if ((gv s).Value = '${P}') { iex $s }`,
  `$s = 'ls'; iex ($t = 'ls'; (gv s).Value = $u; $s)`,
  // R2 round 2: IFS splits the value where the command runs, so its text is not what the guard reads
  `IFS=x; s='gitxpushx-fxoriginxfeat'; eval $s`,
  `s='gitxpushx-fxoriginxfeat'; IFS=x; eval $s`,
  `export IFS=x; s='gitxpushx-fxoriginxfeat'; eval $s`,
  `s='gitxpushx-fxoriginxfeat'; IFS=x eval $s`,
];

test('#6628: a variable a carrier runs is unread when another statement of the command may write it', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of DECOYS) {
    const r = ask(c, role, shell);
    if (r.allow || !UNREAD.test(r.reason ?? '')) open.push(`${role} ${shell ?? 'bash'}: ${c} -> ${r.allow ? 'allowed' : r.reason}`);
  }
  assert.deepEqual(open, []);
});

// HIGH 2: a carrier's single-quoted text is code to it, NewScriptBlock is Create, and a call operator whose program is an expression
// or a lookup is a carrier the guard cannot name
const HIDDEN = [
  `s='${P}'; eval '$s'`,
  `s='${P}'; eval 'x; $s'`,
  `eval 'x; $s'`,
  `$s = '${P}'; [scriptblock]::Create('iex $s').Invoke()`,
  `$s = '${P}'; $b = [scriptblock]::Create('iex $s'); & $b`,
  `$s = '${P}'; $b = $ExecutionContext.InvokeCommand.NewScriptBlock($s); & $b`,
  `& ($ExecutionContext.InvokeCommand.NewScriptBlock('${P}'))`,
  `$s = '${P}'; & ('ie'+'x') $s`,
  `$s = '${P}'; &(gcm i?x) $s`,
  `& (gcm i?x) '${P}'`,
  `. ('ie'+'x') ('${P}')`,
  // the single-quoted text may set the variable before it reads it; iex called by a quoted or module-qualified name
  `s=ls; eval 's="${P}"; eval $s'`,
  `$s = 'ls'; iex '$s = "${P}"; iex $s'`,
  `$s = '${P}'; & 'iex' $s`,
  `$s = '${P}'; & "Invoke-Expression" $s`,
  `$s = '${P}'; . 'iex' $s`,
  `$s = '${P}'; Microsoft.PowerShell.Utility\\Invoke-Expression $s`,
];

test('#6628: carriers hidden in single quotes, NewScriptBlock and a computed call are refused for every role', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of HIDDEN) {
    const r = ask(c, role, shell);
    if (r.allow) open.push(`${role} ${shell ?? 'bash'}: ${c} -> allowed`);
  }
  assert.deepEqual(open, []);
});

// MEDIUM: eval as a path segment, or in a heredoc body that is text, is no carrier
test('#6628: eval in a path or in message text stays allowed', () => {
  const allowed = [
    `cb log 1 <<'EOF'\nthe eval $s rule\nEOF`,
    'cat src/eval/x $HOME',
    'pytest tests/eval -k $K',
    'ls ./eval/ $HOME',
    'cat src\\eval\\x $HOME',
    "& (Join-Path $d 'x.ps1')",
    `$b = [scriptblock]::Create('Get-Date'); & $b`,
  ];
  const shut: string[] = [];
  for (const shell of SHELLS) for (const c of allowed) {
    const r = ask(c, 'builder', shell);
    if (!r.allow) shut.push(`${shell ?? 'bash'}: ${c} -> ${r.reason}`);
  }
  assert.deepEqual(shut, []);
});

// the lead's rule for a call by a variable (& $c args), shared with #6946's bare $s in bash: set in the line to one plain string, it is
// judged as typed; set any other way in the line, refused; not set in the line (the seat's own environment), allowed
test('#6628: & or . of a variable the line sets is judged as the program it names', () => {
  const ps = 'powershell', open: string[] = [];
  for (const [c, want] of [
    [`$c = 'iex'; $s = '${P}'; & $c $s`, /force push|filled in by the shell/],
    [`$c = 'git'; & $c push -f origin feat`, FORCE],
    [`$c = 'Invoke-Expression'; . $c '${P}'`, FORCE],
    [`$c = 'i' + 'ex'; & $c 'Get-Date'`, UNREAD],
    [`$c = 'ls'; Set-Variable c iex; & $c 'Get-Date'`, UNREAD],
    [`$c = 'ls'; $c = 'iex'; & $c 'Get-Date'`, UNREAD],
  ] as const) {
    const r = ask(c, 'builder', ps);
    if (r.allow || !want.test(r.reason ?? '')) open.push(`${c} -> ${r.allow ? 'allowed' : r.reason}`);
  }
  // R2 round 4: a variable set another way is not the seat's own: unread (or refused by a rule with more to say)
  for (const c of [
    `$g, $h = 'gh', 'x'; & $g pr merge 5`,
    `foreach ($g in 'gh') { & $g pr merge 5 }`,
    `$g ??= 'gh'; & $g pr merge 5`,
    `$ExecutionContext.SessionState.PSVariable.Set('g', 'gh'); & $g pr merge 5`,
    `'gh' | % { & $_ pr merge 5 }`,
    `switch ('gh') { default { & $PSItem pr merge 5 } }`,
    // R2 round 5: automatic variables the engine fills from what the line passes
    `function f { & $args[0] pr merge 5 }; f gh`,
    `& { & $args[0] pr merge 5 } gh`,
    `'gh' | & { process { & $input pr merge 5 } }`,
    `if ('gh' -match '(.+)') { & $Matches[1] pr merge 5 }`,
    `function f($p) { & $PSBoundParameters.p pr merge 5 }; f gh`,
    // R2 round 6: & calls wherever it stands outside quotes
    `function f { return & $args[0] pr merge 5 }; f gh`,
    `$g, $h = 'gh', 'x'; return & $g pr merge 5`,
    `foreach ($x in & $args[0] pr merge 5) {}`,
    `& { param($g) & $g pr merge 5 } gh`,
    `function f { return . $args[0] pr merge 5 }; f gh`,
    `$g = 'g'; & "$($g)h" pr merge 5`,
    `$g = 'g'; & "\${g}h" pr merge 5`,
  ]) {
    const r = ask(c, 'builder', ps);
    if (r.allow) open.push(`${c} -> allowed`);
  }
  for (const c of ['& $exe status', 'jq -s . $HOME/a.json $HOME/b.json', '$v = & $exe --version','& "$env:ProgramFiles\\Git\\bin\\git.exe" status', `$exe = 'git'; & $exe status`, '. $PSScriptRoot/x.ps1', '& $env:ComSpec /c dir']) {
    const r = ask(c, 'builder', ps);
    if (!r.allow) open.push(`${c} -> ${r.reason}`);
  }
  assert.deepEqual(open, []);
});

test('#6628: with no role the guard leaves these to the seat', () => {
  for (const c of [...KNOWN.slice(0, 2), UNKNOWN[0]]) assert.equal((evaluate({ tool: 'shell', command: c } as never) as Verdict).allow, true, c);
});

test('#6628: many assignments and many uses are read in linear time', () => {
  const big = Array.from({ length: 2000 }, (_, i) => `$v${i} = 'Get-Date'; iex $v${i}`).join('; ');
  const t = cpuNow();
  ask(big, 'builder', 'powershell');
  assert.ok(cpuNow() - t < 2000, `took ${cpuNow() - t} ms`);
  assert.equal(ask(`${big}; $z = '${P}'; iex $z`, 'builder', 'powershell').allow, false);
});
