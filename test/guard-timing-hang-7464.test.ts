// #7464: each timing row runs in a child worker (runTimingRow). It took its row on stdin, and on the MacBook one worker stood in its
// blocking read of stdin for 7 minutes while the parent waited in spawnSync with no timeout, until the job was cancelled. The row
// now goes in a temp file the worker is given by path (removed afterwards), and a worker that does not end is killed after a
// timeout and named: a red row, never a pass and never a lost hour. Pure: no database, no guard rule.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTimingRow, type TimingRow } from './guard-timing.ts';

const dir = mkdtempSync(join(tmpdir(), 'cb-7464-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const ROW: TimingRow = { kind: 'shell', name: 'a row that hangs', full: 'ls', quarter: 'ls', base: 1000 };

test('#7464: a timing worker that never ends is killed after the timeout and named as a failure', () => {
  // review #2233: the fixture "hangs" for 10 s, then ends with 0: far past the 1.5 s timeout, yet finite, so a runTimingRow without
  // the timeout fails this row in 10 s (as a pass the assertion refuses) instead of stranding the runner (spawnSync cannot be interrupted)
  const worker = join(dir, 'hang.mjs');
  writeFileSync(worker, 'setTimeout(() => process.exit(0), 10_000);\n');
  const from = Date.now();
  assert.throws(() => runTimingRow(ROW, { worker, timeoutMs: 1500 }), (e: any) => {
    assert.match(String(e?.message), /a row that hangs: the timing worker did not end within 1500 ms/);
    return true;
  });
  assert.ok(Date.now() - from < 8_000, `killed at the timeout, not at the fixture's own end: ${Date.now() - from} ms`);
});

test('#7464: the worker gets its row from a file named by its argument, and the file is gone afterwards', () => {
  const seen = join(dir, 'seen.json');
  const worker = join(dir, 'echo.mjs');
  writeFileSync(worker, `import { readFileSync, writeFileSync } from 'node:fs';
const path = process.argv[2];
writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ path, row: JSON.parse(readFileSync(path, 'utf8')) }));
`);
  runTimingRow(ROW, { worker, timeoutMs: 30_000 });
  const got = JSON.parse(readFileSync(seen, 'utf8'));
  assert.deepEqual(got.row, ROW);
  assert.equal(existsSync(got.path), false, 'the row file is removed');
});

test('#7464: a worker that fails is still a failure, with its row named', () => {
  const worker = join(dir, 'fail.mjs');
  writeFileSync(worker, 'process.exit(3);\n');
  assert.throws(() => runTimingRow(ROW, { worker, timeoutMs: 30_000 }), /a row that hangs timing child exited with 3/);
});
