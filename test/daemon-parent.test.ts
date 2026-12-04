// #6356: cb supervise is cb.ts (a parent) and cli/supervise.ts (the child). On Windows a Ctrl-C in the pane reaches both: the
// parent used to be a spawnSync, which Ctrl-C ends at once, so the prompt came back while the child was still giving the lease
// back (and the next cb supervise was refused). The parent now stays until the child is done.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDaemon } from '../cli/daemon.ts';

test('the parent waits for the child to end, passes its exit code on, and holds the stop signals meanwhile', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-daemon-'));
  const script = join(dir, 'child.mjs');
  writeFileSync(script, "setTimeout(() => process.exit(7), 700);\n");
  const before = ['SIGINT', 'SIGBREAK', 'SIGHUP'].map((s) => process.listenerCount(s as NodeJS.Signals));
  const done = runDaemon(script, []);
  // a listener is what keeps Node from ending the process on a Ctrl-C (its default action)
  for (const [i, s] of (['SIGINT', 'SIGBREAK', 'SIGHUP'] as const).entries()) assert.equal(process.listenerCount(s), before[i]! + 1, s);
  process.emit('SIGINT'); // the stop reaches the parent too: it neither throws nor ends
  const code = await done;
  assert.equal(code, 7);
  for (const [i, s] of (['SIGINT', 'SIGBREAK', 'SIGHUP'] as const).entries()) assert.equal(process.listenerCount(s), before[i]!, `${s} listener removed`);
});

test('a child that cannot start is a failure code, the arguments reach the child', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-daemon-'));
  const script = join(dir, 'echo.mjs');
  writeFileSync(script, "process.exit(process.argv.slice(2).join(',') === '--dry-run,--once' ? 3 : 4);\n");
  assert.equal(await runDaemon(script, ['--dry-run', '--once']), 3);
  assert.equal(await runDaemon(join(dir, 'missing.mjs'), []), 1);
});
