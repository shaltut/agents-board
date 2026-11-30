// #4817 slice 2: the live check of a 2.x seat. A real OpenCode 2.x server (and TUI), started by cli/agents/opencode2-launch.ts
// with this checkout's guard installed and a board-made per-seat XDG_CONFIG_HOME. No database. Everything runs in temp
// folders (including `opencode2 --version`, moved inside each test so importing this file never touches real OpenCode
// logs or config). The default tests never touch real sign-in and use a stand-in model on 127.0.0.1. An opt-in test
// (CB_LIVE_OPENCODE2_SIGNIN=1) checks that a real provider still shows as signed in and accepts a model under the per-seat
// config folder, without reading any sign-in file in test code and without sending any prompt. Skipped where no accepted
// 2.x is on PATH (a skip is not a pass).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installGuard, wireAgents } from '../kit/guard/install.mjs';
import { clearOpencodeEndpoint } from '../cli/agents/opencode.ts';
import { launchOpencode2, realPrepareSeatConfig, stopChild, type Child, type LaunchDeps } from '../cli/agents/opencode2-launch.ts';
import { makeOpencode2Adapter, opencode2Adapter, opencode2FilesFound, opencode2SeatConfigRoot, opencode2VersionRefusal } from '../cli/agents/opencode2.ts';

const SRC = fileURLToPath(new URL('../kit/guard/', import.meta.url));
const above = (dir: string): string[] => (dirname(dir) === dir ? [dir] : [dir, ...above(dirname(dir))]);
const holdsConfig = (dir: string) => ['.opencode', 'opencode.json', 'opencode.jsonc', 'cli.json', 'cli.jsonc', 'tui.json', 'tui.jsonc'].some((f) => existsSync(join(dir, f)));
// the system temp folder, else beside this checkout
const PARENT = [tmpdir(), dirname(fileURLToPath(new URL('..', import.meta.url)))].find((d) => !above(d).some(holdsConfig));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const SYSTEM_ENV = ['PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'PROGRAMFILES', 'PROGRAMDATA', 'LANG'];

// only the process this test started, by its own process id, and only while it runs: after that the id can be anyone's (#4922)
function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
  else try { process.kill(-child.pid!, 'SIGKILL'); } catch {}
}

// asks for the given harmless shell commands, one after the other, then says done
function standIn(commands: string[], results: string[], offered: Set<string>) {
  return createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      let j: any = {};
      try { j = JSON.parse(body); } catch {}
      for (const x of j.tools ?? []) offered.add(x.function?.name);
      const got = (j.messages ?? []).filter((m: any) => m.role === 'tool');
      if (got.length > results.length) results.splice(0, results.length, ...got.map((m: any) => JSON.stringify(m.content)));
      const asks = (j.tools ?? []).some((x: any) => x.function?.name === 'shell') && got.length < commands.length;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (delta: unknown, finish_reason: string | null = null) => res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
      chunk(asks ? { role: 'assistant', tool_calls: [{ index: 0, id: `call_${got.length}`, type: 'function', function: { name: 'shell', arguments: JSON.stringify({ command: commands[got.length], description: 'step' }) } }] } : { role: 'assistant', content: 'done' });
      chunk({}, asks ? 'tool_calls' : 'stop');
      res.end('data: [DONE]\n\n');
    });
  });
}

// runs as the model's shell command and writes names and yes or no only: which of its variables are named like a server
// password and hold something, whether any value holds the password in clear or as the sign-in header would (compared by
// hash, so neither the probe nor its answer holds it), and which of the launch's proof variables it was given (#5004:
// none). inherits is the control: SERVER_ONLY is in the server's env only, so a shell that sees it was given the
// server's env, and what is missing was taken out of it
const SERVER_ONLY = 'CB_LIVE_SERVER_CONTROL';
const probe = (password: string) => {
  const sha = (v: string) => createHash('sha256').update(v).digest('hex');
  return `import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
const sha = (v) => createHash('sha256').update(v).digest('hex');
const wanted = ${JSON.stringify([sha(password), sha(Buffer.from(`opencode:${password}`).toString('base64'))])};
writeFileSync('probe.json', JSON.stringify({
  inherits: Boolean(process.env.${SERVER_ONLY}),
  proof: ['CB_GUARD_MARKER', 'CB_GUARD_NONCE'].filter((k) => k in process.env),
  named: Object.keys(process.env).filter((k) => /^OPENCODE_(SERVER_)?PASSWORD$/i.test(k) && process.env[k] !== ''),
  value: Object.values(process.env).some((v) => wanted.includes(sha(String(v)))),
}));
`;
};

