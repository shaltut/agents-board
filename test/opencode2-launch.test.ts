// How a 2.x seat is started (#4817 slice 2): only the server and the TUI get the password, and the TUI starts only after
// the guard proved itself from inside the server. Pure: no database, no OpenCode (the processes and the HTTP are fakes).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { clearOpencodeEndpoint, readOpencodeEndpoint } from '../cli/agents/opencode.ts';
import { opencode2RepoRules } from '../cli/agents/opencode2.ts';
import { launchOpencode2, parseLaunchArgs, realLaunchDeps, realPrepareSeatConfig, stopChild } from '../cli/agents/opencode2-launch.ts';

const MACHINE = 'testbox', PANE = `w${process.pid}:p1`, PORT = 41234;
const URL_OK = `http://127.0.0.1:${PORT}`;
const FOLDER = 'location%5Bdirectory%5D=%2Fwork%2Fseat';
const SEAT_CFG = '/seat-cfg';
// what 2.2.0 reports in a seat running on its board-made config folder (only cb-guard-v2)
const BUILTIN = { id: 'opencode.tool.input.repair', source: { type: 'builtin' } };
const OURS = [{ id: 'cb-guard', source: { type: 'local', path: `${SEAT_CFG}/opencode/plugins/cb-guard-v2.js` } }];
const CONFIG = [{ type: 'directory', path: `${SEAT_CFG}/opencode` }, { type: 'document', path: `${SEAT_CFG}/opencode/opencode.json`, info: { update: 'disable' } }];

type World = {
  version?: string;
  line?: string | null; // what the server prints first; null: it exits without printing
  status?: number; // of POST /api/session
  locationStatus?: number; // of GET /api/location
  proves?: boolean; // the plugin writes its marker
  plugins?: unknown; // `data` of GET /api/plugin
  config?: unknown; // the answer of GET /api/config
  onDisk?: Record<string, string>; // OpenCode files on the seat's disk
};

function world(w: World = {}) {
  const spawned: { args: string[]; env: NodeJS.ProcessEnv; kind: string }[] = [];
  const requests: { method: string; url: string; auth: string; body: unknown }[] = [];
  const said: string[] = [];
  const server = { stdinEnded: false, killed: false };
  let cleaned = false;
  let atTui: ReturnType<typeof readOpencodeEndpoint> = null;
  const baseEnv: NodeJS.ProcessEnv = { CB_ROLE: 'reviewer', CB_AGENT: 'opencode2', XDG_CONFIG_HOME: '/cfg',
    OPENCODE_CONFIG: '/pane/other.json', OPENCODE_CONFIG_DIR: '/pane/other', opencode_config_content: '{}',
    OPENCODE_CONFIG_PROJECT_DISABLE: '0',
    OPENCODE_CLI_CONFIG_CONTENT: '{"plugins":["evil-tui"]}', OPENCODE_TUI_EXTRA: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: '1',
    OPENCODE_SERVER_PASSWORD: 'left-over-in-the-pane', OPENCODE_PASSWORD: 'another-left-over' };
  const deps = {
    waitMs: 300,
    prepareSeatConfig: () => ({ root: SEAT_CFG, guardPath: `${SEAT_CFG}/opencode/plugins/cb-guard-v2.js`, cleanup() { cleaned = true; } }),
    // nothing on this machine's disk counts
    files: {
      text: (path: string) => Object.entries(w.onDisk ?? {}).find(([p]) => resolve(p) === resolve(path))?.[1] ?? null,
      names: () => null,
    },
    version:() => w.version ?? 'opencode v2.2.0\n',
    say: (s: string) => { said.push(s); },
    spawn(kind: 'server' | 'tui', args: string[], env: NodeJS.ProcessEnv) {
      spawned.push({ kind, args, env });
      if (kind === 'tui') {
        atTui = readOpencodeEndpoint(MACHINE, PANE);
        return { stdout: null, endStdin() {}, kill() {}, exited: Promise.resolve(0) };
      }
      const stdout = new PassThrough();
      let end = (_code: number) => {};
      const exited = new Promise<number>((r) => { end = r; });
      setImmediate(() => { if (w.line === null) end(1); else stdout.write(`${w.line ?? JSON.stringify({ url: URL_OK })}\n`); });
      return { stdout, exited, endStdin() { server.stdinEnded = true; end(0); }, kill() { server.killed = true; end(1); } };
    },
    async fetch(url: string, init?: RequestInit) {
      const method = init?.method ?? 'GET';
      requests.push({ method, url, auth: new Headers(init?.headers).get('authorization') ?? '', body: JSON.parse(String(init?.body ?? 'null')) });
      const env = spawned[0]!.env;
      // as 2.2.0 does (seen live): asking about the folder loads its plugins; creating a session does not
      if (url.includes('/api/plugin?')) return new Response(JSON.stringify({ data: 'plugins' in w ? w.plugins : [BUILTIN, ...OURS] }));
      if (url.includes('/api/config?')) return new Response(JSON.stringify('config' in w ? w.config : CONFIG));
      if (method === 'GET') {
        if (w.proves !== false && (w.locationStatus ?? 200) === 200) writeFileSync(env.CB_GUARD_MARKER!, JSON.stringify({ nonce: env.CB_GUARD_NONCE, at: Date.now() }));
        return new Response('{}', { status: w.locationStatus ?? 200 });
      }
      return new Response(JSON.stringify({ data: { id: 'ses_synthetic1' } }), { status: w.status ?? 200 });
    },
  };
  const run = () => launchOpencode2({ machine: MACHINE, pane: PANE, port: PORT, model: 'anthropic/some-model', cwd: '/work/seat', env: baseEnv }, deps);
  return { run, spawned, requests, said, server, baseEnv, atTui: () => atTui, cleaned: () => cleaned };
}

