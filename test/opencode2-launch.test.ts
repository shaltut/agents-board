// How a 2.x seat is started (#4817 slice 2): only the server and the TUI get the password, and the TUI starts only after
// the guard proved itself from inside the server. Pure: no database, no OpenCode (the processes and the HTTP are fakes).
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { clearOpencodeEndpoint, readOpencodeEndpoint } from '../cli/agents/opencode.ts';
import { launchOpencode2 } from '../cli/agents/opencode2-launch.ts';

const MACHINE = 'testbox', PANE = `w${process.pid}:p1`, PORT = 41234;
const URL_OK = `http://127.0.0.1:${PORT}`;
const FOLDER = 'location%5Bdirectory%5D=%2Fwork%2Fseat';
// what 2.2.0 reports in a seat with only the board's guard installed (shapes seen live)
const BUILTIN = { id: 'opencode.tool.input.repair', source: { type: 'builtin' } };
const OURS = [{ id: 'cb-guard', source: { type: 'local', path: '/cfg/opencode/plugins/cb-guard-v2.js' } },
  { id: null, source: { type: 'local', path: '/cfg/opencode/plugins/cb-guard.js' } }]; // the 1.x file, which 2.x lists and cannot load
const CONFIG = [{ type: 'directory', path: '/cfg/opencode' }, { type: 'document', path: '/cfg/opencode/opencode.json', info: { $schema: 'x' } }];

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
  let atTui: ReturnType<typeof readOpencodeEndpoint> = null;
  const baseEnv: NodeJS.ProcessEnv = { CB_ROLE: 'reviewer', CB_AGENT: 'opencode2', XDG_CONFIG_HOME: '/cfg',
    OPENCODE_CONFIG: '/pane/other.json', OPENCODE_CONFIG_DIR: '/pane/other', opencode_config_content: '{}',OPENCODE_SERVER_PASSWORD: 'left-over-in-the-pane', OPENCODE_PASSWORD: 'another-left-over' };
  const deps = {
    waitMs: 300,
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
  return { run, spawned, requests, said, server, baseEnv, atTui: () => atTui };
}

test('the password reaches the server and the TUI only, and the endpoint file lasts as long as the TUI', async (t) => {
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
  // 2.2.0 takes plugins through each of these (seen live), so neither process gets the pane's
  for (const s of w.spawned) assert.deepEqual(Object.keys(s.env).filter((k) => /^OPENCODE_CONFIG/i.test(k)), [], s.kind);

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
  ['a plugin list that cannot be read', { plugins: { not: 'a list' } }, /could not read/, true],
  ['a config answer that cannot be read', { config: { not: 'a list' } }, /could not read/, true],
  ['a plugin with no source', { plugins: [BUILTIN, { id: 'mystery' }] }, /mystery/, true],
  // a plugin's code runs when the server loads it, so what the files show stops the seat before there is a server
  ['a plugin entry on disk, before any server starts', { onDisk: { '/work/seat/opencode.json': '{"plugins":["some-package"]}' } }, /some-package.*opencode\.json/s, false],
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
