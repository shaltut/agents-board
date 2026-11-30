// #4584: opt-in real-page render. Never started by pnpm test or through server/start.ts (pollers).
import { chromium, type BrowserContext } from 'playwright-core';
import { serve } from '@hono/node-server';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';

const ROOT = join(import.meta.dirname, '..');
const PROJECT = 'render-fixture';
const NAME = 'Synthetic project with a deliberately long name for narrow screens';
const TITLE = 'Prepare synthetic review fixture';
const WIDTHS = [375, 768, 1440];
const USAGE = 'pnpm render -- --db claude_board_test_<seat>_render [--fixture board|overlap]';

/** Flags are preferred; the environment is only a fallback for existing test invocations. */
export function renderSettings(args: string[], env: Record<string, string | undefined> = process.env) {
  let values;
  try {
    ({ values } = parseArgs({ args: args[0] === '--' ? args.slice(1) : args, strict: true, allowPositionals: false,
      options: { db: { type: 'string' }, fixture: { type: 'string' }, help: { type: 'boolean' } } }));
  } catch { throw new Error(`Usage: ${USAGE}`); }
  if (values.help) return null;
  const db = values.db ?? env.CB_TEST_DB;
  if (!/^claude_board_test\w+$/.test(db ?? ''))
    throw new Error(`Use --db claude_board_test_<seat>_render (or CB_TEST_DB). Never use a live/default database. Usage: ${USAGE}`);
  const fixture = values.fixture ?? env.CB_RENDER_FIXTURE ?? 'board';
  if (!['board', 'overlap'].includes(fixture)) throw new Error(`--fixture must be board or overlap. Usage: ${USAGE}`);
  return { db: db!, fixture };
}

type Launch = (profile: string, options: NonNullable<Parameters<typeof chromium.launchPersistentContext>[1]>) => Promise<BrowserContext>;
/** Installed branded channels only: playwright-core never installs a browser here. A separate profile per attempt. */
export async function installedBrowser(profile: string, env: Record<string, string>, launch: Launch = chromium.launchPersistentContext.bind(chromium)) {
  for (const channel of ['msedge', 'chrome']) {
    try {
      const context = await launch(join(profile, channel), { channel, headless: true, chromiumSandbox: true,
        viewport: { width: WIDTHS[0]!, height: 900 }, deviceScaleFactor: 1, colorScheme: 'light', reducedMotion: 'reduce',
        locale: 'en-US', timezoneId: 'UTC', serviceWorkers: 'block', env, timeout: 15_000 });
      return { context, channel };
    } catch {} // try the other installed channel, without a download or a shared user profile
  }
  throw new Error('Could not launch installed Microsoft Edge or Chrome. Ask the owner to install or repair one, then rerun pnpm render. No browser was downloaded.');
}

