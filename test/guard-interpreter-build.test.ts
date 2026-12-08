import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

test('#7026: run the build first so the guard can inspect its interpreter entry', () => {
  const files = new Map<string, string>();
  const readScript = (path: string) => files.get(path) ?? null;
  const ask = (command: string) => evaluate({ tool: 'shell', command, role: 'builder', readScript });
  const build = 'pnpm -s build', run = 'node dist/x.js';
  const refused = ask(build + ' && ' + run);
  assert.equal(refused.allow, false);
  assert.match(refused.reason, /run the build or write first.*run the interpreter as a separate command/i);
  assert.deepEqual(ask(build), { allow: true });
  files.set('dist/x.js', 'console.log("ready")');
  assert.deepEqual(ask(run), { allow: true });
});

test('#7026: a filter operand stays data in the middle of a pipeline', () => {
  const command = `Get-Process | Where-Object { $_.Name -in 'node' -or $_.Name -notmatch "^sys" } | Select-Object Id`;
  const ask = (command: string, shell: string) => evaluate({ tool: 'shell', command, shell, role: 'builder', readScript: () => null });
  assert.deepEqual(ask(command, 'powershell'), { allow: true });
  assert.match(ask('"node" missing.js', 'bash').reason, /cannot read the interpreter entry/);
});

test('#7026: interpreter null input, stdin and unreadable devices', () => {
  const ask = (command: string) => evaluate({ tool: 'shell', command, shell: 'bash', role: 'builder', agent: 'codex', stdin: true, freshShell: true, readScript: () => null });
  assert.deepEqual(ask('python3 /dev/null'), { allow: true });
  for (const entry of ['/dev/stdin', '/dev/fd/0', '-']) {
    assert.equal(ask('node ' + entry).allow, false);
    const header = 'node ' + entry + " <<'EOF'\n";
    assert.deepEqual(ask(header + 'console.log(1)\nEOF'), { allow: true });
    assert.equal(ask(header + 'process.env.CB_ROLE = "lead"\nEOF').allow, false);
  }
  assert.match(ask('node /dev/tty').reason, /cannot read the interpreter entry/);
});