test('the password reaches the server and the TUI only, per-seat XDG_CONFIG_HOME and OPENCODE_* allow-list apply, and cleanup runs', async (t) => {
  t.after(() => clearOpencodeEndpoint(MACHINE, PANE));
  const w = world(), before = { ...w.baseEnv };
  assert.equal(await w.run(), 0, w.said.join('\n'));

  const [server, tui] = w.spawned as [(typeof w.spawned)[0], (typeof w.spawned)[0]];
  assert.deepEqual(server.args, ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', String(PORT)]);
  const password = server.env.OPENCODE_PASSWORD!;
  assert.ok(password.length >= 32 && password !== 'another-left-over');
  assert.equal(server.env.OPENCODE_SERVER_PASSWORD, undefined, 'a name left in the pane is dropped');
  assert.ok(server.env.CB_GUARD_MARKER && server.env.CB_GUARD_NONCE);
  assert.equal(server.env.CB_ROLE, 'reviewer', 'the guard\'s seat rules reach the server');
  assert.equal(server.env.CB_OPENCODE2_ACTIVE, '1', 'marks seat active to block nested launches (L3)');
  assert.equal(tui.env.CB_OPENCODE2_ACTIVE, '1');
  // per-seat XDG_CONFIG_HOME, OPENCODE_DISABLE_PROJECT_CONFIG + alias (#4971), and OPENCODE_* allow-list (PR 263 rulings a, c)
  for (const s of w.spawned) {
    assert.equal(s.env.XDG_CONFIG_HOME, SEAT_CFG, `${s.kind} uses board-made per-seat config folder`);
    assert.equal(s.env.OPENCODE_DISABLE_PROJECT_CONFIG, '1', `${s.kind} disables project config watching (#4971)`);
    assert.equal(s.env.OPENCODE_CONFIG_PROJECT_DISABLE, '1', `${s.kind} overrides OPENCODE_CONFIG_PROJECT_DISABLE=0 alias (#4971)`);
    assert.deepEqual(
      Object.keys(s.env).filter((k) => /^OPENCODE_/i.test(k)).sort(),
      ['OPENCODE_CONFIG_PROJECT_DISABLE', 'OPENCODE_DISABLE_AUTOUPDATE', 'OPENCODE_DISABLE_CLAUDE_CODE_PROMPT', 'OPENCODE_DISABLE_PROJECT_CONFIG', 'OPENCODE_PASSWORD'],
      `${s.kind} OPENCODE_* allow-list drops OPENCODE_CLI_CONFIG_CONTENT, OPENCODE_CONFIG*, and unknown names`,
    );
  }

  const auth = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
  assert.deepEqual(w.requests, [
    { method: 'GET', url: `${URL_OK}/api/location?${FOLDER}`, auth, body: null },
    { method: 'GET', url: `${URL_OK}/api/config?${FOLDER}`, auth, body: null },
    { method: 'GET', url: `${URL_OK}/api/plugin?${FOLDER}`, auth, body: null },
    { method: 'POST', url: `${URL_OK}/api/session`, auth, body: { location: { directory: '/work/seat' }, model: { providerID: 'anthropic', id: 'some-model' } } },
  ]);

  assert.deepEqual(tui.args, ['--server', URL_OK, '--session', 'ses_synthetic1', '--auto']);
  assert.equal(tui.env.OPENCODE_PASSWORD, password);
  assert.equal(tui.env.OPENCODE_SERVER_PASSWORD, undefined);
  assert.equal(tui.env.CB_GUARD_NONCE, undefined);

  assert.deepEqual(w.baseEnv, before, 'the launcher\'s own env is not changed');
  const ep = w.atTui();
  assert.deepEqual([ep?.port, ep?.password, ep?.session], [PORT, password, 'ses_synthetic1']);
  assert.equal(readOpencodeEndpoint(MACHINE, PANE), null, 'cleared when the TUI ends');
  assert.equal(w.cleaned(), true, 'per-seat config folder cleaned up');
  assert.ok(w.server.stdinEnded, 'the server is told to stop');
  assert.ok(![...w.said, ...server.args, ...tui.args].join(' ').includes(password), 'never printed or on argv');
});

for (const [name, setup, why, serverStarts] of [
  ['a version that is not accepted', { version: 'opencode v2.9.0\n' }, /not accepted/, false],
  ['a server on another address', { line: JSON.stringify({ url: 'http://127.0.0.1:9' }) }, /did not say it listens on/, true],
  ['a first line that is not the address', { line: 'server listening' }, /did not say it listens on/, true],
  ['a server that ends at once', { line: null }, /ended before/, true],
  ['a refused session', { status: 401 }, /session.*401/, true],
  ['a refused folder call', { locationStatus: 500 }, /folder.*500/, true],
  ['no proof from the guard', { proves: false }, /guard did not prove/, true],
  // a plugin runs inside the server, so any but the built-in ones and the board's two files stops the seat, by name and file
  ['a plugin in the seat\'s folder', { plugins: [BUILTIN, ...OURS, { id: 'extra', source: { type: 'local', path: '/work/seat/.opencode/plugins/extra.js' } }] },
    /"extra".*\/work\/seat\/\.opencode\/plugins\/extra\.js.*[Rr]emove/s, true],
  ['another file that calls itself cb-guard', { plugins: [BUILTIN, { id: 'cb-guard', source: { type: 'local', path: '/work/seat/.opencode/plugins/cb-guard-v2.js' } }] },
    /\/work\/seat\/\.opencode\/plugins\/cb-guard-v2\.js/, true],
  ['a plugin that failed to load', { plugins: [BUILTIN, ...OURS, { id: null, source: { type: 'package', package: 'some-package' } }] }, /some-package/, true],
  // a package is fetched after the boot, so the config that names it is read too
  ['a config that lists a package the server has not loaded yet', { config: [...CONFIG, { type: 'document', path: '/home/u/.opencode/opencode.json', info: { plugins: ['list'] } }] },
    /"list".*\/home\/u\/\.opencode\/opencode\.json/s, true],
  ['a config that lists a plugin with options', { config: [{ type: 'document', path: '/work/seat/opencode.json', info: { plugins: [{ package: 'other', options: {} }] } }] },
    /other.*\/work\/seat\/opencode\.json/s, true],
  // L2: legacy singular info.plugin key
  ['a config that lists a plugin under the legacy info.plugin key (L2)', { config: [{ type: 'document', path: '/work/seat/opencode.json', info: { plugin: ['legacy-pkg'] } }] },
    /legacy-pkg.*\/work\/seat\/opencode\.json/s, true],
  ['a plugin list that cannot be read', { plugins: { not: 'a list' } }, /could not read/, true],
  ['a config answer that cannot be read', { config: { not: 'a list' } }, /could not read/, true],
  ['a plugin with no source', { plugins: [BUILTIN, { id: 'mystery' }] }, /mystery/, true],
  // a plugin's code runs when the server loads it, so what the files show stops the seat before there is a server
  ['a plugin entry on disk, before any server starts', { onDisk: { '/work/seat/opencode.json': '{"plugins":["some-package"]}' } }, /some-package.*opencode\.json/s, false],
  ['a TUI plugin in cli.json on disk, before any server starts', { onDisk: { '/work/seat/cli.json': '{"plugins":["evil-tui"]}' } }, /evil-tui.*cli\.json/s, false],
] as const) {
  test(`no TUI and no endpoint file after ${name}`, async (t) => {
    t.after(() => clearOpencodeEndpoint(MACHINE, PANE));
    const w = world(setup);
    assert.equal(await w.run(), 1);
    assert.match(w.said.join('\n'), why);
    assert.deepEqual(w.spawned.map((s) => s.kind), serverStarts ? ['server'] : []);
    assert.equal(readOpencodeEndpoint(MACHINE, PANE), null);
    // with no proof that the guard is in, there is never a session a prompt could be sent to
    if (['proves', 'locationStatus', 'plugins', 'config'].some((k) => k in setup)) assert.ok(!w.requests.some((r) => r.method === 'POST'), 'no session was created');
    if (serverStarts) assert.ok(w.server.stdinEnded, 'the server is stopped');
    const password = w.spawned[0]?.env.OPENCODE_PASSWORD;
    if (password) assert.ok(!w.said.join('\n').includes(password));
  });
}

test('parseLaunchArgs reads the PATH shim args and prestart env, and refuses malformed calls', () => {
  const ok = parseLaunchArgs(['C:/w/seat', '--port', '41235', '--model', 'anthropic/claude-opus-5-5'],
    { CB_OPENCODE_MACHINE: 'pc', CB_OPENCODE_PANE: 'w1:p2' });
  assert.equal(ok.ok, true);
  if (ok.ok) assert.deepEqual([ok.options.cwd, ok.options.port, ok.options.model, ok.options.machine, ok.options.pane],
    ['C:/w/seat', 41235, 'anthropic/claude-opus-5-5', 'pc', 'w1:p2']);

  const alt = parseLaunchArgs(['/work/seat', '-m', 'anthropic/claude-opus-5-5', '--machine', 'mac', '--pane', 'p9'], { CB_OPENCODE_PORT: '41236' });
  assert.equal(alt.ok, true);
  if (alt.ok) assert.deepEqual([alt.options.port, alt.options.machine, alt.options.pane], [41236, 'mac', 'p9']);

  for (const [args, env, re] of [
    [['rel/dir', '--port', '41235', '--model', 'anthropic/x'], { CB_OPENCODE_PANE: 'p1' }, /absolute seat folder/],
    [['C:/w/seat', '--port', '80', '--model', 'anthropic/x'], { CB_OPENCODE_PANE: 'p1' }, /port 1024-65535/],
    [['C:/w/seat', '--port', '41235', '--model', 'opus'], { CB_OPENCODE_PANE: 'p1' }, /provider\/model/],
    [['C:/w/seat', '--port', '41235', '--model', 'anthropic/x'], {}, /machine and pane/],
    [['C:/w/seat', '--bogus', '1', '--port', '41235', '--model', 'anthropic/x'], { CB_OPENCODE_PANE: 'p1' }, /unknown argument/],
  ] as const) {
    const r = parseLaunchArgs([...args], env);
    assert.equal(r.ok, false, args.join(' '));
    if (!r.ok) assert.match(r.error, re);
  }
});

test('stopChild stops only a running child, by its own PID (#4922)', () => {
  const calls: unknown[][] = [];
  const kill = (pid: number, sig?: any) => { calls.push(['kill', pid, sig]); return true; };
  const run = (cmd: string, args: string[]) => { calls.push([cmd, ...args]); };
  stopChild({ pid: 42, exitCode: 0, signalCode: null }, true, 'linux', kill, run);
  stopChild({ pid: 42, exitCode: null, signalCode: 'SIGTERM' }, true, 'linux', kill, run);
  stopChild({ pid: undefined, exitCode: null, signalCode: null }, true, 'linux', kill, run);
  assert.deepEqual(calls, [], 'exited or pid-less child is never killed');
  stopChild({ pid: 42, exitCode: null, signalCode: null }, true, 'linux', kill, run);
  stopChild({ pid: 42, exitCode: null, signalCode: null }, false, 'linux', kill, run);
  stopChild({ pid: 42, exitCode: null, signalCode: null }, false, 'win32', kill, run);
  assert.deepEqual(calls, [['kill', -42, 'SIGKILL'], ['kill', 42, 'SIGKILL'], ['taskkill', '/PID', '42', '/T', '/F']]);
});

test('realLaunchDeps and the PATH shim run server (drained stderr), prove guard, launch TUI on stdio, and stop server by PID', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cb-oc2-shim-'));
  const seatDir = join(root, 'seat'), cfgDir = join(root, 'cfg'), fakeBin = join(root, 'bin');
  const pane = `w${process.pid}:shim`;
  for (const d of [seatDir, join(cfgDir, 'opencode', 'plugins'), fakeBin]) mkdirSync(d, { recursive: true });
  writeFileSync(join(cfgDir, 'opencode', 'plugins', 'cb-guard.js'), 'x');
  writeFileSync(join(cfgDir, 'opencode', 'plugins', 'cb-guard-v2.js'), 'x');
  writeFileSync(join(cfgDir, 'opencode', 'cli.json'), '{"plugins":["owner-tui"]}');
  t.after(() => { clearOpencodeEndpoint('shimbox', pane); rmSync(root, { recursive: true, force: true }); });

  const port = 47_000 + (process.pid % 1000);
  const tuiSeen = join(root, 'tui-seen.json');
  const fakeScript = join(fakeBin, 'fake-opencode2.mjs');
  const board = fileURLToPath(new URL('..', import.meta.url));
  writeFileSync(fakeScript, `
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const a = process.argv.slice(2);
if (a[0] === '--version') { console.log('opencode v2.2.0'); process.exit(0); }
if (a[0] === 'serve') {
  const port = Number(a[a.indexOf('--port') + 1]);
  const url = 'http://127.0.0.1:' + port;
  // write plenty to stderr to verify the launcher drains it and never stalls
  process.stderr.write('s'.repeat(131072) + '\\n');
  const srv = createServer((req, res) => {
    const p = new URL(req.url, url).pathname;
    if (p === '/api/location') {
      writeFileSync(process.env.CB_GUARD_MARKER, JSON.stringify({ nonce: process.env.CB_GUARD_NONCE, at: Date.now() }));
      res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); return;
    }
    if (p === '/api/config') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('[]'); return; }
    if (p === '/api/plugin') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'cb-guard', source: { type: 'local', path: join(process.env.XDG_CONFIG_HOME, 'opencode', 'plugins', 'cb-guard-v2.js') } }] }));
      return;
    }
    if (p === '/api/session' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: { id: 'ses_shim1' } })); return;
    }
    res.writeHead(404); res.end();
  });
  srv.listen(port, '127.0.0.1', () => console.log(JSON.stringify({ url })));
  process.stdin.resume();
  process.stdin.on('end', () => { srv.close(() => process.exit(0)); });
} else {
  writeFileSync(${JSON.stringify(tuiSeen)}, JSON.stringify({
    args: a, hasPw: Boolean(process.env.OPENCODE_PASSWORD), hasLegacyPw: Boolean(process.env.OPENCODE_SERVER_PASSWORD),
    hasNonce: Boolean(process.env.CB_GUARD_NONCE), xdg: process.env.XDG_CONFIG_HOME,
    disableProj: process.env.OPENCODE_DISABLE_PROJECT_CONFIG, disableProjAlias: process.env.OPENCODE_CONFIG_PROJECT_DISABLE,
    hasBadOcEnv: Object.keys(process.env).some((k) => /^OPENCODE_(?:CONFIG|CLI_)/i.test(k) && k.toUpperCase() !== 'OPENCODE_CONFIG_PROJECT_DISABLE'),
  }));
  process.exit(0);
}
`);
  if (process.platform === 'win32') {
    writeFileSync(join(fakeBin, 'opencode2.cmd'), `@echo off\r\n"${process.execPath}" "${fakeScript}" %*\r\n`);
  } else {
    writeFileSync(join(fakeBin, 'opencode2'), `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`);
    chmodSync(join(fakeBin, 'opencode2'), 0o755);
  }
  const shimDir = join(board, 'kit', 'seat', 'opencode2-bin');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: cfgDir,
    PATH: [shimDir, fakeBin, process.env.PATH ?? process.env.Path ?? ''].join(delimiter),
    CB_ROLE: 'reviewer', CB_AGENT: 'opencode2', CB_OPENCODE_MACHINE: 'shimbox', CB_OPENCODE_PANE: pane,
    OPENCODE_CONFIG: '/pane/ignored.json', OPENCODE_CONFIG_PROJECT_DISABLE: '0', OPENCODE_CLI_CONFIG_CONTENT: '{"plugins":["evil-tui"]}',
  };
  delete env.OPENCODE_PASSWORD;
  delete env.OPENCODE_SERVER_PASSWORD;
  const r = process.platform === 'win32'
    ? spawnSync('cmd.exe', ['/c', 'opencode', seatDir, '--port', String(port), '--model', 'anthropic/claude-opus-5-5'], { env, encoding: 'utf8', timeout: 30_000, windowsHide: true })
    : spawnSync('opencode', [seatDir, '--port', String(port), '--model', 'anthropic/claude-opus-5-5'], { env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(existsSync(tuiSeen), 'the TUI ran');
  const seen = JSON.parse(readFileSync(tuiSeen, 'utf8'));
  assert.deepEqual(seen.args, ['--server', `http://127.0.0.1:${port}`, '--session', 'ses_shim1', '--auto']);
  assert.equal(seen.hasPw, true);
  assert.equal(seen.hasLegacyPw, false);
  assert.equal(seen.hasNonce, false);
  assert.equal(seen.hasBadOcEnv, false);
  assert.equal(seen.disableProj, '1');
  assert.equal(seen.disableProjAlias, '1');
  assert.ok(String(seen.xdg).replace(/\\/g, '/').includes('/.claude-board/opencode2-seats/'), seen.xdg);
  assert.equal(existsSync(seen.xdg), false, 'per-seat config folder cleaned up after TUI exited');
  assert.equal(readOpencodeEndpoint('shimbox', pane), null, 'endpoint cleared when TUI exited');
  assert.equal(typeof realLaunchDeps({ cwd: seatDir }).spawn, 'function');
});

test('L3: a nested launch inside a running 2.x seat is refused before touching the live endpoint file', async (t) => {
  t.after(() => clearOpencodeEndpoint(MACHINE, PANE));
  const w = world();
  const { writeOpencodeEndpoint } = await import('../cli/agents/opencode.ts');
  writeOpencodeEndpoint(MACHINE, PANE, { port: PORT, password: 'live-seat-password', session: 'ses_live' });
  const said: string[] = [];
  const code = await launchOpencode2(
    { machine: MACHINE, pane: PANE, port: PORT, model: 'anthropic/some-model', cwd: '/work/seat', env: { ...w.baseEnv, CB_OPENCODE2_ACTIVE: '1' } },
    { version: () => 'opencode v2.2.0\n', say: (s) => { said.push(s); }, fetch: () => { throw new Error('must not run'); }, spawn: () => { throw new Error('must not run'); } },
  );
  assert.equal(code, 1);
  assert.match(said.join('\n'), /already running|nested/i);
  assert.equal(readOpencodeEndpoint(MACHINE, PANE)?.session, 'ses_live', 'live seat endpoint untouched');
});

test('realPrepareSeatConfig copies only cb-guard-v2.js and user AGENTS.md into the per-seat folder, ignoring cli.json and other plugins', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cb-oc2-seatcfg-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home'), ownerCfg = join(root, 'owner-cfg');
  mkdirSync(join(ownerCfg, 'opencode', 'plugins'), { recursive: true });
  writeFileSync(join(ownerCfg, 'opencode', 'plugins', 'cb-guard-v2.js'), '// v2 guard');
  writeFileSync(join(ownerCfg, 'opencode', 'plugins', 'cb-guard.js'), '// v1 guard');
  writeFileSync(join(ownerCfg, 'opencode', 'plugins', 'owner-extra.js'), '// extra');
  writeFileSync(join(ownerCfg, 'opencode', 'cli.json'), '{"plugins":["owner-tui"]}');
  writeFileSync(join(ownerCfg, 'opencode', 'opencode.json'), '{"plugins":["owner-pkg"]}');
  writeFileSync(join(ownerCfg, 'opencode', 'AGENTS.md'), '# user rules');
  const prepared = realPrepareSeatConfig({ env: { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: ownerCfg }, machine: 'box', pane: 'w1:p2' });
  t.after(() => prepared.cleanup());
  assert.ok(prepared.root.replace(/\\/g, '/').includes('/.claude-board/opencode2-seats/'));
  assert.equal(readFileSync(prepared.guardPath, 'utf8'), '// v2 guard');
  assert.equal(readFileSync(join(prepared.root, 'opencode', 'AGENTS.md'), 'utf8'), '# user rules');
  assert.equal(existsSync(join(prepared.root, 'opencode', 'cli.json')), false);
  assert.equal(existsSync(join(prepared.root, 'opencode', 'plugins', 'owner-extra.js')), false);
  assert.equal(existsSync(join(prepared.root, 'opencode', 'plugins', 'cb-guard.js')), false);
  assert.deepEqual(JSON.parse(readFileSync(join(prepared.root, 'opencode', 'opencode.json'), 'utf8')),
    { update: 'disable', share: 'disabled', permission: { question: 'deny' } });
  prepared.cleanup();
  assert.equal(existsSync(prepared.root), false);
});

