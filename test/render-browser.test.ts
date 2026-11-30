// Browser selection can be checked without starting a browser; the real render check is opt-in.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { installedBrowser, renderSettings } from './render-board.ts';

const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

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
    await assert.rejects(promisify(execFile)(process.execPath, [join(import.meta.dirname, 'render-board.ts')], {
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

test('#5072: render-board.check resolves receipt, PNGs, cleanup and git HEAD against the checkout root when run from another folder and git repo', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cb-render-5072-'));
  dirs.push(root);
  const foreignRepo = join(root, 'foreign-repo');
  mkdirSync(foreignRepo);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: foreignRepo, encoding: 'utf8' });
  git('init');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  writeFileSync(join(foreignRepo, 'f.txt'), 'foreign\n');
  git('add', '.');
  git('commit', '-m', 'foreign init');

  const checkout = resolve(import.meta.dirname, '..');
  const checkoutHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: checkout, encoding: 'utf8' }).trim();
  const foreignHead = git('rev-parse', 'HEAD').trim();
  assert.notEqual(foreignHead, checkoutHead, 'foreign repo must have a different HEAD than the checkout');

  // Fake renderer script that writes valid PNGs and receipt.json inside process.cwd()/artifacts/render (the checkout)
  const fakeRenderer = join(root, 'fake-renderer.mjs');
  const markerLog = join(root, 'dirs.txt');
  writeFileSync(fakeRenderer, [
    "import { execFileSync } from 'node:child_process';",
    "import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';",
    "import { join, relative } from 'node:path';",
    'const args = process.argv.slice(2);',
    "const db = args[args.indexOf('--db') + 1];",
    "const fixture = args[args.indexOf('--fixture') + 1];",
    'const root = process.cwd();',
    "const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();",
    "const base = join(root, 'artifacts', 'render');",
    'mkdirSync(base, { recursive: true });',
    'const out = mkdtempSync(join(base, `${fixture}-5072-`));',
    `appendFileSync(${JSON.stringify(markerLog)}, out + '\\n');`,
    'const makePng = (w, h) => {',
    '  const buf = Buffer.alloc(5120);',
    "  Buffer.from('89504e470d0a1a0a', 'hex').copy(buf, 0);",
    '  buf.writeUInt32BE(w, 16); buf.writeUInt32BE(h, 20);',
    '  return buf;',
    '};',
    'const widths = [375, 768, 1440];',
    'const captures = widths.map((width, i) => {',
    "  const png = relative(root, join(out, `board-${width}.png`)).replaceAll('\\\\', '/');",
    '  writeFileSync(join(root, png), makePng(width, 900));',
    "  const findings = fixture === 'overlap' && i === 0 ? ['Project settings overlaps the project name'] : [];",
    "  return { width, height: 900, deviceScaleFactor: 1, theme: 'light', ready: true, png, errors: [], findings };",
    '});',
    "const receipt = relative(root, join(out, 'receipt.json')).replaceAll('\\\\', '/');",
    "writeFileSync(join(root, receipt), JSON.stringify({ sha, dirty: false, fixture, browser: { channel: 'chrome', version: '1.0' }, database: { host: '127.0.0.1', port: 5434, name: db }, captures }));",
    'console.log(JSON.stringify({ receipt }));',
  ].join('\n'));

  // Run checkBoardRender and checkOverlapRender from foreignRepo (not checkout!) with default root = CHECKOUT
  const checkUrl = pathToFileURL(join(checkout, 'test', 'render-board.check.ts')).href;
  const runner = join(root, 'run-from-foreign.mjs');
  writeFileSync(runner, [
    `import { checkBoardRender, checkOverlapRender } from ${JSON.stringify(checkUrl)};`,
    `await checkBoardRender({ script: ${JSON.stringify(fakeRenderer)}, db: 'claude_board_test_5072' });`,
    `await checkOverlapRender({ script: ${JSON.stringify(fakeRenderer)}, db: 'claude_board_test_5072' });`,
  ].join('\n'));

  const { stderr } = await promisify(execFile)(process.execPath, [runner], { cwd: foreignRepo, timeout: 30_000 });
  assert.equal(stderr, '');
  assert.equal(existsSync(join(foreignRepo, 'artifacts')), false, 'must not create or read artifacts in caller cwd');

  const created = (await import('node:fs')).readFileSync(markerLog, 'utf8').trim().split(/\r?\n/);
  assert.equal(created.length, 2, 'both board and overlap renders ran');
  for (const dir of created) {
    assert.equal(existsSync(dir), false, `finally block must clean up ${dir} inside checkout root`);
  }
});