async function renderBoard({ db, fixture }: NonNullable<ReturnType<typeof renderSettings>>) {
  // Flags were validated before any browser, pool, setup or SQL. Select the test DB before importing helpers/server.
  process.env.CB_TEST_DB = db;
  if (!existsSync(join(ROOT, 'web/dist/index.html'))) throw new Error('Build this checkout first with pnpm -s build, then run pnpm render.');
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  const status = () => execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd: ROOT, encoding: 'utf8' });
  const before = status();
  let artifacts = await realpath(ROOT);
  // Do not follow artifact links outside the review workspace, including during profile cleanup.
  for (const part of ['artifacts', 'render']) {
    artifacts = join(artifacts, part);
    const st = await lstat(artifacts).catch((e) => { if (e.code !== 'ENOENT') throw e; return null; });
    if (st?.isSymbolicLink() || (st && !st.isDirectory())) throw new Error('Use a real artifacts/render directory inside this worktree, not a link or file.');
    await mkdir(artifacts, { recursive: true });
  }
  const out = await mkdtemp(join(artifacts, `${fixture}-${sha.slice(0, 12)}-`));
  const profile = join(out, 'browser-profile');
  let context: BrowserContext | undefined, server: Server | undefined, seed: any, pool: any;
  try {
    // playwright-core has no browser installer. Preserve the browser sandbox and use installed channels only.
    const env: Record<string, string> = {};
    for (const k of ['SystemRoot', 'WINDIR', 'PATH', 'TEMP', 'TMP', 'LANG', 'CB_ROLE', 'CB_AGENT', 'CB_PROTECTED_BRANCHES', 'CB_ALLOW_ASK'])
      if (process.env[k] !== undefined) env[k] = process.env[k]!;
    const selected = await installedBrowser(profile, env);
    context = selected.context;
    const channel = selected.channel;

    const { freshDb, TEST_URL } = await import('./helpers.ts');
    const want = new URL(TEST_URL);
    assert.equal(want.hostname, '127.0.0.1', 'render DB must be loopback');
    assert.equal(want.pathname.slice(1), process.env.CB_TEST_DB, 'render DB must be the explicitly named test DB');
    seed = await freshDb();
    await seed`select cb.ensure_project(${PROJECT})`;
    await seed`update cb.projects set name = ${NAME} where slug = ${PROJECT}`;
    for (const [title, status] of [[TITLE, 'backlog'], ['Check the fixture at three widths', 'next'], ['Inspect the page images', 'in_progress']])
      await seed`select cb.task_add(project => ${PROJECT}, title => ${title}, status => ${status}, actor => 'render-fixture')`;
    const { app } = await import('../server/main.ts');
    ({ sql: pool } = await import('../server/db.ts'));
    assert.deepEqual([String(pool.options.host[0]), String(pool.options.port[0]), pool.options.database],
      [want.hostname, want.port, want.pathname.slice(1)], 'the render server pool must be the test DB before serving');

    // Synthetic live stream, without LISTEN connections or a poller. All page data still comes from the real app/DB.
    server = serve({ hostname: '127.0.0.1', port: 0, fetch: (req) => {
      if (req.method !== 'GET') return new Response('Fixture render is read only', { status: 405 });
      if (new URL(req.url).pathname === '/api/stream') return new Response(new ReadableStream({ start(c) {
        c.enqueue(new TextEncoder().encode(': fixture live stream\n\n'));
      } }), { headers: { 'content-type': 'text/event-stream' } });
      return app.fetch(req);
    } }) as Server;
    if (!server.listening) await new Promise<void>((ok) => server!.once('listening', ok));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await context.route('**/*', async (route) => {
      if (new URL(route.request().url()).origin !== origin) return route.abort('blockedbyclient');
      return route.continue();
    });
    await context.routeWebSocket('**/*', (socket) => socket.close());
    await context.addInitScript(() => { if (location.protocol === 'http:') localStorage.setItem('cb-theme', 'light'); });
    const captures = [];
    for (const width of WIDTHS) {
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${origin}/#/board?p=${PROJECT}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await page.getByText(TITLE, { exact: true }).waitFor();
      await page.getByRole('region', { name: 'Backlog', exact: true }).waitFor();
      await page.evaluate(() => document.fonts.ready);
      await page.addStyleTag({ content: '*,*::before,*::after { animation: none !important; transition: none !important; caret-color: transparent !important; }' });
      if (fixture === 'overlap') {
        // Deliberately broken, synthetic training case. Never changes the product CSS or its default render.
        await page.addStyleTag({ content: '@media(max-width:480px){a[aria-label^="Settings of "]{display:grid!important;position:fixed!important;left:90px!important;top:10px!important;z-index:1000!important;background:red!important}}' });
      }
      const switcher = await page.getByRole('button', { name: NAME, exact: true }).boundingBox();
      const gear = await page.getByRole('link', { name: `Settings of ${NAME}`, exact: true, includeHidden: true }).boundingBox();
      const findings: string[] = [];
      if (switcher && gear && Math.min(switcher.x + switcher.width, gear.x + gear.width) > Math.max(switcher.x, gear.x)
        && Math.min(switcher.y + switcher.height, gear.y + gear.height) > Math.max(switcher.y, gear.y))
        findings.push('Project settings overlaps the project name');
      const png = relative(ROOT, join(out, `board-${width}.png`)).replaceAll('\\', '/');
      await page.screenshot({ path: join(ROOT, png), animations: 'disabled' });
      const theme = await page.evaluate(() => document.documentElement.classList.contains('dark') ? 'dark' : 'light');
      captures.push({ width, height: 900, deviceScaleFactor: 1, theme, route: `/#/board?p=${PROJECT}`,
        ready: true, png, errors, findings, switcher, gear });
      await page.close();
    }
    const receipt = relative(ROOT, join(out, 'receipt.json')).replaceAll('\\', '/');
    if (execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim() !== sha || status() !== before)
      throw new Error('The checkout changed during rendering. Build the intended head and render again.');
    await writeFile(join(ROOT, receipt), JSON.stringify({ sha, dirty: before !== '', fixture, capturedAt: new Date().toISOString(),
      browser: { channel, version: context.browser()!.version() },
      database: { host: want.hostname, port: Number(want.port), name: want.pathname.slice(1) }, captures }, null, 2) + '\n');
    if (captures.some((c) => c.errors.length)) throw new Error(`Page errors occurred. Inspect ${receipt} and its PNGs; do not give a GO.`);
    return receipt;
  } finally {
    // Every owned resource is closed even if another cleanup step fails.
    const closing = await Promise.allSettled([
      context?.close(),
      server ? new Promise<void>((ok) => { server!.closeAllConnections(); server!.close(() => ok()); }) : undefined,
      pool?.end({ timeout: 5 }), seed?.end({ timeout: 5 }),
    ]);
    await rm(profile, { recursive: true, force: true });
    if (closing.some((c) => c.status === 'rejected')) throw new Error('Render cleanup failed. Check owned browser/server children before removing this worktree.');
  }
}

if (import.meta.main) {
  try {
    const settings = renderSettings(process.argv.slice(2));
    if (!settings) console.log(`Usage: ${USAGE}`);
    else console.log(JSON.stringify({ receipt: await renderBoard(settings) }));
  }
  catch (e: any) { console.error(e?.message ?? 'Render failed; check the build, named test DB and installed browser.'); process.exitCode = 1; }
}