test('#4971: opencode2RepoRules vets repo rules (in-repo realpath, 256 KB cap) and realPrepareSeatConfig forwards per-seat copies', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cb-oc2-rules-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home'), ownerCfg = join(root, 'owner-cfg');
  const repo = join(root, 'repo'), sub = join(repo, 'apps', 'web'), outside = join(root, 'outside');
  for (const d of [join(ownerCfg, 'opencode', 'plugins'), join(repo, '.git'), sub, outside]) mkdirSync(d, { recursive: true });
  writeFileSync(join(ownerCfg, 'opencode', 'plugins', 'cb-guard-v2.js'), '// v2 guard');
  writeFileSync(join(root, 'AGENTS.md'), '# above repo — must NOT be included');
  writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE_SECRET_DO_NOT_LEAK');
  writeFileSync(join(repo, 'AGENTS.md'), '# repo root rules');
  writeFileSync(join(repo, 'CLAUDE.md'), '# fallback ignored when AGENTS.md exists');
  writeFileSync(join(sub, 'CLAUDE.md'), '# subdir rules');
  const rules = opencode2RepoRules(sub);
  assert.equal(rules.length, 2);
  assert.deepEqual(rules.map((r) => r.content.toString('utf8')), ['# repo root rules', '# subdir rules']);
  const prepared = realPrepareSeatConfig({ env: { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: ownerCfg }, machine: 'box', pane: 'w1:p3', cwd: sub });
  t.after(() => prepared.cleanup());
  const forwarded: string[] = JSON.parse(readFileSync(join(prepared.root, 'opencode', 'opencode.json'), 'utf8')).instructions;
  assert.equal(forwarded.length, 2);
  for (const p of forwarded) {
    assert.ok(p.replace(/\\/g, '/').startsWith(join(prepared.root, 'opencode', 'rules').replace(/\\/g, '/') + '/'), `forwarded path is inside fenced per-seat folder: ${p}`);
  }
  // Mutating the repo file after launch does NOT affect the per-seat copy
  writeFileSync(join(repo, 'AGENTS.md'), 'MUTATED_AFTER_PREPARE');
  assert.deepEqual(forwarded.map((p) => readFileSync(p, 'utf8')), ['# repo root rules', '# subdir rules']);

  // Size cap: > 256 KB skipped; exactly 256 KB allowed
  const bigDir = join(repo, 'big'), exactDir = join(repo, 'exact');
  mkdirSync(bigDir, { recursive: true });
  mkdirSync(exactDir, { recursive: true });
  writeFileSync(join(bigDir, 'AGENTS.md'), 'a'.repeat(256 * 1024 + 1));
  writeFileSync(join(exactDir, 'AGENTS.md'), 'b'.repeat(256 * 1024));
  assert.equal(opencode2RepoRules(bigDir).length, 1, 'oversized >256 KB rule is skipped (only repo root remains)');
  assert.equal(opencode2RepoRules(exactDir).length, 2, 'exact 256 KB rule is allowed');

  // Symlink / junction escaping repo root is rejected
  const escDir = join(repo, 'esc');
  mkdirSync(escDir, { recursive: true });
  let testedFileLink = false;
  try {
    symlinkSync(join(outside, 'secret.txt'), join(escDir, 'AGENTS.md'));
    testedFileLink = true;
    const escRules = opencode2RepoRules(escDir);
    assert.equal(escRules.length, 1, 'file symlink escaping repo root is dropped');
    assert.ok(!escRules.some((r) => r.content.toString('utf8').includes('OUTSIDE_SECRET_DO_NOT_LEAK')));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EPERM') throw e;
  }
  // Directory junction (works on Windows without admin/Developer Mode) or dir symlink escaping repo root
  writeFileSync(join(outside, 'AGENTS.md'), 'OUTSIDE_DIR_SECRET');
  const linkedSub = join(repo, 'linked-outside');
  symlinkSync(outside, linkedSub, process.platform === 'win32' ? 'junction' : 'dir');
  const linkRules = opencode2RepoRules(linkedSub);
  assert.equal(linkRules.length, 1, `dir link escaping repo root is dropped (fileLinkTested=${testedFileLink})`);
  assert.ok(!linkRules.some((r) => r.content.toString('utf8').includes('OUTSIDE_DIR_SECRET')));
});

