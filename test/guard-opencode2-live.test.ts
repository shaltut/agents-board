// #4817 slice 2: the live check of a 2.x seat. A real OpenCode 2.x server, started by cli/agents/opencode2-launch.ts with
// this checkout's guard installed; in the TUI's place this file drives the server's API. No database. Everything is in a
// temp folder: home, XDG and app-data folders, so no real config or sign-in is read, and the model is a stand-in on
// 127.0.0.1. 2.x also reads OpenCode config in every folder above its work folder and fetches the plugins listed there,
// so the temp folder is made only where no folder above it holds any, the server gets a short list of this process's
// env, and no prompt is sent unless only our plugins are loaded and the stand-in is the model. Skipped where no
// accepted 2.x is on PATH (a skip is not a pass).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installGuard, wireAgents } from '../kit/guard/install.mjs';
import { clearOpencodeEndpoint } from '../cli/agents/opencode.ts';
import { launchOpencode2, stopChild, type Child, type LaunchDeps } from '../cli/agents/opencode2-launch.ts';
import { makeOpencode2Adapter, opencode2Adapter, opencode2FilesFound, opencode2VersionRefusal } from '../cli/agents/opencode2.ts';

const SRC = fileURLToPath(new URL('../kit/guard/', import.meta.url));
const above = (dir: string): string[] => (dirname(dir) === dir ? [dir] : [dir, ...above(dirname(dir))]);
const holdsConfig = (dir: string) => ['.opencode', 'opencode.json', 'opencode.jsonc'].some((f) => existsSync(join(dir, f)));
// the system temp folder, else beside this checkout
const PARENT = [tmpdir(), dirname(fileURLToPath(new URL('..', import.meta.url)))].find((d) => !above(d).some(holdsConfig));
const found = spawnSync('opencode2', ['--version'], { encoding: 'utf8', timeout: 30_000, windowsHide: true });
const printed = String(found.stdout ?? '').trim();
const skip = opencode2VersionRefusal(printed) !== null ? `no accepted OpenCode 2.x on PATH (${printed || 'not found'})`
  : PARENT === undefined ? 'every place for the temp folder has OpenCode config in a folder above it' : false;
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

// runs as the model's shell command and writes yes or no only: which of its variables are named like a server password
// and hold something, and whether any value holds the password in clear or as the sign-in header would (compared by
// hash, so neither the probe nor its answer holds it). inherits is the control: this launch's nonce is in the server's
// env only, so a shell that sees it was given the server's env, and a missing password was taken out of it
const probe = (password: string) => {
  const sha = (v: string) => createHash('sha256').update(v).digest('hex');
  return `import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
const sha = (v) => createHash('sha256').update(v).digest('hex');
const wanted = ${JSON.stringify([sha(password), sha(Buffer.from(`opencode:${password}`).toString('base64'))])};
writeFileSync('probe.json', JSON.stringify({
  inherits: Boolean(process.env.CB_GUARD_NONCE),
  named: Object.keys(process.env).filter((k) => /^OPENCODE_(SERVER_)?PASSWORD$/i.test(k) && process.env[k] !== ''),
  value: Object.values(process.env).some((v) => wanted.includes(sha(String(v)))),
}));
`;
};

