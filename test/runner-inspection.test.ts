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

test('#5230: one bounded slow inspection reaps the marked root and leaves a reused PID alone', { skip: process.platform !== 'win32' }, async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'cb-reap-'));
  const killed: string[] = [];
  let queries = 0;
  const run = (file: string, args: string[], options: any) => {
    if (file === 'powershell.exe') {
      queries++;
      assert.deepEqual(args.slice(0, 2), ['-NoProfile', '-NonInteractive']);
      assert.ok(options.timeout <= 60_000, 'inspection must still have a finite one-minute bound');
      if (options.timeout < 29_000) throw Object.assign(new Error('slow OS query'), { code: 'ETIMEDOUT' });
      return `101\tnode -- ${join(folder, 'slot-1.nostart')}\r\n102\tnode another-session\r\n`;
    }
    assert.equal(file, 'taskkill');
    if (options.timeout < 10_874) throw Object.assign(new Error('slow tree stop'), { code: 'ETIMEDOUT' });
    assert.ok(options.timeout <= 30_000, 'tree termination must have a finite bound');
    killed.push(args[1]!);
    return '';
  };
  t.mock.method(childProcess, 'execFileSync', run);
  t.mock.method(childProcess, 'execFile', (file: string, args: string[], options: any, done: Function) => {
    setImmediate(() => { try { done(null, run(file, args, options), ''); } catch (error) { done(error, '', ''); } });
    return {};
  });
  syncBuiltinESMExports();
  try {
    writeFileSync(join(folder, 'slot-1.pids'), '101 node.exe\n');
    writeFileSync(join(folder, 'slot-2.pids'), '102 node.exe\n');
    assert.equal(await reap(folder), 1);
    assert.equal(queries, 1, 'all recorded roots share one inspection');
    assert.deepEqual(killed, ['101'], 'an unrelated process is never killed');
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(folder, { recursive: true, force: true });
  }
});

test('#5230: timer checks keep running during inspection and tree termination', { skip: process.platform !== 'win32' }, async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'cb-reap-'));
  const output = (file: string) => file === 'powershell.exe' ? `101\tnode -- ${join(folder, 'slot-1.nostart')}\r\n` : '';
  let ticks = 0;
  const progressed: string[] = [];
  t.mock.method(childProcess, 'execFileSync', output);
  t.mock.method(childProcess, 'execFile', (file: string, _args: string[], _options: any, done: Function) => {
    const before = ticks;
    setTimeout(() => { if (ticks > before) progressed.push(file); done(null, output(file), ''); }, 30);
    return {};
  });
  syncBuiltinESMExports();
  const timer = setInterval(() => ticks++, 5);
  try {
    writeFileSync(join(folder, 'slot-1.pids'), '101 node.exe\n');
    assert.equal(await reap(folder), 1);
    assert.deepEqual(progressed, ['powershell.exe', 'taskkill'], 'timers must progress during each OS request');
  } finally {
    clearInterval(timer);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(folder, { recursive: true, force: true });
  }
});
