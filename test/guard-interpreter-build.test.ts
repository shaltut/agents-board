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
