// PR352 review: real reap boundary and PowerShell algorithm, with every termination replaced by a fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { reap } from '../cli/runner-job.ts';

for (const scenario of ['reused', 'exited', 'timeout', 'children', 'multiple', 'unreadable',
  'service-later', 'service-older', 'service-missing', 'service-cim']) test(`#5230 review: ${scenario} root is never killed or incorrectly forgotten`, { skip: process.platform !== 'win32' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-reap-review-'));
  const file = join(dir, 'slot-1.pids'), kills = join(dir, 'kills');
  // Synthetic IDs only. Neither this test nor the fixture invokes a native termination command.
  const pid = 2147483601;
  writeFileSync(file, `${pid} node.exe\n` + (scenario === 'multiple' ? `${pid + 1} node.exe\n` : '')); writeFileSync(kills, '');
  const record = { index: 0, pid, mark: file.replace(/\.pids$/, '.nostart'), at: statSync(file).mtimeMs };
  const records = scenario === 'multiple' ? [record, { ...record, index: 1, pid: pid + 1 }] : [record];
  const driverErrors: string[] = [];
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
    const source = args[args.indexOf('-Command') + 1]!;
    const mock = readFileSync(resolve('test/fixtures/reap-processes.ps1'), 'utf8');
    const driver = ['-NoProfile', '-NonInteractive', '-Command',
      `& {\n${mock}\n} -Scenario '${scenario}' -RecordsBase64 '${Buffer.from(JSON.stringify(records)).toString('base64')}' -CommandBase64 '${Buffer.from(source).toString('base64')}'`];
    return real(command, driver, { ...options, env: { ...process.env, CB_TEST_REAP_KILLS: kills } }, (error, out, err) => {
      if (error) driverErrors.push(/FullyQualifiedErrorId\s*:\s*([^\r\n]+)/.exec(String(err))?.[1] ?? String(error.code));
      done(error, out, err);
    });
  });
  syncBuiltinESMExports();
  try {
    const messages: string[] = [];
    const count = await reap(dir, (line) => messages.push(line));
    assert.deepEqual(driverErrors, [], 'the no-kill fixture must run successfully');
    assert.equal(count, ['children', 'multiple'].includes(scenario) ? 1 : 0, 'only a live, matching root is counted');
    assert.deepEqual(readFileSync(kills, 'utf8').trim().split(/\r?\n/).filter(Boolean),
      scenario === 'children' ? [String(pid + 1), String(pid)] : scenario === 'multiple' ? [String(pid)] : [],
      'only a matching child born after its parent and the retained root may reach termination');
    assert.equal(existsSync(file), ['timeout', 'unreadable', 'service-older', 'service-missing', 'service-cim'].includes(scenario), 'only a judged record can be removed');
    if (scenario === 'reused' || scenario === 'service-later') assert.match(messages.join('\n'), /later|reused|different process/i);
  } finally {
    t.mock.restoreAll(); syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});
