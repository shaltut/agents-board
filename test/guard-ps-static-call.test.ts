// #6933: a PowerShell variable assigned a static .NET call with no blanks around = ($ast=[Parser]::ParseInput($t,[ref]$tok,[ref]$err))
// was read as a filled command with a filled first argument. PowerShell reads it as $ast = [Parser]::ParseInput(...); to bash the
// ( glued to the word is a syntax error, so nothing runs there. Rows asked of evaluate() only (nothing is run).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const run = (command: string, shell?: string) => evaluate({ tool: 'shell', role: 'builder', command, ...(shell ? { shell } : {}) } as never);
const SHELLS = [undefined, 'powershell', 'bash'];

test('a variable assigned a static .NET call is no filled command', () => {
  const ASSIGNS = [
    "$t = 'x'; $tok=$null; $err=$null; $ast=[System.Management.Automation.Language.Parser]::ParseInput($t,[ref]$tok,[ref]$err)",
    '$x=[Math]::Max($a,$b)',
    '$x=[Math]::Max( $a, $b )',
    '$x=[IO.File]::ReadAllText($p)',
    '$env:X=[IO.Path]::Combine($a,$b)',
  ];
  const wrong: string[] = [];
  for (const c of ASSIGNS) for (const shell of SHELLS) {
    const r = run(c, shell);
    if (!r.allow) wrong.push(`${shell ?? 'any'}: ${c} -> ${r.reason}`);
  }
  assert.deepEqual(wrong, []);
});

test('a filled command beside such a call is still refused', () => {
  const REFUSED = [
    '$G $p',
    '$G=[x]::y $p', // no ( glued: bash runs $G's words
    '$x=[a]::b(1); $G $p',
    '$x=[a]::b(1) | $G $p',
    '$x=[Math]::Max($a,$b); $G $p',
    '$G=x $(git remote)',
    '$G push origin main',
  ];
  for (const c of REFUSED) for (const shell of SHELLS) assert.equal(run(c, shell).allow, false, `${shell ?? 'any'}: ${c}`);
});