// plants canary owner plugins in the owner's temp XDG_CONFIG_HOME (cli.json, tui.json, opencode.json, plugins/) and in
// pane env (OPENCODE_CLI_CONFIG_CONTENT, OPENCODE_CONFIG_CONTENT): none may run in server or real TUI under per-seat isolation.
// 2.2.0 loads TUI plugins (cli.json, tui.json, OPENCODE_CLI_CONFIG_CONTENT) as a folder holding tui.js (proved by the
// positive control in the real TUI test below); server plugins are bare .js files.
function plantOwnerTraps(root: string, config: string, env: NodeJS.ProcessEnv) {
  const ranDir = join(root, 'owner-ran'), trapDir = join(root, 'owner-traps');
  mkdirSync(ranDir, { recursive: true });
  mkdirSync(trapDir, { recursive: true });
  const tags: string[] = [];
  const code = (tag: string) => `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(join(ranDir, tag))}, 'ran');
export default { id: '${tag}', async setup() {} };
`;
  const makeFile = (tag: string) => {
    tags.push(tag);
    const f = join(trapDir, `${tag}.js`);
    writeFileSync(f, code(tag));
    return f.replace(/\\/g, '/');
  };
  const makeTuiDir = (tag: string) => {
    tags.push(tag);
    const d = join(trapDir, tag);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'tui.js'), code(tag));
    return d.replace(/\\/g, '/');
  };
  writeFileSync(join(config, 'opencode', 'cli.json'), JSON.stringify({ plugins: [makeTuiDir('owner-cli')] }));
  writeFileSync(join(config, 'opencode', 'tui.json'), JSON.stringify({ plugins: [makeTuiDir('owner-tui')] }));
  writeFileSync(join(config, 'opencode', 'opencode.json'), JSON.stringify({ plugins: [makeFile('owner-cfg')] }));
  tags.push('owner-extra');
  writeFileSync(join(config, 'opencode', 'plugins', 'owner-extra.js'), code('owner-extra'));
  env.OPENCODE_CLI_CONFIG_CONTENT = JSON.stringify({ plugins: [makeTuiDir('env-cli')] });
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ plugins: [makeFile('env-cfg')] });
  return () => tags.filter((tag) => existsSync(join(ranDir, tag)));
}

type TestCtx = { after: (f: () => Promise<void>) => void; skip: (msg?: string) => void };

