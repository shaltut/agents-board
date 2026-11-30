// #5168: the fault reader returns ordinary fault rows OR a daily-cap row. Keep this test's field accesses type-safe.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('#5168: relay-pi.test.ts has no TypeScript diagnostics', { timeout: 60_000 }, () => {
  const compiler = join(dirname(fileURLToPath(import.meta.resolve('typescript/package.json'))), 'bin', 'tsc');
  const r = spawnSync(process.execPath, [compiler, '--noEmit', '--pretty', 'false', '--allowJs', '--allowImportingTsExtensions',
    '--module', 'nodenext', '--target', 'esnext', '--types', 'node', '--skipLibCheck', 'test/relay-pi.test.ts'],
    { encoding: 'utf8', timeout: 45_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  assert.equal(r.error, undefined);
  const output = String(r.stdout) + String(r.stderr);
  assert.ok(r.status === 0 || /error TS\d+/.test(output), output);
  assert.ok(!/error TS(?:5023|5083|6053|18003|5112)\b/.test(output), output);
  // Dependencies are outside this focused test's scope; assert every diagnostic on the file the review identified.
  const own = output.split(/\r?\n/).filter((line) => /test[\\/]relay-pi\.test\.ts(?:\(|:)/.test(line));
  assert.deepEqual(own, [], own.join('\n'));
});
