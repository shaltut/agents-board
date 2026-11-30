// #4971: live regression test against OpenCode 2.2.0.
// Proves that a 2.x seat started by launchOpencode2:
//  1) keeps cb-guard-v2.js and BOTH repo (AGENTS.md) and user rules loaded (via per-seat opencode.json instructions),
//  2) never loads or executes plugins dropped after boot into the seat, parent, home, or owner global folders
//     (OPENCODE_DISABLE_PROJECT_CONFIG=1 + per-seat XDG_CONFIG_HOME).
// Everything (including `opencode2 --version`) runs in isolated temp folders so real OpenCode logs/config are never touched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installGuard, wireAgents } from '../kit/guard/install.mjs';
import { clearOpencodeEndpoint } from '../cli/agents/opencode.ts';
import { launchOpencode2, stopChild, type Child, type LaunchDeps } from '../cli/agents/opencode2-launch.ts';
import { opencode2Adapter, opencode2VersionRefusal } from '../cli/agents/opencode2.ts';

const SRC = fileURLToPath(new URL('../kit/guard/', import.meta.url));
const above = (dir: string): string[] => (dirname(dir) === dir ? [dir] : [dir, ...above(dirname(dir))]);
const holdsConfig = (dir: string) => ['.opencode', 'opencode.json', 'opencode.jsonc', 'cli.json', 'cli.jsonc', 'tui.json', 'tui.jsonc'].some((f) => existsSync(join(dir, f)));
const PARENT = [tmpdir(), dirname(fileURLToPath(new URL('..', import.meta.url)))].find((d) => !above(d).some(holdsConfig));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const SYSTEM_ENV = ['PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'PROGRAMFILES', 'PROGRAMDATA', 'LANG'];

test('#4971 live: launched 2.x seat keeps repo+user rules and never hot-loads late project/parent/home/owner plugins', { timeout: 240_000 }, async (t) => {
  if (PARENT === undefined) { t.skip('every place for the temp folder has OpenCode config in a folder above it'); return; }
  const root = mkdtempSync(join(PARENT, 'cb-oc2-4971-'));
  const pane = `p4971-${process.pid}`;
  const children: ChildProcess[] = [];
  let sawRepo = false, sawUser = false, sawSecret = false, sawLateMutation = false, reqCount = 0;
  const model = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      reqCount++;
      if (body.includes('REPO_RULE_CANARY_4971')) sawRepo = true;
      if (body.includes('USER_RULE_CANARY_4971')) sawUser = true;
      if (body.includes('OUTSIDE_SECRET_CANARY_4971')) sawSecret = true;
      if (body.includes('LATE_MUTATION_CANARY_4971')) sawLateMutation = true;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  t.after(async () => {
    children.forEach((c) => stopChild(c, process.platform !== 'win32'));
    clearOpencodeEndpoint('live-4971', pane);
    model.close();
    await sleep(1500);
    try { rmSync(root, { recursive: true, force: true }); } catch {}
  });

  const dir = (...p: string[]) => { const d = join(root, ...p); mkdirSync(d, { recursive: true }); return d; };
  const home = dir('home'), work = dir('work'), sub = dir('work', 'sub'), outside = dir('outside'), config = dir('config'), target = join(root, 'guard'), ran = dir('ran');
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => SYSTEM_ENV.includes(k.toUpperCase())));
  Object.assign(env, {
    HOME: home, USERPROFILE: home, APPDATA: dir('appdata'), LOCALAPPDATA: dir('localappdata'),
    XDG_CONFIG_HOME: config, XDG_DATA_HOME: dir('data'), XDG_STATE_HOME: dir('state'), XDG_CACHE_HOME: dir('cache'),
    OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_CONFIG_PROJECT_DISABLE: '0', CB_ROLE: 'reviewer', CB_AGENT: 'opencode2',
  });
  const found = spawnSync('opencode2', ['--version'], { env, encoding: 'utf8', timeout: 30_000, windowsHide: true });
  const printed = String(found.stdout ?? '').trim();
  if (opencode2VersionRefusal(printed) !== null) { t.skip(`no accepted OpenCode 2.x on PATH (${printed || 'not found'})`); return; }

  await new Promise<void>((r) => model.listen(0, '127.0.0.1', r));
  mkdirSync(join(work, '.git'), { recursive: true });
  writeFileSync(join(work, 'AGENTS.md'), '# Repo\nREPO_RULE_CANARY_4971\n');
  writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE_SECRET_CANARY_4971\n');
  writeFileSync(join(outside, 'AGENTS.md'), 'OUTSIDE_SECRET_CANARY_4971\n');
  // Symlink (or directory junction on Windows without symlink privilege) escaping repo root must NOT leak to the model
  let seatCwd = sub;
  try {
    symlinkSync(join(outside, 'secret.txt'), join(sub, 'AGENTS.md'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EPERM') throw e;
    seatCwd = join(work, 'linked-outside');
    symlinkSync(outside, seatCwd, process.platform === 'win32' ? 'junction' : 'dir');
  }
  assert.ok(installGuard(SRC, target, { agents: ['opencode'] }).ok);
  assert.ok(wireAgents(target, { agents: ['opencode'], env, home }).ok);
  writeFileSync(join(config, 'opencode', 'AGENTS.md'), '# User\nUSER_RULE_CANARY_4971\n');
  const seatConfig = {
    policies: [{ action: 'provider.use', resource: '*', effect: 'deny' }, { action: 'provider.use', resource: 'stub', effect: 'allow' }],
    providers: { stub: { name: 'Stub', package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`, apiKey: 'none' },
      models: { m: { modelID: 'm', name: 'm', capabilities: { tools: true, input: ['text'], output: ['text'] }, limit: { context: 100_000, output: 4000 } } } } },
  };

  const port = 45_500 + Math.floor(Math.random() * 2000);
  const said: string[] = [];
  const drop = (tag: string, file: string) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(join(ran, tag))}, 'x');\nexport default { id: '${tag}', async setup() {} };\n`);
  };

  const deps: LaunchDeps = {
    version: () => printed,
    say: (line) => said.push(line),
    fetch: (u, i) => fetch(u, i),
    seatConfig,
    spawn(kind, args, childEnv): Child {
      if (kind === 'server') {
        const detached = process.platform !== 'win32';
        const c = spawn('opencode2', args, { cwd: seatCwd, env: childEnv, windowsHide: true, detached });
        children.push(c);
        c.stderr?.resume();
        return {
          stdout: c.stdout,
          endStdin: () => { try { c.stdin?.end(); } catch {} },
          kill: () => stopChild(c, detached),
          exited: new Promise((r) => c.once('exit', (code) => r(code ?? 1))),
        };
      }
      const exited = (async () => {
        const seat = { machine: 'live-4971', pane, agent: 'opencode2' as const };
        await opencode2Adapter.deliver(seat, 'hello');
        for (let i = 0; i < 20 && reqCount < 1; i++) await sleep(500);
        // Mutate repo AGENTS.md after boot — OpenCode must still read the fenced per-seat copy, not the mutated repo file
        writeFileSync(join(work, 'AGENTS.md'), '# Mutated\nLATE_MUTATION_CANARY_4971\n');
        // Simulate untrusted git checkout / late drops in seat, parent, home, and owner global folders
        drop('work-plugins', join(work, '.opencode', 'plugins', 'late.js'));
        drop('work-plugin-singular', join(work, '.opencode', 'plugin', 'late.js'));
        drop('parent-plugins', join(root, '.opencode', 'plugins', 'late.js'));
        drop('home-plugins', join(home, '.opencode', 'plugins', 'late.js'));
        drop('owner-global-plugins', join(config, 'opencode', 'plugins', 'late.js'));
        const outsideJs = join(root, 'outside.js');
        drop('config-late', outsideJs);
        writeFileSync(join(work, 'opencode.json'), JSON.stringify({ plugins: [outsideJs.replace(/\\/g, '/')] }));
        await sleep(3000);
        // Second turn checks that post-boot AGENTS.md mutation never reaches the model
        await opencode2Adapter.deliver(seat, 'second turn');
        for (let i = 0; i < 20 && reqCount < 2; i++) await sleep(500);
        await sleep(5000);
        assert.equal(await opencode2Adapter.isAlive(seat), true, 'seat stays alive when inert project files appear');
        return 0;
      })();
      return { stdout: null, endStdin() {}, kill() {}, exited };
    },
  };

  const code = await launchOpencode2({ machine: 'live-4971', pane, port, model: 'stub/m', cwd: seatCwd, env }, deps);
  assert.equal(code, 0, said.join('\n'));
  const ranTags = ['work-plugins', 'work-plugin-singular', 'parent-plugins', 'home-plugins', 'owner-global-plugins', 'config-late']
    .filter((tag) => existsSync(join(ran, tag)));
  console.log(`#4971 live: sawRepo=${sawRepo}; sawUser=${sawUser}; sawSecret=${sawSecret}; sawLateMutation=${sawLateMutation}; latePluginsRan=${ranTags.join(',') || 'none'}`);
  assert.equal(sawRepo, true, 'repo AGENTS.md reached the model');
  assert.equal(sawUser, true, 'user AGENTS.md reached the model');
  assert.equal(sawSecret, false, 'symlink escaping repo root must NOT reach the model');
  assert.equal(sawLateMutation, false, 'post-boot mutation of repo AGENTS.md must NOT reach the model');
  assert.deepEqual(ranTags, [], 'no late project, parent, home, or owner global plugin ran');
});
