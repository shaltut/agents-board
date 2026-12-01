// Process inspection can take tens of seconds on a busy Windows host. Exercise the real reap boundary with a slow
// OS query represented by its required budget, without adding load or touching any real process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reap } from '../cli/runner-job.ts';

test('#5230: one bounded slow inspection reaps the marked root and leaves a reused PID alone', { skip: process.platform !== 'win32' }, (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'cb-reap-'));
  const killed: string[] = [];
  let queries = 0;
  t.mock.method(childProcess, 'execFileSync', (file: string, args: string[], options: any) => {
    if (file === 'powershell.exe') {
      queries++;
      assert.deepEqual(args.slice(0, 2), ['-NoProfile', '-NonInteractive']);
      assert.ok(options.timeout <= 60_000, 'inspection must still have a finite one-minute bound');
      if (options.timeout < 29_000) throw Object.assign(new Error('slow OS query'), { code: 'ETIMEDOUT' });
      return `101\tnode -- ${join(folder, 'slot-1.nostart')}\r\n102\tnode another-session\r\n`;
    }
    assert.equal(file, 'taskkill');
    killed.push(args[1]!);
    return '';
  });
  syncBuiltinESMExports();
  try {
    writeFileSync(join(folder, 'slot-1.pids'), '101 node.exe\n');
    writeFileSync(join(folder, 'slot-2.pids'), '102 node.exe\n');
    assert.equal(reap(folder), 1);
    assert.equal(queries, 1, 'all recorded roots share one inspection');
    assert.deepEqual(killed, ['101'], 'an unrelated process is never killed');
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(folder, { recursive: true, force: true });
  }
});
