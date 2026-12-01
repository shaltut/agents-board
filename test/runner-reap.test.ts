// PR352 review: real reap boundary and PowerShell algorithm, with every termination replaced by a fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { reap } from '../cli/runner-job.ts';

for (const scenario of ['reused', 'exited', 'timeout']) test(`#5230 review: ${scenario} root is never killed or incorrectly forgotten`, { skip: process.platform !== 'win32' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-reap-review-'));
  const file = join(dir, 'slot-1.pids'), kills = join(dir, 'kills');
  // Synthetic IDs only. Neither this test nor the fixture invokes a native termination command.
  const pid = 2147483601;
  writeFileSync(file, `${pid} node.exe\n`); writeFileSync(kills, '');
  const record = { index: 0, pid, mark: file.replace(/\.pids$/, '.nostart'), at: statSync(file).mtimeMs };
  const real = cp.execFile;
  t.mock.method(cp, 'execFile', (command: string, args: string[], options: any, done: Function) => {
    if (command === 'taskkill') {
      appendFileSync(kills, args[1]! + '\n'); // expose the old unsafe request; never run it
      setImmediate(() => done(null, '', '')); return {};
    }
    assert.equal(command, 'powershell.exe');
    if (scenario === 'timeout') {
      setImmediate(() => done(Object.assign(new Error('synthetic timeout'), { code: 'ETIMEDOUT' }), '', ''));
      return {};
    }
    const old = args.indexOf('-Command'), input = args.indexOf('-RecordsJson');
    const driver = [ '-NoProfile', '-NonInteractive', '-File', resolve('test/fixtures/reap-processes.ps1'),
      '-Scenario', scenario, '-RecordsJson', input < 0 ? JSON.stringify([record]) : args[input + 1]!,
      ...(old < 0 ? ['-ProductionScript', resolve('cli/runner-reap.ps1')] : ['-CommandText', args[old + 1]!]) ];
    return real(command, driver, { ...options, env: { ...process.env, CB_TEST_REAP_KILLS: kills } }, done as any);
  });
  syncBuiltinESMExports();
  try {
    const messages: string[] = [];
    assert.equal(await reap(dir, (line) => messages.push(line)), 0, 'no root was actually killed');
    assert.equal(readFileSync(kills, 'utf8'), '', 'a reused or exited process must never reach termination');
    assert.equal(existsSync(file), scenario === 'timeout', 'only a judged record can be removed');
    if (scenario === 'reused') assert.match(messages.join('\n'), /later|reused|different process/i);
  } finally {
    t.mock.restoreAll(); syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});