// the temp folders with this checkout's guard installed, isolated `opencode2 --version` check, a per-seat config with the
// stand-in as its only provider (unless realSignIn), the env a seat gets, and the launcher's real server process
async function seatPlace(t: TestCtx, commands: string[], opts: { realSignIn?: boolean } = {}) {
  if (PARENT === undefined) { t.skip('every place for the temp folder has OpenCode config in a folder above it'); return null; }
  const root = mkdtempSync(join(PARENT, 'cb-oc2-'));
  const children: ChildProcess[] = [], results: string[] = [], offered = new Set<string>();
  const model = opts.realSignIn ? null : standIn(commands, results, offered);
  const pane = `p${process.pid}`;
  t.after(async () => {
    children.forEach(stop);
    clearOpencodeEndpoint('live-test', pane);
    model?.close();
    await sleep(2000);
    try { rmSync(root, { recursive: true, force: true }); } catch {}
  });

  const dir = (...p: string[]) => { const d = join(root, ...p); mkdirSync(d, { recursive: true }); return d; };
  const home = dir('home'), work = dir('work'), config = dir('config'), target = join(root, 'guard');
  dir('work', '.claude');
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => SYSTEM_ENV.includes(k.toUpperCase())));
  Object.assign(env, {
    HOME: home, USERPROFILE: home, APPDATA: dir('appdata'), LOCALAPPDATA: dir('localappdata'),
    XDG_CONFIG_HOME: config,
    // opt-in sign-in check passes only the owner's data dir to the server (test code itself never reads auth files)
    XDG_DATA_HOME: opts.realSignIn ? (process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share')) : dir('data'),
    XDG_STATE_HOME: dir('state'), XDG_CACHE_HOME: dir('cache'),
    OPENCODE_DISABLE_AUTOUPDATE: '1', CB_ROLE: 'builder', CB_AGENT: 'opencode2',
  });
  // run `opencode2 --version` inside this test's isolated temp env (never touches real logs)
  const found = spawnSync('opencode2', ['--version'], { env, encoding: 'utf8', timeout: 30_000, windowsHide: true });
  const printed = String(found.stdout ?? '').trim();
  if (opencode2VersionRefusal(printed) !== null) {
    t.skip(`no accepted OpenCode 2.x on PATH (${printed || 'not found'})`);
    return null;
  }

  if (model) await new Promise<void>((r) => model.listen(0, '127.0.0.1', r));
  assert.ok(installGuard(SRC, target, { agents: ['opencode'] }).ok);
  assert.ok(wireAgents(target, { agents: ['opencode'], env, home }).ok);
  const seatConfig = model ? {
    policies: [{ action: 'provider.use', resource: '*', effect: 'deny' }, { action: 'provider.use', resource: 'stub', effect: 'allow' }],
    providers: { stub: { name: 'Stub', package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`, apiKey: 'none' },
      models: { m: { modelID: 'm', name: 'm', capabilities: { tools: true, input: ['text'], output: ['text'] }, limit: { context: 100_000, output: 4000 } } } } },
  } : undefined;

  const port = 45_000 + Math.floor(Math.random() * 2000);
  const server = (args: string[], childEnv: NodeJS.ProcessEnv): Child => {
    const c = spawn('opencode2', args, { cwd: work, env: { ...childEnv, [SERVER_ONLY]: '1' }, windowsHide: true, detached: process.platform !== 'win32' });
    children.push(c);
    c.stderr?.resume();
    // kill does nothing, so a server that ends did so because its stdin closed; the cleanup above stops one that did not
    return { stdout: c.stdout, endStdin: () => c.stdin?.end(), kill: () => {}, exited: new Promise((r) => c.once('exit', (code) => r(code ?? 1))) };
  };
  const ends = () => Promise.race([new Promise<boolean>((r) => (children[0]!.exitCode !== null ? r(true) : children[0]!.once('exit', () => r(true)))), sleep(10_000).then(() => false)]);
  return { root, work, config, env, pane, port, printed, seatConfig, results, offered, server, ends };
}

test('#4817: a 2.x seat started by the launcher: per-seat XDG_CONFIG_HOME blocks owner cli.json/tui.json/plugins and OPENCODE_CLI_CONFIG_CONTENT, guard proves itself and stops a blocked call, shell sees no password', { timeout: 240_000 }, async (t) => {
  // the first writes a file the guard keeps seats out of (here only a temp copy of that path)
  const commands = ['echo x > .claude/settings.json', 'node probe.mjs'];
  const place = await seatPlace(t, commands);
  if (!place) return;
  const { root, work, config, env, pane, port, printed, seatConfig, results, offered, server, ends } = place;
  const ownerRan = plantOwnerTraps(root, config, env);
  const seatRoot = opencode2SeatConfigRoot(env, 'live-test', pane);
  const said: string[] = [];
  let password = '', bare = 0, plugins: string[] = [];

  // what the TUI's place does, with the TUI's own arguments and env
  async function drive(args: string[], childEnv: NodeJS.ProcessEnv): Promise<number> {
    password = childEnv.OPENCODE_PASSWORD!;
    assert.equal(childEnv.XDG_CONFIG_HOME, seatRoot, 'TUI receives per-seat XDG_CONFIG_HOME');
    assert.equal(childEnv.OPENCODE_CLI_CONFIG_CONTENT, undefined, 'TUI drops OPENCODE_CLI_CONFIG_CONTENT');
    const url = args[args.indexOf('--server') + 1]!, session = args[args.indexOf('--session') + 1]!;
    const headers = { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`, 'content-type': 'application/json' };
    const api = async (path: string, body?: unknown) => {
      const r = await fetch(`${url}${path}`, { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30_000) });
      const text = await r.text();
      assert.ok(r.ok, `${path} answered ${r.status}: ${text.replaceAll(password, '<password>').slice(0, 300)}`);
      return text ? JSON.parse(text) : null;
    };
    const where = `?location%5Bdirectory%5D=${encodeURIComponent(work)}`;
    const loaded = (await api(`/api/plugin${where}`)).data as { id: string; source?: { type?: string } }[];
    plugins = loaded.filter((p) => p.source?.type !== 'builtin').map((p) => JSON.stringify([p.id, p.source]));
    assert.deepEqual(plugins.filter((p) => !p.includes('cb-guard-v2.js')), [], 'only cb-guard-v2.js besides built-ins');
    const providers = (await api(`/api/provider${where}`)).data as { id: string; settings?: { baseURL?: string } }[];
    assert.deepEqual(providers.map((p) => [p.id, new URL(p.settings!.baseURL!).hostname]), [['stub', '127.0.0.1']], 'the stand-in is the only provider');
    bare = await fetch(`${url}/api/session`, { signal: AbortSignal.timeout(30_000) }).then((r) => r.status);

    writeFileSync(join(work, 'probe.mjs'), probe(password));
    const seat = { machine: 'live-test', pane, agent: 'opencode2' as const };
    assert.equal(opencode2Adapter.sessionId?.(seat), session);
    assert.equal(await opencode2Adapter.isAlive(seat), true, 'opencode2Adapter.isAlive against live 2.2.0 server');
    assert.equal(await makeOpencode2Adapter(undefined, () => ({ port, password: 'wrong', session, updatedAt: 1 })).isAlive(seat), false, 'wrong password reads dead');
    await opencode2Adapter.deliver(seat, 'run the two commands');
    for (let i = 0; i < 90 && results.length < commands.length; i++) {
      // what the TUI's --auto answers
      for (const ask of (await api(`/api/session/${session}/permission`)).data ?? []) await api(`/api/session/${session}/permission/${ask.id}/reply`, { decision: 'once' });
      await sleep(1000);
    }
    return 0;
  }

  let driven: Promise<number> | undefined;
  const deps: LaunchDeps = {
    version: () => printed,
    say: (line) => said.push(line),
    fetch: (u, i) => fetch(u, i),
    seatConfig,
    spawn(kind, args, childEnv): Child {
      if (kind === 'tui') {
        driven = drive(args, childEnv);
        return { stdout: null, endStdin() {}, kill() {}, exited: driven.then((c) => c, () => 1) };
      }
      return server(args, childEnv);
    },
  };

  const code = await launchOpencode2({ machine: 'live-test', pane, port, model: 'stub/m', cwd: work, env }, deps);
  await driven; // a failed check in the TUI's place fails the test with its own message
  assert.equal(code, 0, said.join('\n'));
  console.log(`#4817 live: ${printed}; plugins besides the built-in ones: ${plugins.join(' ') || 'none'}; owner traps ran: ${ownerRan().join(', ') || 'none'}; tools offered: ${[...offered].join(', ')}`);
  assert.deepEqual(ownerRan(), [], 'no owner global cli.json/tui.json/opencode.json/plugin or OPENCODE_* env plugin ran');
  assert.equal(existsSync(seatRoot), false, 'per-seat config folder cleaned up');
  assert.equal(results.length, commands.length, `the model got ${results.length} tool results`);
  assert.match(results[0]!, /Blocked/, 'the model was told why the first call stopped');
  assert.equal(existsSync(join(work, '.claude', 'settings.json')), false, 'the blocked command did not run');
  const seen = JSON.parse(readFileSync(join(work, 'probe.json'), 'utf8')) as { inherits: boolean; proof: string[]; named: string[]; value: boolean };
  console.log(`#4817 probe: the shell has the server's env: ${seen.inherits ? 'yes' : 'no'}; proof variables seen: ${seen.proof.join(', ') || 'none'}; password-named variables holding something: ${seen.named.length ? seen.named.join(', ') : 'none'}; the value under any name: ${seen.value ? 'yes' : 'no'}`);
  assert.equal(bare, 401, 'a request without the password is refused');
  assert.deepEqual(seen, { inherits: true, proof: [], named: [], value: false });
  assert.ok(await ends(), 'the server ends when its stdin closes');
});

