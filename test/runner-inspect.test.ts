// Temporary #5230 diagnostic: inspect and reap only a child this test started.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('#5230: inspect the test-owned marked child', { skip: process.platform !== 'win32' }, async () => {
  const folder = mkdtempSync(join(tmpdir(), 'cb5230-'));
  const marker = join(folder, 'slot-1.nostart');
  const child = childProcess.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', marker], {
    windowsHide: true, stdio: 'ignore',
  });
  const closed = new Promise<void>((ok) => child.once('close', () => ok()));
  await new Promise<void>((ok, no) => { child.once('spawn', ok); child.once('error', no); });
  const original = childProcess.execFileSync;
  childProcess.execFileSync = ((file: string, args: string[], options: any) => {
    if (file !== 'powershell.exe') return original(file, args, options);
    const started = Date.now();
    try {
      const value = original(file, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
      console.log('[DEBUG-5230] inspection', JSON.stringify({ elapsed: Date.now() - started, success: true }));
      return value;
    } catch (error: any) {
      const stderr = String(error.stderr ?? '');
      console.log('[DEBUG-5230] inspection', JSON.stringify({
        elapsed: Date.now() - started, code: error.code, status: error.status, signal: error.signal,
        stderrLength: stderr.length, denied: /access.*denied|UnauthorizedAccess/i.test(stderr),
        cim: /CimException|Get-CimInstance/i.test(stderr), invalidQuery: /invalid query/i.test(stderr),
        resources: /memory|resource|quota/i.test(stderr), commandMissing: /not recognized/i.test(stderr),
      }));
      throw error;
    }
  }) as typeof original;
  syncBuiltinESMExports();
  try {
    const { reap } = await import('../cli/runner-job.ts');
    writeFileSync(join(folder, 'slot-1.pids'), `${child.pid} node.exe\n`);
    const count = reap(folder, (line) => console.log('[DEBUG-5230]', line));
    assert.equal(count, 1, 'the test-owned marked child must be reaped');
    await closed;
  } finally {
    childProcess.execFileSync = original;
    syncBuiltinESMExports();
    child.kill('SIGKILL');
    await closed;
    rmSync(folder, { recursive: true, force: true });
  }
});