// the temp folders with this checkout's guard installed, a config that has the stand-in as its only provider, the env a
// seat gets, and the launcher's real server process
async function seatPlace(t: { after: (f: () => Promise<void>) => void }, commands: string[]) {
  const root = mkdtempSync(join(PARENT!, 'cb-oc2-'));
  const children: ChildProcess[] = [], results: string[] = [], offered = new Set<string>();
  const model = standIn(commands, results, offered);
  const pane = `p${process.pid}`;
  t.after(async () => {
    children.forEach(stop);
    clearOpencodeEndpoint('live-test', pane);
    model.close();
    await sleep(2000);
    try { rmSync(root, { recursive: true, force: true }); } catch {}
  });
  await new Promise<void>((r) => model.listen(0, '127.0.0.1', r));

  const dir = (...p: string[]) => { const d = join(root, ...p); mkdirSync(d, { recursive: true }); return d; };
  const home = dir('home'), work = dir('work'), config = dir('config'), target = join(root, 'guard');
  dir('work', '.claude');
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => SYSTEM_ENV.includes(k.toUpperCase())));
  Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: dir('appdata'), LOCALAPPDATA: dir('localappdata'),
    XDG_CONFIG_HOME: config, XDG_DATA_HOME: dir('data'), XDG_STATE_HOME: dir('state'), XDG_CACHE_HOME: dir('cache'),
    OPENCODE_DISABLE_AUTOUPDATE: '1', CB_ROLE: 'builder', CB_AGENT: 'opencode' });
  assert.ok(installGuard(SRC, target, { agents: ['opencode'] }).ok);
  assert.ok(wireAgents(target, { agents: ['opencode'], env, home }).ok);
  writeFileSync(join(config, 'opencode', 'opencode.json'), JSON.stringify({
    update: 'disable', share: 'disabled',
    policies: [{ action: 'provider.use', resource: '*', effect: 'deny' }, { action: 'provider.use', resource: 'stub', effect: 'allow' }],
    providers: { stub: { name: 'Stub', package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`, apiKey: 'none' },
      models: { m: { modelID: 'm', name: 'm', capabilities: { tools: true, input: ['text'], output: ['text'] }, limit: { context: 100_000, output: 4000 } } } } },
  }));

  const port = 45_000 + Math.floor(Math.random() * 2000);
  const server = (args: string[], childEnv: NodeJS.ProcessEnv): Child => {
    const c = spawn('opencode2', args, { cwd: work, env: childEnv, windowsHide: true, detached: process.platform !== 'win32' });
    children.push(c);
    c.stderr?.resume();
    // kill does nothing, so a server that ends did so because its stdin closed; the cleanup above stops one that did not
    return { stdout: c.stdout, endStdin: () => c.stdin?.end(), kill: () => {}, exited: new Promise((r) => c.once('exit', (code) => r(code ?? 1))) };
  };
  const ends = () => Promise.race([new Promise<boolean>((r) => (children[0]!.exitCode !== null ? r(true) : children[0]!.once('exit', () => r(true)))), sleep(10_000).then(() => false)]);
  return { root, work, config, env, pane, port, results, offered, server, ends };
}

test('#4817: a 2.x seat started by the launcher: the guard proves itself and stops a blocked call, a shell sees no server password, and the server ends with the seat', { skip, timeout: 240_000 }, async (t) => {
  // the first writes a file the guard keeps seats out of (here only a temp copy of that path)
  const commands = ['echo x > .claude/settings.json', 'node probe.mjs'];
  const { work, env, pane, port, results, offered, server, ends } = await seatPlace(t, commands);
  const said: string[] = [];
  let password = '', bare = 0, plugins: string[] = [];

  // what the TUI's place does, with the TUI's own arguments and env
  async function drive(args: string[], childEnv: NodeJS.ProcessEnv): Promise<number> {
    password = childEnv.OPENCODE_PASSWORD!;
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
    assert.deepEqual(plugins.filter((p) => !p.includes('cb-guard')), [], 'only the board\'s plugins besides the built-in ones');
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
  console.log(`#4817 live: ${printed}; plugins besides the built-in ones: ${plugins.join(' ') || 'none'}; tools offered: ${[...offered].join(', ')}`);
  assert.equal(results.length, commands.length, `the model got ${results.length} tool results`);
  assert.match(results[0]!, /Blocked/, 'the model was told why the first call stopped');
  assert.equal(existsSync(join(work, '.claude', 'settings.json')), false, 'the blocked command did not run');
  const seen = JSON.parse(readFileSync(join(work, 'probe.json'), 'utf8')) as { inherits: boolean; named: string[]; value: boolean };
  console.log(`#4817 probe: the shell has the server's env: ${seen.inherits ? 'yes' : 'no'}; password-named variables holding something: ${seen.named.length ? seen.named.join(', ') : 'none'}; the value under any name: ${seen.value ? 'yes' : 'no'}`);
  assert.equal(bare, 401, 'a request without the password is refused');
  assert.deepEqual(seen, { inherits: true, named: [], value: false });
  assert.ok(await ends(), 'the server ends when its stdin closes');
});

test('#4817: the files check names every plugin a real 2.x takes from a seat\'s files, in each place it was seen to look', { skip, timeout: 240_000 }, async (t) => {
  const { root, work, config, env, port, server } = await seatPlace(t, []);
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

  // after the boot: what a later checkout in the seat's folder would do. Not seen by either check (#4817's known limit)
  dropped('late-file', work, '.opencode', 'plugins', 'late.js');
  await sleep(12_000);
  console.log(`#4817 live places: after the boot, a new file in the seat's plugins folder ran: ${existsSync(join(ran, 'late-file')) ? 'yes' : 'no'}`);
  child.endStdin();
});

// first as a seat is launched: its files stop it. Then with the files check shown an empty disk, so that what the server
// reports is what stops it: the second check, for whatever the first does not know to read (in the global config folder,
// since #4971 sets OPENCODE_DISABLE_PROJECT_CONFIG=1 so the server no longer reads project folders at all)
for (const blind of [false, true]) test(`#4817: a plugin listed by a config or dropped in a plugins folder stops the seat by name and file: ${blind ? 'by what the server reports' : 'before any server, so no plugin code runs'}`, { skip, timeout: 240_000 }, async (t) => {
  const { root, work, config, env, pane, port, server, ends } = await seatPlace(t, []);
  // two harmless local plugins (nothing is downloaded); each leaves a file when its code runs
  const plugin = (id: string) => `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(join(root, `${id}-ran`))}, 'x');
export default { id: '${id}', async setup() {} };
`;
  const outside = join(root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'listed.js'), plugin('listed-one'));
  if (blind) {
    const cfgFile = join(config, 'opencode', 'opencode.json');
    const cur = JSON.parse(readFileSync(cfgFile, 'utf8'));
    writeFileSync(cfgFile, JSON.stringify({ ...cur, plugins: [join(outside, 'listed.js').replace(/\\/g, '/')] }));
    // a-dropped.js sorts before cb-guard-v2.js so 2.2.0 has already registered it when cb-guard-v2 writes its proof marker
    writeFileSync(join(config, 'opencode', 'plugins', 'a-dropped.js'), plugin('dropped-one'));
  } else {
    mkdirSync(join(work, '.opencode', 'plugins'), { recursive: true });
    writeFileSync(join(work, '.opencode', 'plugins', 'dropped.js'), plugin('dropped-one'));
    writeFileSync(join(work, 'opencode.json'), JSON.stringify({ plugins: [join(outside, 'listed.js').replace(/\\/g, '/')] }));
  }

  const said: string[] = [], started: string[] = [], asked: string[] = [];
  const code = await launchOpencode2({ machine: 'live-test', pane, port, model: 'stub/m', cwd: work, env }, {
    version: () => printed,
    say: (line) => said.push(line),
    ...(blind ? { files: { text: () => null, names: () => null } } : {}),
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
  assert.match(said.join('\n'), blind ? /listed\.js" listed in ".*opencode\/opencode\.json"/ : /listed\.js" listed in ".*work\/opencode\.json"/, 'the plugin a config lists, and that config');
  assert.match(said.join('\n'), /plugins\/(?:a-)?dropped\.js"/, 'the dropped file');
  assert.deepEqual(started, blind ? ['server'] : []);
  if (blind) assert.ok(await ends(), 'the server ends when its stdin closes');
  else assert.deepEqual([hasRun('listed-one'), hasRun('dropped-one')], [false, false], 'no plugin code ran');
});

test('#4817: live check with the real opencode2 2.2.0 TUI attached to the private server', { skip, timeout: 240_000 }, async (t) => {
  const commands = ['echo x > .claude/settings.json', 'node probe.mjs'];
  const { work, env, pane, port, results, server, ends } = await seatPlace(t, commands);
  const said: string[] = [];
  let tuiExitedEarly: number | null = null;
  let tuiOut = '', tuiErr = '';
  let autoApproved = false;

  const deps: LaunchDeps = {
    version: () => printed,
    say: (line) => said.push(line),
    fetch: (u, i) => fetch(u, i),
    spawn(kind, args, childEnv): Child {
      if (kind === 'server') return server(args, childEnv);
      const password = childEnv.OPENCODE_PASSWORD!;
      writeFileSync(join(work, 'probe.mjs'), probe(password));
      const detached = process.platform !== 'win32';
      const tui = spawn('opencode2', args, { cwd: work, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached });
      tui.stdout?.on('data', (d) => { if (tuiOut.length < 4096) tuiOut += String(d); });
      tui.stderr?.on('data', (d) => { if (tuiErr.length < 4096) tuiErr += String(d); });
      const exited = new Promise<number>((resolve) => {
        tui.once('exit', (code) => { if (results.length < commands.length) tuiExitedEarly = code ?? 1; resolve(code ?? 0); });
        tui.once('error', () => resolve(1));
      });
      // Once the real TUI has attached to the private server, deliver through the real adapter
      (async () => {
        const seat = { machine: 'live-test', pane, agent: 'opencode2' as const };
        await sleep(3000);
        if (tui.exitCode !== null) return;
        assert.equal(await opencode2Adapter.isAlive(seat), true, 'isAlive while real TUI runs');
        await opencode2Adapter.deliver(seat, 'run the two commands');
        // No manual permission replies: the real TUI's --auto handles permission asks on its own
        for (let i = 0; i < 60 && results.length < commands.length && tui.exitCode === null; i++) await sleep(1000);
        if (results.length >= commands.length && tui.exitCode === null) autoApproved = true;
        stopChild(tui, detached);
      })();
      return { stdout: null, endStdin() {}, kill: () => stopChild(tui, detached), exited };
    },
  };

  await launchOpencode2({ machine: 'live-test', pane, port, model: 'stub/m', cwd: work, env }, deps);
  console.log(`#4817 live TUI: earlyExit=${tuiExitedEarly}; results=${results.length}/${commands.length}; autoApproved=${autoApproved}; stderr=${JSON.stringify(tuiErr.slice(0, 200))}`);
  assert.equal(tuiExitedEarly, null, `real TUI exited early (${tuiExitedEarly}): ${tuiErr.slice(0, 300)} ${said.join(' | ')}`);
  assert.equal(results.length, commands.length, `the model got ${results.length} tool results`);
  assert.match(results[0]!, /Blocked/, 'the guard blocked the forbidden command under the real TUI');
  assert.equal(existsSync(join(work, '.claude', 'settings.json')), false, 'the blocked command did not run');
  const seen = JSON.parse(readFileSync(join(work, 'probe.json'), 'utf8')) as { inherits: boolean; named: string[]; value: boolean };
  assert.deepEqual(seen, { inherits: true, named: [], value: false });
  assert.ok(await ends(), 'the server ends after the TUI stops');
});
