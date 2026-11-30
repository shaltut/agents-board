// Browser selection can be checked without starting a browser; the real render check is opt-in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { installedBrowser, renderSettings } from './render-board.ts';

test('explicit render flags override environment fallbacks, including pnpm separator forwarding', () => {
  assert.deepEqual(renderSettings(['--', '--db', 'claude_board_test_flags', '--fixture', 'overlap'], {
    CB_TEST_DB: 'claude_board_test_environment', CB_RENDER_FIXTURE: 'board',
  }), { db: 'claude_board_test_flags', fixture: 'overlap' });
  assert.deepEqual(renderSettings([], { CB_TEST_DB: 'claude_board_test_environment' }), {
    db: 'claude_board_test_environment', fixture: 'board',
  });
});

test('render falls back from an unavailable Edge to installed Chrome, with the browser sandbox retained', async () => {
  const channels: string[] = [];
  const context = {};
  const selected = await installedBrowser('unused-profile', {}, async (_profile: string, options: any) => {
    channels.push(options.channel);
    assert.equal(options.chromiumSandbox, true);
    if (options.channel === 'msedge') throw new Error('not installed');
    return context as any;
  });
  assert.deepEqual(channels, ['msedge', 'chrome']);
  assert.equal(selected.channel, 'chrome');
  assert.equal(selected.context, context);
});

test('if neither installed browser launches, the failure names the owner action and never offers a download', async () => {
  const channels: string[] = [];
  await assert.rejects(installedBrowser('unused-profile', {}, async (_profile, options) => {
    channels.push(options.channel!);
    throw new Error('not installed');
  }), /Ask the owner to install or repair one.*No browser was downloaded/);
  assert.deepEqual(channels, ['msedge', 'chrome']);
});

test('the entry point refuses a default or non-test database before browser or SQL startup', async () => {
  for (const db of [undefined, 'claude_board_test', 'not_a_test_database']) {
    await assert.rejects(promisify(execFile)(process.execPath, ['test/render-board.ts'], {
      env: { ...process.env, CB_TEST_DB: db }, timeout: 10_000,
    }), /Use --db claude_board_test_<seat>_render/);
  }
});

test('render flags reject unsafe DBs, unexpected settings and invalid fixtures before startup; help needs no DB', () => {
  assert.throws(() => renderSettings(['--db', 'not_a_test_database']), /Never use a live\/default database/);
  assert.throws(() => renderSettings(['--db', 'claude_board_test']), /Never use a live\/default database/);
  assert.throws(() => renderSettings(['--db', 'claude_board_test_flags', '--fixture', 'unknown']), /--fixture must be/);
  assert.throws(() => renderSettings(['--browser', 'arbitrary']), /Usage:/);
  assert.equal(renderSettings(['--help'], {}), null);
});
