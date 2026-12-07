// Round-two review: only synthetic process objects; no native termination command ever runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import cp, { type ChildProcess } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { treeKill } from '../cli/runner-job.ts';

for (const failure of ['error', 'timeout', 'unknown']) test(`#5230 round two: ${failure} inspection still stops the owned root and its descendants`, { skip: process.platform !== 'win32', timeout: 30_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-owned-stop-')), kills = join(dir, 'kills');
  writeFileSync(kills, '');
  const record = { index: 0, pid: 2147483601, at: Date.now(), mark: join(dir, 'slot.nostart') };
  let finish!: () => void;
  const stopped = new Promise<void>((ok) => { finish = ok; });
  const child = { pid: record.pid, exitCode: null, signalCode: null, kill: () => { finish(); return true; } } as unknown as ChildProcess;
  const real = cp.execFile;
  const errors: string[] = [];
  let calls = 0;
  t.mock.method(cp, 'execFile', (file: string, args: string[], options: any, done: Function) => {
    assert.equal(file, 'powershell.exe');
    assert.deepEqual(args.slice(0, 2), ['-NoProfile', '-NonInteractive']);
    assert.ok(options.timeout <= 90_000, 'inspection and fallback remain bounded');
    if (++calls === 1) {
      setImmediate(() => failure === 'unknown' ? done(null, '[{"index":0,"status":"unknown"}]', '') :
        done(Object.assign(new Error('synthetic inspection failure'), { code: failure === 'timeout' ? 'ETIMEDOUT' : 'EIO' }), '', ''));
      return {};
    }
    // Execute the real CIM-free fallback algorithm against fake Get-Process / Start-Process functions.
    const source = args[args.indexOf('-Command') + 1]!;
    const mock = readFileSync(resolve('test/fixtures/reap-processes.ps1'), 'utf8');
    const driver = ['-NoProfile', '-NonInteractive', '-Command',
      `& {\n${mock}\n} -Scenario 'owned' -RecordsBase64 '${Buffer.from(JSON.stringify([record])).toString('base64')}' -CommandBase64 '${Buffer.from(source).toString('base64')}'`];
    return real(file, driver, { ...options, env: { ...process.env, CB_TEST_REAP_KILLS: kills } }, (error, out, err) => {
      if (error) errors.push(/FullyQualifiedErrorId\s*:\s*([^\r\n]+)/.exec(String(err))?.[1] ?? String(error.code));
      done(error, out, err);
    });
  });
  syncBuiltinESMExports();
  try {
    treeKill(child, record.mark, record.at);
    await stopped;
    assert.deepEqual(errors, [], 'the fake process driver must execute successfully');
    assert.deepEqual(readFileSync(kills, 'utf8').trim().split(/\r?\n/).filter(Boolean), [String(record.pid + 1), String(record.pid)],
      'a failed inspection must not leave the owned descendant running');
  } finally {
    t.mock.restoreAll(); syncBuiltinESMExports(); rmSync(dir, { recursive: true, force: true });
  }
});

// #6434: a root the reap reports killed is a settled answer. Its exit event may be a moment behind (a loaded PC), and the old code
// then ran the owned-stop fallback on a process that was already gone: a second PowerShell, and the #5230 signal test saw an orphan
// inspection it asserts never happens.
test('#6434: a root the reap reports killed is not stopped a second time while its exit event is still on its way', { skip: process.platform !== 'win32', timeout: 30_000 }, async (t) => {
  const record = { index: 0, pid: 2147483601, at: Date.now(), mark: join(tmpdir(), 'cb-6434.nostart') };
  let killed = 0, calls = 0;
  const child = { pid: record.pid, exitCode: null, signalCode: null, kill: () => { killed++; return true; } } as unknown as ChildProcess;
  t.mock.method(cp, 'execFile', (_file: string, _args: string[], _options: any, done: Function) => {
    calls++;
    setImmediate(() => done(null, '[{"index":0,"status":"killed"}]', ''));
    return {};
  });
  syncBuiltinESMExports();
  try {
    treeKill(child, record.mark, record.at);
    await new Promise((r) => setTimeout(r, 400)); // the fallback, if it were to run, runs right after the answer
    assert.equal(calls, 1, 'one PowerShell call: the reap');
    assert.equal(killed, 0, 'no last-resort kill of a root already reported killed');
  } finally {
    t.mock.restoreAll(); syncBuiltinESMExports();
  }
});