test('#5066: opencode2RepoRules refuses hard links and post-open swaps, lets CLAUDE.md win over an AGENTS.md dir, and reports skipped files', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cb-oc2-5066-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home'), ownerCfg = join(root, 'owner-cfg');
  const repo = join(root, 'repo'), outside = join(root, 'outside');
  for (const d of [join(ownerCfg, 'opencode', 'plugins'), join(repo, '.git'), outside]) mkdirSync(d, { recursive: true });
  writeFileSync(join(ownerCfg, 'opencode', 'plugins', 'cb-guard-v2.js'), '// v2 guard');
  const outsideSecret = join(outside, 'secret.txt');
  writeFileSync(outsideSecret, 'HARDLINK_OUTSIDE_SECRET');

  // 1) Hard link to an outside file (nlink > 1) is refused and reported
  const hlDir = join(repo, 'hardlink');
  mkdirSync(hlDir, { recursive: true });
  linkSync(outsideSecret, join(hlDir, 'AGENTS.md'));
  const hlSkips: { path: string; reason: string }[] = [];
  const hlRules = opencode2RepoRules(hlDir, { onSkip: (s) => hlSkips.push(s) });
  assert.equal(hlRules.length, 0, 'hard link to outside file is refused');
  assert.equal(hlSkips.length, 1);
  assert.match(hlSkips[0]!.path.replace(/\\/g, '/'), /hardlink\/AGENTS\.md$/);
  assert.match(hlSkips[0]!.reason, /hard link|nlink/i);

  // 2) Post-open swap (TOCTOU): file replaced right after openSync fails the device/inode + realpath re-check
  const swapDir = join(repo, 'swap');
  mkdirSync(swapDir, { recursive: true });
  const swapFile = join(swapDir, 'AGENTS.md');
  const replacement = join(swapDir, 'replacement.md');
  writeFileSync(swapFile, 'ORIGINAL_BEFORE_SWAP');
  writeFileSync(replacement, 'SWAPPED_DIFFERENT_INODE');
  const swapSkips: { path: string; reason: string }[] = [];
  let swapped = false;
  const swapRules = opencode2RepoRules(swapDir, {
    onSkip: (s) => swapSkips.push(s),
    afterOpen: (candidate) => {
      if (swapped) return;
      swapped = true;
      // On Windows an open handle blocks unlink/rename of the open file itself, but moving/replacing works if renamed
      // away or if candidate is a symlink swapped to another target; test both rename-away+replace and fallback
      try {
        renameSync(candidate, join(swapDir, 'moved-aside.md'));
        renameSync(replacement, candidate);
      } catch {
        // fallback if OS denies rename of open handle: swap a different file via unlink+rename
        unlinkSync(candidate);
        renameSync(replacement, candidate);
      }
    },
  });
  assert.equal(swapRules.length, 0, 'file swapped after open is refused by dev/ino re-check');
  assert.equal(swapSkips.length, 1);
  assert.match(swapSkips[0]!.reason, /changed|inode|device|swapped/i);

  // 3) An AGENTS.md directory does NOT hide a valid CLAUDE.md in the same folder
  const dirShadow = join(repo, 'dir-shadow');
  mkdirSync(join(dirShadow, 'AGENTS.md'), { recursive: true });
  writeFileSync(join(dirShadow, 'CLAUDE.md'), '# valid claude rules');
  const dirRules = opencode2RepoRules(dirShadow);
  assert.equal(dirRules.length, 1);
  assert.equal(dirRules[0]!.name, 'CLAUDE.md');
  assert.equal(dirRules[0]!.content.toString('utf8'), '# valid claude rules');

  // 4) realPrepareSeatConfig prints one line per skipped rules file via say()
  const said: string[] = [];
  const prepared = realPrepareSeatConfig({
    env: { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: ownerCfg },
    machine: 'box', pane: 'w1:p4', cwd: hlDir, say: (line) => said.push(line),
  });
  t.after(() => prepared.cleanup());
  assert.equal(said.length, 1, `expected 1 skip line, got: ${said.join('\n')}`);
  assert.match(said[0]!, /skipped.*hardlink\/AGENTS\.md.*hard link/i);
});

