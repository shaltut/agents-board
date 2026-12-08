// #7046: a bash script was also judged with PowerShell's reading of \", so a backslash before a quote
// disappeared, the quotes slipped, and a later redirect looked unended. The word eval then made that
// count as reaching a shell. A script bash runs is bash text whatever shell the hook named, including
// none. Pure: nothing here is executed. Reduced from the script, not copied.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluate } from '../kit/guard/core.mjs';
import { runClaudeShim } from '../kit/guard/shim-claude.mjs';
import { runCodexShim } from '../kit/guard/shim-codex.mjs';

const ask = (command: string, shell?: string) => evaluate({
  tool: 'shell', command: 'bash run.sh', role: 'builder', shell, protectedBranches: ['main'],
  readScript: (p: string) => (p.endsWith('run.sh') ? command : null),
}) as { allow: boolean; reason?: string };

const typed = (command: string, shell?: string) => evaluate({
  tool: 'shell', command, role: 'builder', shell, protectedBranches: ['main'],
}) as { allow: boolean; reason?: string };

// ("\"'"eval'')< <('')
const SHAPE = '("\\"' + "'" + '"eval' + "''" + ')< <(' + "''" + ')\n';

test('#7365: a nested Bash here-string has a target and its substitution is still judged', () => {
  const report = (command: string) => 'grep -q item <<<"$(' + command + ')"\n';
  const read = ask(report('head -1 <<<"$rows"'), 'bash');
  assert.equal(read.allow, true, read.reason);
  const joined = ask('grep -q item <<<"$prefix$(head -1 <<<"$rows")"', 'bash');
  assert.equal(joined.allow, true, joined.reason);
  assert.equal(typed('grep -q item <<<"$prefix$(head -1 <<<"$rows")"', 'powershell').allow, false);
  assert.equal(ask(report('unset CB_ROLE <<<"$rows"'), 'bash').allow, false);
  assert.equal(ask(report('head -1 <<EOF\nitem\nEOF\n'), 'bash').allow, false);
});

test('#7365: a here-string inside a computed filename leaves the redirect unplaced', () => {
  for (const body of [
    'echo x > $(tr a b <<< alpha)',
    'echo x >> "$(sed s/a/b/ <<< alpha)"',
    'cat < "$(rev <<< alpha)"',
    'echo x 2> "$(head -1 <<< "$label")"',
    'cat <<< "$(echo x > "$(rev <<< alpha)")"',
  ]) {
    const got = ask(body, 'bash');
    assert.equal(got.allow, false, body);
    assert.match(got.reason ?? '', /cannot find where a redirect's target ends/, body);
  }
});

test('#7046: bash keeps an escaped quote, so a closed redirect after eval is not unended', () => {
  for (const got of [ask(SHAPE, 'bash'), typed(SHAPE, 'bash')]) {
    assert.equal(got.allow, true, got.reason);
  }
});

test('#7046: a script bash runs is bash text when no shell is named, and when the outer shell is powershell', () => {
  for (const shell of [undefined, 'powershell']) {
    const got = ask(SHAPE, shell);
    assert.equal(got.allow, true, `${shell ?? 'none'}: ${got.reason}`);
  }
  const shebang = evaluate({
    tool: 'shell', command: './run.sh', role: 'builder', protectedBranches: ['main'],
    readScript: (p: string) => (p.endsWith('run.sh') ? '#!/bin/bash\n' + SHAPE : null),
  }) as { allow: boolean; reason?: string };
  assert.equal(shebang.allow, true, shebang.reason);
});

test('#7046: the same text typed, with no shell named, still refuses', () => {
  const got = typed(SHAPE);
  assert.equal(got.allow, false);
  assert.match(got.reason ?? '', /cannot find where a redirect's target ends/);
});

test('#7046: the shims allow bash script.sh redirected to a log, including when Claude names no shell', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-7046-'));
  const file = join(dir, 'run.sh');
  writeFileSync(file, '#!/bin/bash\n' + SHAPE);
  const command = `bash ${file} > /tmp/x.log 2>&1`;
  const env = { CB_ROLE: 'builder', CB_PROTECTED_BRANCHES: 'main' };
  try {
    const claude = runClaudeShim(JSON.stringify({ cwd: dir, tool_input: { command } }), env);
    assert.deepEqual(claude, {}, claude.reason);
    const named = runClaudeShim(JSON.stringify({ tool_name: 'Bash', cwd: dir, tool_input: { command } }), env);
    assert.deepEqual(named, {}, named.reason);
    const codex = runCodexShim(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: dir, tool_input: { command } }), { ...env, CB_AGENT: 'codex' }, 'linux');
    assert.deepEqual(codex, {}, JSON.stringify(codex));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#7046: a redirect whose target really does not end stays refused', () => {
  const open = 'cat < <(echo\n';
  const got = ask(open, 'bash');
  assert.equal(got.allow, false);
  assert.match(got.reason ?? '', /cannot find where a redirect's target ends/);
});
