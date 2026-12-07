// #7046: a bash script was also judged with PowerShell's reading of \", so a backslash before a quote
// disappeared, the quotes slipped, and a later redirect looked unended. The word eval then made that
// count as reaching a shell. Bash keeps the backslash: the redirect ends where it was written.
// Pure: the string is only asked of the guard, never run. Reduced from the script, not copied.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, shell?: string) => evaluate({
  tool: 'shell', command: 'bash run.sh', role: 'builder', shell, protectedBranches: ['main'],
  readScript: (p: string) => (p.endsWith('run.sh') ? command : null),
}) as { allow: boolean; reason?: string };

const typed = (command: string, shell?: string) => evaluate({
  tool: 'shell', command, role: 'builder', shell, protectedBranches: ['main'],
}) as { allow: boolean; reason?: string };

// ("\"'"eval'')< <('')
const SHAPE = '("\\"' + "'" + '"eval' + "''" + ')< <(' + "''" + ')\n';

test('#7046: bash keeps an escaped quote, so a closed redirect after eval is not unended', () => {
  for (const got of [ask(SHAPE, 'bash'), typed(SHAPE, 'bash')]) {
    assert.equal(got.allow, true, got.reason);
  }
});

test('#7046: with no shell named, \" still ends the string and the redirect stays refused', () => {
  for (const got of [ask(SHAPE), typed(SHAPE)]) {
    assert.equal(got.allow, false);
    assert.match(got.reason ?? '', /cannot find where a redirect's target ends/);
  }
});

test('#7046: a redirect whose target really does not end stays refused', () => {
  const open = 'cat < <(echo\n';
  const got = ask(open, 'bash');
  assert.equal(got.allow, false);
  assert.match(got.reason ?? '', /cannot find where a redirect's target ends/);
});
