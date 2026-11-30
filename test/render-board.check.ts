// #4584: opt-in browser check, deliberately not *.test.ts (pnpm test must not need a browser).
// Build the UI first, then run with an own CB_TEST_DB and --test-concurrency=1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const db = process.env.CB_TEST_DB ?? `claude_board_test_render_${process.pid}`;

test('the fixture render produces three real viewport PNGs and a source receipt', { timeout: 180_000 }, async () => {
  const { stdout, stderr } = await run(process.execPath, ['test/render-board.ts', '--db', db, '--fixture', 'board'], {
    cwd: resolve(import.meta.dirname, '..'), env: { ...process.env, CB_TEST_DB: 'not_a_test_database', CB_RENDER_FIXTURE: 'wrong' },
    timeout: 150_000, maxBuffer: 1024 * 1024,
  });
  assert.equal(stderr, '');
  const { receipt: file } = JSON.parse(stdout.trim().split('\n').at(-1)!);
  const receipt = JSON.parse(await readFile(file, 'utf8'));
  try {
    const { stdout: head } = await run('git', ['rev-parse', 'HEAD']);
    assert.equal(receipt.sha, head.trim());
    assert.equal(typeof receipt.dirty, 'boolean');
    assert.equal(receipt.fixture, 'board');
    assert.ok(['msedge', 'chrome'].includes(receipt.browser.channel));
    assert.ok(receipt.browser.version);
    assert.match(receipt.database.name, /^claude_board_test/);
    assert.equal(receipt.database.name, db, 'flags take precedence over the child environment');
    assert.equal(receipt.database.host, '127.0.0.1');
    assert.deepEqual(receipt.captures.map((c: any) => c.width), [375, 768, 1440]);
    for (const capture of receipt.captures) {
      assert.equal(capture.height, 900);
      assert.equal(capture.deviceScaleFactor, 1);
      assert.equal(capture.theme, 'light', 'the actual DOM theme agrees with the fixture');
      const png = await readFile(capture.png);
      assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      assert.equal(png.readUInt32BE(16), capture.width);
      assert.equal(png.readUInt32BE(20), capture.height);
      assert.ok(png.length > 5000, 'a rendered page, not a blank pixel');
      assert.deepEqual(capture.errors, []);
      assert.ok(capture.ready, 'the actual fixture Board loaded');
    }
  } finally { await rm(dirname(file), { recursive: true, force: true }); }
});

test('the known overlap fixture records the mobile gear collision beside three actual images', { timeout: 180_000 }, async () => {
  const { stdout } = await run(process.execPath, ['test/render-board.ts', '--', '--db', db, '--fixture', 'overlap'], {
    cwd: resolve(import.meta.dirname, '..'), env: process.env, timeout: 150_000,
  });
  const { receipt: file } = JSON.parse(stdout.trim().split('\n').at(-1)!);
  const receipt = JSON.parse(await readFile(file, 'utf8'));
  try {
    assert.equal(receipt.fixture, 'overlap');
    assert.deepEqual(receipt.captures[0].findings, ['Project settings overlaps the project name']);
    assert.deepEqual(receipt.captures.slice(1).map((c: any) => c.findings), [[], []]);
    for (const c of receipt.captures) assert.ok((await readFile(c.png)).length > 5000);
  } finally { await rm(dirname(file), { recursive: true, force: true }); }
});
