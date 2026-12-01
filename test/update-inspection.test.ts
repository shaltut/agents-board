// #5230: the updater's full process list uses the same loaded Windows CIM provider as runner reaping.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { processes } from '../cli/update-install.ts';
import { processOutput } from '../cli/process-output.ts';

test('#5230 review: a growing process list fits within a named bounded output budget', { timeout: 15_000 }, async () => {
  const size = 2 * 1024 * 1024;
  const text = await processOutput(process.execPath, ['-e', `process.stdout.write('x'.repeat(${size}))`], 10_000);
  assert.equal(text.length, size);
});

test('#5230: update inspection waits for slow CIM without blocking timers', { skip: process.platform !== 'win32' }, async (t) => {
  const stdout = '101\tnode "copy with spaces/cli/relay.ts"\r\n';
  t.mock.method(childProcess, 'spawnSync', () => ({ status: null, stdout: '', stderr: '', error: Object.assign(new Error('slow query'), { code: 'ETIMEDOUT' }) }));
  t.mock.method(childProcess, 'execFile', (file: string, args: string[], options: any, done: Function) => {
    assert.equal(file, 'powershell.exe');
    assert.deepEqual(args.slice(0, 2), ['-NoProfile', '-NonInteractive']);
    assert.ok(options.timeout >= 35_000 && options.timeout <= 60_000, 'a slow full process list fits within a finite budget');
    setTimeout(() => done(null, stdout, ''), 30);
    return {};
  });
  syncBuiltinESMExports();
  let ticks = 0;
  const timer = setInterval(() => ticks++, 5);
  try {
    assert.deepEqual(await processes(), [{ pid: 101, cmd: 'node "copy with spaces/cli/relay.ts"' }]);
    assert.ok(ticks > 0, 'the OS query must yield while it waits');
  } finally {
    clearInterval(timer);
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