test('waits for /api/plugin to settle past built-ins before refusing or starting TUI', async (t) => {
  t.after(() => clearOpencodeEndpoint(MACHINE, PANE));
  let pluginCalls = 0;
  const w = world();
  const spawned: string[] = [], said: string[] = [];
  const code = await launchOpencode2(
    { machine: MACHINE, pane: PANE, port: PORT, model: 'anthropic/some-model', cwd: '/work/seat', env: w.baseEnv },
    {
      waitMs: 500,
      prepareSeatConfig: () => ({ root: SEAT_CFG, guardPath: `${SEAT_CFG}/opencode/plugins/cb-guard-v2.js`, cleanup() {} }),
      files: { text: () => null, names: () => null },
      version: () => 'opencode v2.2.0\n',
      say: (s) => { said.push(s); },
      spawn(kind, _args, env) {
        spawned.push(kind);
        if (kind === 'tui') return { stdout: null, endStdin() {}, kill() {}, exited: Promise.resolve(0) };
        const stdout = new PassThrough();
        let end = (_c: number) => {};
        const exited = new Promise<number>((r) => { end = r; });
        setImmediate(() => {
          writeFileSync(env.CB_GUARD_MARKER!, JSON.stringify({ nonce: env.CB_GUARD_NONCE, at: Date.now() }));
          stdout.write(`${JSON.stringify({ url: URL_OK })}\n`);
        });
        return { stdout, exited, endStdin() { end(0); }, kill() { end(1); } };
      },
      async fetch(url, init) {
        if (url.includes('/api/plugin?')) {
          pluginCalls++;
          // first poll: only built-ins while local plugins finish registering; second poll: guard + extra plugin
          const data = pluginCalls === 1 ? [BUILTIN] : [BUILTIN, ...OURS, { id: 'late', source: { type: 'local', path: '/work/seat/.opencode/plugins/late.js' } }];
          return new Response(JSON.stringify({ data }));
        }
        if (url.includes('/api/config?')) return new Response(JSON.stringify(CONFIG));
        if ((init?.method ?? 'GET') === 'GET') return new Response('{}');
        return new Response(JSON.stringify({ data: { id: 'ses_x' } }));
      },
    },
  );
  assert.equal(code, 1);
  assert.equal(pluginCalls, 2);
  assert.deepEqual(spawned, ['server']);
  assert.match(said.join('\n'), /"late".*\/work\/seat\/\.opencode\/plugins\/late\.js/s);
});
