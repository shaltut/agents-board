// #4584: opt-in browser check, deliberately not *.test.ts (pnpm test must not need a browser).
// Build the UI first, then run with an own CB_TEST_DB and --test-concurrency=1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const db = process.env.CB_TEST_DB ?? `claude_board_test_render_${process.pid}`;
export const CHECKOUT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export type CheckOpts = {
  root?: string;
  script?: string;
  db?: string;
};

function resolveReceipt(root: string, file: string): string {
  const receiptPath = resolve(root, file);
  const renderRoot = resolve(root, 'artifacts', 'render');
  const rel = relative(renderRoot, dirname(receiptPath));
  assert.ok(rel && !rel.startsWith('..') && !isAbsolute(rel), `receipt path must stay inside artifacts/render: ${file}`);
  return receiptPath;
}

export async function checkBoardRender(opts: CheckOpts = {}) {
  const root = opts.root ?? CHECKOUT;
  const script = opts.script ?? 'test/render-board.ts';
  const targetDb = opts.db ?? db;
  const { stdout, stderr } = await run(process.execPath, [script, '--db', targetDb, '--fixture', 'board'], {
    cwd: root, env: { ...process.env, CB_TEST_DB: 'not_a_test_database', CB_RENDER_FIXTURE: 'wrong' },
    timeout: 150_000, maxBuffer: 1024 * 1024,
  });
  assert.equal(stderr, '');
  const { receipt: file } = JSON.parse(stdout.trim().split('\n').at(-1)!);
  const receiptPath = resolveReceipt(root, file);
  try {
    const receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
    const { stdout: head } = await run('git', ['rev-parse', 'HEAD'], { cwd: root });
    assert.equal(receipt.sha, head.trim());
    assert.equal(typeof receipt.dirty, 'boolean');
    assert.equal(receipt.fixture, 'board');
    assert.ok(['msedge', 'chrome'].includes(receipt.browser.channel));
    assert.ok(receipt.browser.version);
    assert.match(receipt.database.name, /^claude_board_test/);
    assert.equal(receipt.database.name, targetDb, 'flags take precedence over the child environment');
    assert.equal(receipt.database.host, '127.0.0.1');
    assert.deepEqual(receipt.captures.map((c: any) => c.width), [375, 768, 1440]);
    for (const capture of receipt.captures) {
      assert.equal(capture.height, 900);
      assert.equal(capture.deviceScaleFactor, 1);
      assert.equal(capture.theme, 'light', 'the actual DOM theme agrees with the fixture');
      const png = await readFile(resolve(root, capture.png));
      assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      assert.equal(png.readUInt32BE(16), capture.width);
      assert.equal(png.readUInt32BE(20), capture.height);
      assert.ok(png.length > 5000, 'a rendered page, not a blank pixel');
      assert.deepEqual(capture.errors, []);
      assert.ok(capture.ready, 'the actual fixture Board loaded');
    }
  } finally { await rm(dirname(receiptPath), { recursive: true, force: true }); }
}

export async function checkOverlapRender(opts: CheckOpts = {}) {
  const root = opts.root ?? CHECKOUT;
  const script = opts.script ?? 'test/render-board.ts';
  const targetDb = opts.db ?? db;
  const { stdout } = await run(process.execPath, [script, '--', '--db', targetDb, '--fixture', 'overlap'], {
    cwd: root, env: process.env, timeout: 150_000,
  });
  const { receipt: file } = JSON.parse(stdout.trim().split('\n').at(-1)!);
  const receiptPath = resolveReceipt(root, file);
  try {
    const receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
    assert.equal(receipt.fixture, 'overlap');
    assert.deepEqual(receipt.captures[0].findings, ['Project settings overlaps the project name']);
    assert.deepEqual(receipt.captures.slice(1).map((c: any) => c.findings), [[], []]);
    for (const c of receipt.captures) assert.ok((await readFile(resolve(root, c.png))).length > 5000);
  } finally { await rm(dirname(receiptPath), { recursive: true, force: true }); }
}

if (import.meta.main) {
  test('the fixture render produces three real viewport PNGs and a source receipt', { timeout: 180_000 }, () => checkBoardRender());
  test('the known overlap fixture records the mobile gear collision beside three actual images', { timeout: 180_000 }, () => checkOverlapRender());
}