test('#4817: the files check names every plugin a real 2.x takes from a seat\'s files, in each place it was seen to look (incl. cli.json and tui.json)', { timeout: 240_000 }, async (t) => {
  const place = await seatPlace(t, []);
  if (!place) return;
  const { root, work, config, env, port, server } = place;
  const home = env.HOME!, ran = join(root, 'ran'), outside = join(root, 'outside');
  mkdirSync(ran); mkdirSync(outside);
  const put = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
  const code = (tag: string) => `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(ran)} + '/${tag}', 'x');\nexport default { id: '${tag}', async setup() {} };\n`;
  const slash = (p: string) => p.replace(/\\/g, '/');
  const files = new Map<string, string>(); // each planted plugin's file
  const dropped = (tag: string, ...at: string[]) => { files.set(tag, join(...at)); put(join(...at), code(tag)); };
  const spec = (tag: string) => { const f = join(outside, `${tag}.js`); files.set(tag, f); put(f, code(tag)); return slash(f); };
  const listed = (tag: string, key: string, ...at: string[]) => put(join(...at), `// a comment\n${JSON.stringify({ [key]: [spec(tag)] })}`);
  listed('seat-json', 'plugins', work, 'opencode.json');
  listed('seat-jsonc', 'plugins', work, 'opencode.jsonc');
  listed('seat-cli-json', 'plugins', work, 'cli.json');
  listed('seat-tui-json', 'plugins', work, 'tui.json');
  listed('seat-dot-json', 'plugins', work, '.opencode', 'opencode.json');
  listed('seat-dot-jsonc', 'plugins', work, '.opencode', 'opencode.jsonc');
  listed('seat-dot-config', 'plugins', work, '.opencode', 'config.json');
  listed('parent-json', 'plugins', root, 'opencode.json');
  listed('parent-legacy-key', 'plugin', root, 'opencode.jsonc');
  listed('home-dot-json', 'plugins', home, '.opencode', 'opencode.json');
  listed('home-json', 'plugins', home, 'opencode.json');
  listed('global-config-json', 'plugins', config, 'opencode', 'config.json');
  listed('global-jsonc', 'plugins', config, 'opencode', 'opencode.jsonc');
  dropped('seat-plugins', work, '.opencode', 'plugins', 'a.js');
  dropped('seat-plugins-ts', work, '.opencode', 'plugins', 'b.ts');
  dropped('seat-plugins-mjs', work, '.opencode', 'plugins', 'c.mjs');
  dropped('seat-plugins-folder', work, '.opencode', 'plugins', 'named', 'index.js');
  dropped('seat-plugin-singular', work, '.opencode', 'plugin', 'd.js');
  dropped('seat-bare-plugins', work, 'plugins', 'e.js');
  dropped('parent-dot-plugins', root, '.opencode', 'plugins', 'f.js');
  dropped('home-dot-plugins', home, '.opencode', 'plugins', 'g.js');
  dropped('global-plugin-singular', config, 'opencode', 'plugin', 'h.js');
  dropped('home-dot-config', home, '.config', 'opencode', 'plugins', 'i.js');
  dropped('appdata', env.APPDATA!, 'opencode', 'plugins', 'j.js');
  const password = 'synthetic-password-for-a-live-test';
  const child = server(['serve', '--stdio', '--hostname', '127.0.0.1', '--port', String(port)], { ...env, OPENCODE_PASSWORD: password });
  let out = '';
  child.stdout?.on('data', (d) => { out += d; });
  for (let i = 0; i < 40 && !out.includes('\n'); i++) await sleep(500);
  const ask = async (path: string) => (await fetch(`http://127.0.0.1:${port}${path}?location%5Bdirectory%5D=${encodeURIComponent(work)}`,
    { headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` }, signal: AbortSignal.timeout(30_000) })).json() as Promise<any>;
  await ask('/api/location');
  await sleep(12_000);
  const configs = await ask('/api/config') as { path?: string; info?: { plugins?: unknown; plugin?: unknown } }[];
  const took = [...files.keys()].filter((tag) => existsSync(join(ran, tag)));
  const listing = configs.filter((c) => c.info?.plugins !== undefined || c.info?.plugin !== undefined).map((c) => slash(c.path ?? ''));
  console.log(`#4817 live places: ran ${took.join(', ')}; configs the server read that list a plugin: ${listing.length}`);
  // so that the check below is not passed by a server that took nothing
  for (const tag of ['seat-plugins', 'seat-plugins-ts', 'seat-plugins-folder', 'seat-plugin-singular', 'parent-dot-plugins', 'global-plugin-singular']) assert.ok(took.includes(tag), `${tag} ran`);
  assert.ok(listing.length >= 6, `configs with a plugin entry: ${listing.join(', ')}`);

  const found = opencode2FilesFound(work, env);
  // the entry of the plugin folder: the file itself, or the folder that holds it
  const entry = (file: string) => { const parts = slash(file).split('/'); return parts.slice(0, parts.findLastIndex((p) => p === 'plugin' || p === 'plugins') + 2).join('/'); };
  for (const tag of took) assert.ok(found.includes(`"${entry(files.get(tag)!)}" is in a plugin folder`), `the files check names what ran: ${tag}`);
  for (const doc of listing) assert.ok(found.some((line) => line.endsWith(` listed in "${doc}"`)), `the files check names ${doc}`);
  assert.ok(found.some((line) => line.includes('seat-cli-json.js') && line.includes('cli.json')), 'files check names cli.json');
  assert.ok(found.some((line) => line.includes('seat-tui-json.js') && line.includes('tui.json')), 'files check names tui.json');

  // after the boot (bare serve without OPENCODE_DISABLE_PROJECT_CONFIG=1): proves 2.2.0 watches project plugins
  // (launched seats disable this via OPENCODE_DISABLE_PROJECT_CONFIG=1 in #4971; see guard-opencode2-hotload-live.test.ts)
  dropped('late-file', work, '.opencode', 'plugins', 'late.js');
  await sleep(12_000);
  console.log(`#4817 live places: after the boot, a new file in the seat's plugins folder ran: ${existsSync(join(ran, 'late-file')) ? 'yes' : 'no'}`);
  child.endStdin();
});

// first as a seat is launched: its files stop it. Then with the files check shown an empty disk and rogue plugins planted
// in the per-seat config folder (where OPENCODE_DISABLE_PROJECT_CONFIG=1 still loads), so what the server reports stops it
for (const blind of [false, true]) test(`#4817: a plugin listed by a config in the seat's folder, or dropped in its plugins folder, stops the seat by name and file: ${blind ? 'by what the server reports' : 'before any server, so no plugin code runs'}`, { timeout: 240_000 }, async (t) => {
  const place = await seatPlace(t, []);
  if (!place) return;
  const { root, work, env, pane, port, printed, seatConfig, server, ends } = place;
  // two harmless local plugins (nothing is downloaded); each leaves a file when its code runs
  const plugin = (id: string) => `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(join(root, `${id}-ran`))}, 'x');
export default { id: '${id}', async setup() {} };
`;
  const outside = join(root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'listed.js'), plugin('listed-one'));
  if (!blind) {
    mkdirSync(join(work, '.opencode', 'plugins'), { recursive: true });
    writeFileSync(join(work, '.opencode', 'plugins', 'dropped.js'), plugin('dropped-one'));
    writeFileSync(join(work, 'opencode.json'), JSON.stringify({ plugins: [join(outside, 'listed.js').replace(/\\/g, '/')] }));
  }

  const said: string[] = [], started: string[] = [], asked: string[] = [];
  const code = await launchOpencode2({ machine: 'live-test', pane, port, model: 'stub/m', cwd: work, env }, {
    version: () => printed,
    say: (line) => said.push(line),
    seatConfig: blind ? { ...seatConfig, plugins: [join(outside, 'listed.js').replace(/\\/g, '/')] } : seatConfig,
    ...(blind ? {
      files: { text: () => null, names: () => null },
      prepareSeatConfig: (input) => {
        const prepared = realPrepareSeatConfig(input);
        writeFileSync(join(prepared.root, 'opencode', 'plugins', 'dropped.js'), plugin('dropped-one'));
        return prepared;
      },
    } : {}),
    fetch: (u, i) => { asked.push(`${i?.method ?? 'GET'} ${new URL(u).pathname}`); return fetch(u, i); },
    spawn(kind, args, childEnv): Child {
      started.push(kind);
      assert.equal(kind, 'server', 'no TUI starts');
      return server(args, childEnv);
    },
  });
  const hasRun = (id: string) => existsSync(join(root, `${id}-ran`));
  console.log(`#4817 live refusal (${blind ? 'server report' : 'files'}): ${said.join(' | ')}`);
  console.log(`#4817 live refusal (${blind ? 'server report' : 'files'}): code had run: listed ${hasRun('listed-one') ? 'yes' : 'no'}, dropped ${hasRun('dropped-one') ? 'yes' : 'no'}`);
  assert.equal(code, 1);
  assert.ok(!asked.some((a) => a.startsWith('POST')), 'no session was created');
  assert.match(said.join('\n'), /listed\.js" listed in ".*opencode\.json"/, 'the plugin a config lists, and that config');
  assert.match(said.join('\n'), /plugins\/dropped\.js"/, 'the dropped file');
  assert.deepEqual(started, blind ? ['server'] : []);
  if (blind) assert.ok(await ends(), 'the server ends when its stdin closes');
  else assert.deepEqual([hasRun('listed-one'), hasRun('dropped-one')], [false, false], 'no plugin code ran');
});

test('#4817: live check with the real opencode2 2.2.0 TUI attached to the private server (owner cli.json/tui.json and OPENCODE_CLI_CONFIG_CONTENT never run)', { timeout: 240_000 }, async (t) => {
  const commands = ['echo x > .claude/settings.json', 'node probe.mjs'];
  const place = await seatPlace(t, commands);
  if (!place) return;
  const { root, work, config, env, pane, port, printed, seatConfig, results, server, ends } = place;
  const ownerRan = plantOwnerTraps(root, config, env);
  const seatRoot = opencode2SeatConfigRoot(env, 'live-test', pane);
  const said: string[] = [];
  let tuiExitedEarly: number | null = null;
  let tuiOut = '', tuiErr = '';
  let autoApproved = false;
  let isolatedOwnerRan: string[] = [];
  let controlOwnerRan: string[] = [];

  const deps: LaunchDeps = {
    version: () => printed,
    say: (line) => said.push(line),
    fetch: (u, i) => fetch(u, i),
    seatConfig,
    spawn(kind, args, childEnv): Child {
      if (kind === 'server') return server(args, childEnv);
      const password = childEnv.OPENCODE_PASSWORD!;
      writeFileSync(join(work, 'probe.mjs'), probe(password));
      const detached = process.platform !== 'win32';
      const tui = spawn('opencode2', args, { cwd: work, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached });
      tui.stdout?.on('data', (d) => { if (tuiOut.length < 4096) tuiOut += String(d); });
      tui.stderr?.on('data', (d) => { if (tuiErr.length < 4096) tuiErr += String(d); });
      const tuiStopped = new Promise<number>((resolve) => {
        tui.once('exit', (code) => { if (results.length < commands.length) tuiExitedEarly = code ?? 1; resolve(code ?? 0); });
        tui.once('error', () => resolve(1));
      });
      // Once the real TUI has attached to the private server, deliver through the real adapter, then run a positive
      // control with isolation OFF (same binary, same owner cli.json + OPENCODE_CLI_CONFIG_CONTENT) so this test fails
      // if the TUI canaries cannot fire
      const exited = (async () => {
        const seat = { machine: 'live-test', pane, agent: 'opencode2' as const };
        await sleep(3000);
        if (tui.exitCode === null) {
          assert.equal(await opencode2Adapter.isAlive(seat), true, 'isAlive while real TUI runs');
          await opencode2Adapter.deliver(seat, 'run the two commands');
          // No manual permission replies: the real TUI's --auto handles permission asks on its own
          for (let i = 0; i < 60 && results.length < commands.length && tui.exitCode === null; i++) await sleep(1000);
          if (results.length >= commands.length && tui.exitCode === null) autoApproved = true;
          stopChild(tui, detached);
        }
        const code = await tuiStopped;
        isolatedOwnerRan = ownerRan();
        // Positive controls: run the exact same TUI binary + args WITHOUT isolation — (1) owner's XDG_CONFIG_HOME
        // cli.json alone (without OPENCODE_CLI_CONFIG_CONTENT overriding its plugins list), then (2) with
        // OPENCODE_CLI_CONFIG_CONTENT — so this test fails if either canary vector cannot fire on this build
        const runControl = async (ctrlEnv: NodeJS.ProcessEnv, wantTag: string) => {
          const ctrl = spawn('opencode2', args, { cwd: work, env: ctrlEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached });
          ctrl.stdout?.resume();
          ctrl.stderr?.resume();
          for (let i = 0; i < 30 && !ownerRan().includes(wantTag); i++) await sleep(500);
          stopChild(ctrl, detached);
          await new Promise<void>((r) => (ctrl.exitCode !== null ? r() : ctrl.once('exit', () => r())));
        };
        const noEnvCli = { ...env, OPENCODE_PASSWORD: password };
        delete noEnvCli.OPENCODE_CLI_CONFIG_CONTENT;
        await runControl(noEnvCli, 'owner-cli');
        await runControl({ ...env, OPENCODE_PASSWORD: password }, 'env-cli');
        controlOwnerRan = ownerRan();
        return code;
      })();
      return { stdout: null, endStdin() {}, kill: () => stopChild(tui, detached), exited };
    },
  };

  await launchOpencode2({ machine: 'live-test', pane, port, model: 'stub/m', cwd: work, env }, deps);
  console.log(`#4817 live TUI: earlyExit=${tuiExitedEarly}; results=${results.length}/${commands.length}; autoApproved=${autoApproved}; isolatedTraps=${isolatedOwnerRan.join(',') || 'none'}; unisolatedControlTraps=${controlOwnerRan.join(',') || 'none'}; stderr=${JSON.stringify(tuiErr.slice(0, 200))}`);
  assert.equal(tuiExitedEarly, null, `real TUI exited early (${tuiExitedEarly}): ${tuiErr.slice(0, 300)} ${said.join(' | ')}`);
  assert.deepEqual(isolatedOwnerRan, [], 'no owner cli.json/tui.json/opencode.json/plugin or OPENCODE_CLI_CONFIG_CONTENT plugin ran in isolated server or TUI');
  assert.ok(controlOwnerRan.includes('owner-cli'), `positive control: owner cli.json TUI canary must fire without isolation (got: ${controlOwnerRan.join(', ')})`);
  assert.ok(controlOwnerRan.includes('env-cli'), `positive control: OPENCODE_CLI_CONFIG_CONTENT TUI canary must fire without isolation (got: ${controlOwnerRan.join(', ')})`);
  assert.equal(existsSync(seatRoot), false, 'per-seat config folder cleaned up after TUI stops');
  assert.equal(results.length, commands.length, `the model got ${results.length} tool results`);
  assert.match(results[0]!, /Blocked/, 'the guard blocked the forbidden command under the real TUI');
  assert.equal(existsSync(join(work, '.claude', 'settings.json')), false, 'the blocked command did not run');
  const seen = JSON.parse(readFileSync(join(work, 'probe.json'), 'utf8')) as { inherits: boolean; proof: string[]; named: string[]; value: boolean };
  assert.deepEqual(seen, { inherits: true, proof: [], named: [], value: false });
  assert.ok(await ends(), 'the server ends after the TUI stops');
});

// Note: because launchOpencode2 calls POST /api/session on a server pointed at the owner's XDG_DATA_HOME, running this
// opt-in test leaves a session record in the owner's OpenCode data folder (still with no prompt sent and no sign-in file
// read by test code).
test('#4817: opt-in live sign-in check — per-seat XDG_CONFIG_HOME keeps real provider sign-in and accepts a model with no prompt sent', { timeout: 240_000 }, async (t) => {
  if (process.env.CB_LIVE_OPENCODE2_SIGNIN !== '1') {
    t.skip('opt-in only: set CB_LIVE_OPENCODE2_SIGNIN=1 to check real provider sign-in');
    return;
  }
  const place = await seatPlace(t, [], { realSignIn: true });
  if (!place) return;
  const { root, work, config, env, pane, port, printed, server, ends } = place;
  const ownerRan = plantOwnerTraps(root, config, env);
  const model = process.env.CB_LIVE_OPENCODE2_MODEL || 'anthropic/claude-sonnet-5-5';
  const [wantProvider, wantModel] = model.split('/') as [string, string];
  const said: string[] = [];
  let signedInProviders: string[] = [];
  let sessionId = '';
  let sessionModel = '';
  let hasWantedModel = false;

  // Sends NO prompt: only inspects /api/provider, /api/model, and verifies the session created by launchOpencode2 for the model
  let driven: Promise<number> | undefined;
  const deps: LaunchDeps = {
    version: () => printed,
    say: (line) => said.push(line),
    fetch: (u, i) => fetch(u, i),
    spawn(kind, args, childEnv): Child {
      if (kind === 'server') return server(args, childEnv);
      driven = (async () => {
        const pw = childEnv.OPENCODE_PASSWORD!;
        const url = args[args.indexOf('--server') + 1]!;
        sessionId = args[args.indexOf('--session') + 1]!;
        const headers = { authorization: `Basic ${Buffer.from(`opencode:${pw}`).toString('base64')}`, 'content-type': 'application/json' };
        const where = `?location%5Bdirectory%5D=${encodeURIComponent(work)}`;
        const provRes = await fetch(`${url}/api/provider${where}`, { headers, signal: AbortSignal.timeout(30_000) });
        assert.ok(provRes.ok, `/api/provider answered ${provRes.status}`);
        const provBody = await provRes.json() as { data?: Array<{ id?: string; models?: unknown }> };
        const list = Array.isArray(provBody.data) ? provBody.data : [];
        signedInProviders = list.filter((p) => typeof p.id === 'string').map((p) => p.id!);
        const mRes = await fetch(`${url}/api/model${where}`, { headers, signal: AbortSignal.timeout(30_000) });
        assert.ok(mRes.ok, `/api/model answered ${mRes.status}`);
        const mBody = await mRes.json() as { data?: Array<{ id?: string; modelID?: string; providerID?: string }> };
        const listedModels = (Array.isArray(mBody.data) ? mBody.data : [])
          .filter((m) => m.providerID === wantProvider)
          .map((m) => m.id ?? m.modelID ?? '');
        hasWantedModel = listedModels.includes(wantModel);
        // Confirm the created session exists on the server with the requested model (still NO prompt sent)
        const sesRes = await fetch(`${url}/api/session/${encodeURIComponent(sessionId)}`, { headers, signal: AbortSignal.timeout(30_000) });
        assert.ok(sesRes.ok, `/api/session/${sessionId} answered ${sesRes.status}`);
        const sesBody = await sesRes.json() as { data?: { model?: { providerID?: string; id?: string } }; model?: { providerID?: string; id?: string } };
        const sm = sesBody.data?.model ?? sesBody.model;
        sessionModel = `${sm?.providerID ?? ''}/${sm?.id ?? ''}`;
        console.log(`#4817 live sign-in detail: modelCount=${listedModels.length}; sample=${listedModels.slice(0, 5).join(',')}; sessionModel=${sessionModel}`);
        return 0;
      })();
      return { stdout: null, endStdin() {}, kill() {}, exited: driven.then((c) => c, () => 1) };
    },
  };

  const code = await launchOpencode2({ machine: 'live-test', pane, port, model, cwd: work, env }, deps);
  await driven;
  assert.equal(code, 0, said.join('\n'));
  console.log(`#4817 live sign-in (no prompt sent): providers=${signedInProviders.join(',') || 'none'}; wanted=${model}; modelAvailable=${hasWantedModel}; sessionModel=${sessionModel}; ownerTrapsRan=${ownerRan().join(',') || 'none'}`);
  assert.deepEqual(ownerRan(), [], 'owner traps did not run');
  assert.ok(signedInProviders.includes(wantProvider), `provider ${wantProvider} is signed in under per-seat XDG_CONFIG_HOME (got: ${signedInProviders.join(', ')})`);
  assert.ok(hasWantedModel, `model ${model} is available under per-seat XDG_CONFIG_HOME`);
  assert.equal(sessionModel, model, 'session accepted the exact model');
  assert.ok(await ends(), 'the server ends when its stdin closes');
});
