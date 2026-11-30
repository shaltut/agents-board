// How a 2.x seat starts (#4817 slice 2): the board's own server on the seat's port, then the TUI attached to it. This
// process makes the server password and hands it to those two only, each in its own env: nothing is exported in the pane.
// `serve --stdio` drops the password names from the server's env once it has read them (its other mode keeps them), and
// live testing on 2.2.0 Windows confirmed a tool shell sees no password under either name. The TUI starts only after the
// guard plugin, inside that server, left this launch's proof. Every failure stops the server and starts no TUI.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { seatKey } from '../bridge.ts';
import { findOnPath } from '../agent-flags.ts';
import {
  guardProven, OPENCODE2_ENV_ALLOW, opencode2FilesRefusal, opencode2Home, opencode2PluginRefusal,
  opencode2RepoRules, opencode2SeatConfigRoot, opencode2VersionRefusal, type ConfigDisk,
} from './opencode2.ts';
import { clearOpencodeEndpoint, normalizeAbs, OPENCODE_MODEL, validPort, writeOpencodeEndpoint } from './opencode.ts';

export type Child = { stdout: NodeJS.ReadableStream | null; endStdin(): void; kill(): void; exited: Promise<number> };
export type PreparedSeatConfig = { root: string; guardPath: string; cleanup(): void };
export type SeatConfigInput = { env: NodeJS.ProcessEnv; machine: string; pane: string; cwd?: string; seatConfig?: Record<string, unknown>; say?: (line: string) => void };
export type LaunchDeps = {
  /** What `opencode2 --version` prints. */
  version(): string;
  /** `opencode2 <args>`: the server with piped stdin and stdout, the TUI on the pane's terminal. */
  spawn(kind: 'server' | 'tui', args: string[], env: NodeJS.ProcessEnv): Child;
  fetch(url: string, init?: RequestInit): Promise<Response>;
  say(line: string): void;
  waitMs?: number;
  /** How the seat's OpenCode files are read; the real disk unless a test gives its own. */
  files?: ConfigDisk;
  /** Prepares the per-seat XDG_CONFIG_HOME folder; realPrepareSeatConfig unless a test gives its own. */
  prepareSeatConfig?: (input: SeatConfigInput) => PreparedSeatConfig;
  /** Extra fields merged into the per-seat opencode.json (e.g. a local stand-in provider in tests). */
  seatConfig?: Record<string, unknown>;
};
export type LaunchOptions = { machine: string; pane: string; port: number; model: string; cwd: string; env: NodeJS.ProcessEnv };

// never taken from the pane: this launch's own values only (Windows reads env names in any case). Any OPENCODE_* not in
// OPENCODE2_ENV_ALLOW is dropped too (PR 263: stops OPENCODE_CLI_CONFIG_CONTENT, OPENCODE_CONFIG*, and future names)
const OWN_NAMES = new Set([
  'OPENCODE_PASSWORD', 'OPENCODE_SERVER_PASSWORD', 'CB_GUARD_MARKER', 'CB_GUARD_NONCE',
  'CB_OPENCODE_MACHINE', 'CB_OPENCODE_PANE', 'CB_OPENCODE2_ACTIVE', 'XDG_CONFIG_HOME',
]);
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Creates an isolated per-seat XDG_CONFIG_HOME outside any repo (~/.claude-board/opencode2-seats/<seatKey>) holding only
 *  the board's minimal opencode.json, a copy of cb-guard-v2.js, and (if present) the user's AGENTS.md. The owner's global
 *  plugins, cli.json and tui.json never enter the seat's config folder (PR 263 ruling a). */
export function realPrepareSeatConfig(input: SeatConfigInput, win32 = process.platform === 'win32'): PreparedSeatConfig {
  const ownerFolder = opencode2Home(input.env, win32).folder;
  let guardSrc: string;
  try { guardSrc = readFileSync(join(ownerFolder, 'plugins', 'cb-guard-v2.js'), 'utf8'); }
  catch { throw new Error('no cb-guard-v2 plugin in the OpenCode plugins folder: install the guard first'); }
  const root = opencode2SeatConfigRoot(input.env, input.machine, input.pane, win32);
  mkdirSync(dirname(root), { recursive: true, mode: 0o700 });
  rmSync(root, { recursive: true, force: true });
  const ocDir = join(root, 'opencode');
  const pluginsDir = join(ocDir, 'plugins');
  mkdirSync(root, { mode: 0o700 });
  mkdirSync(ocDir, { mode: 0o700 });
  mkdirSync(pluginsDir, { mode: 0o700 });
  const guardPath = join(pluginsDir, 'cb-guard-v2.js');
  writeFileSync(guardPath, guardSrc, { mode: 0o600 });
  // #4971, #5066: OPENCODE_DISABLE_PROJECT_CONFIG=1 stops project plugin hot-loading and also skips repo
  // AGENTS.md/CLAUDE.md, so copy vetted repo instruction files (in-repo realpath, nlink <= 1, post-open dev/ino check,
  // 256 KB cap) into the fenced per-seat folder and forward only those copies via `instructions` in per-seat opencode.json.
  const say = input.say ?? ((line: string) => { process.stderr.write(`${line}\n`); });
  const vettedRules = input.cwd ? opencode2RepoRules(input.cwd, {
    onSkip: ({ path, reason }) => say(`cb: skipped repo rules file ${JSON.stringify(path.replace(/\\/g, '/')).slice(0, 200)}: ${reason}`),
  }) : [];
  const instructions: string[] = [];
  if (vettedRules.length) {
    const rulesDir = join(ocDir, 'rules');
    mkdirSync(rulesDir, { mode: 0o700 });
    for (let i = 0; i < vettedRules.length; i++) {
      const rule = vettedRules[i]!;
      const copyPath = join(rulesDir, `${String(i).padStart(2, '0')}-${rule.name}`);
      writeFileSync(copyPath, rule.content, { mode: 0o600 });
      instructions.push(copyPath);
    }
  }
  const baseCfg = {
    update: 'disable', share: 'disabled', permission: { question: 'deny' },
    ...(instructions.length ? { instructions } : {}),
    ...(input.seatConfig ?? {}),
  };
  writeFileSync(join(ocDir, 'opencode.json'), JSON.stringify(baseCfg, null, 2) + '\n', { mode: 0o600 });
  try {
    const userRules = readFileSync(join(ownerFolder, 'AGENTS.md'), 'utf8');
    writeFileSync(join(ocDir, 'AGENTS.md'), userRules, { mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  return { root, guardPath, cleanup: () => { try { rmSync(root, { recursive: true, force: true }); } catch {} } };
}

/** The first line the server prints, or null when it ends or says nothing in time. Reading goes on after it: a full pipe
 *  would stall the server. */
function firstLine(child: Child, ms: number): Promise<string | null> {
  return new Promise((resolve) => {
    let text = '', over = false;
    const finish = (line: string | null) => { over = true; clearTimeout(timer); resolve(line); };
    const timer = setTimeout(() => finish(null), ms);
    child.exited.then(() => finish(null));
    child.stdout?.on('data', (chunk) => {
      if (over) return;
      text += String(chunk);
      const end = text.indexOf('\n');
      if (end >= 0) finish(text.slice(0, end));
      else if (text.length > 4096) finish(null);
    });
  });
}

/** Runs the seat until its TUI ends, and returns that exit code; 1 when the seat did not start (say() has why). */
export async function launchOpencode2(o: LaunchOptions, deps: LaunchDeps): Promise<number> {
  const waitMs = deps.waitMs ?? 30_000;
  const refuse = (why: string) => { deps.say(`cb: this OpenCode 2.x seat did not start: ${why}`); return 1; };
  // L3: refuse a nested launch inside a running 2.x seat before touching its live endpoint file or marker
  if (Object.entries(o.env).some(([k, v]) => k.toUpperCase() === 'CB_OPENCODE2_ACTIVE' && v)) {
    return refuse('a 2.x seat is already running in this pane (nested launch refused)');
  }
  const version = opencode2VersionRefusal(deps.version());
  if (version) return refuse(version);

  const env = Object.fromEntries(Object.entries(o.env).filter(([k]) => {
    const u = k.toUpperCase();
    return !OWN_NAMES.has(u) && (!u.startsWith('OPENCODE_') || OPENCODE2_ENV_ALLOW.has(u));
  }));
  let seatCfg: PreparedSeatConfig;
  try {
    seatCfg = (deps.prepareSeatConfig ?? realPrepareSeatConfig)({
      env: o.env, machine: o.machine, pane: o.pane, cwd: o.cwd, seatConfig: deps.seatConfig, say: deps.say,
    });
  } catch (e) {
    return refuse((e as Error).message);
  }
  try {
    // #4971: OPENCODE_DISABLE_PROJECT_CONFIG=1 (and its 2.2.0 alias OPENCODE_CONFIG_PROJECT_DISABLE=1, which wins when
    // set to 0) prevents 2.2.0 from watching or hot-loading plugins added after start in the seat folder, parent
    // folders, or ~/.opencode (vetted repo AGENTS.md/CLAUDE.md copies are forwarded in per-seat opencode.json).
    const seatEnv: NodeJS.ProcessEnv = {
      ...env, XDG_CONFIG_HOME: seatCfg.root,
      OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_CONFIG_PROJECT_DISABLE: '1', CB_OPENCODE2_ACTIVE: '1',
    };
    // before there is a server: a plugin's code runs as soon as one loads it
    const files = opencode2FilesRefusal(o.cwd, seatEnv, deps.files);
    if (files) return refuse(files);
    const password = randomBytes(24).toString('base64url'), nonce = randomBytes(16).toString('base64url');
    const marker = join(tmpdir(), `cb-seat-${seatKey(o.machine, o.pane)}.opencode2-proof.json`);
    const url = `http://127.0.0.1:${o.port}`;
    rmSync(marker, { force: true });
    clearOpencodeEndpoint(o.machine, o.pane);
    const server = deps.spawn('server', ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', String(o.port)],
      { ...seatEnv, OPENCODE_PASSWORD: password, CB_GUARD_MARKER: marker, CB_GUARD_NONCE: nonce });
    try {
      const line = await firstLine(server, waitMs);
      if (line === null) return refuse(`the server ended before saying where it listens, or said nothing within ${Math.ceil(waitMs / 1000)} s`);
      let listens: unknown;
      try { listens = JSON.parse(line)?.url; } catch {}
      // the line itself is never shown: the server's other mode prints a password
      if (listens !== url && listens !== `${url}/`) return refuse(`the server did not say it listens on ${url}`);

      const api = (path: string, init: RequestInit = {}) => deps.fetch(`${url}${path}`, {
        ...init, redirect: 'error', signal: AbortSignal.timeout(waitMs),
        headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`, 'content-type': 'application/json' },
      });
      // asking about the seat's folder is what makes the server load its plugins (2.2.0, seen live); creating a session
      // does not. So the guard proves itself first, and no session exists before that
      const folder = await api(`/api/location?location%5Bdirectory%5D=${encodeURIComponent(o.cwd)}`);
      if (!folder.ok) return refuse(`asking about the seat's folder answered ${folder.status}`);
      for (const until = Date.now() + waitMs; !guardProven(marker, nonce);) {
        if (Date.now() >= until) return refuse('the guard did not prove itself from inside the server (no marker with this launch\'s nonce): run node kit/guard/install.mjs --check --agents opencode');
        await new Promise((r) => setTimeout(r, 100));
      }

      const ask = async (path: string) => {
        const r = await api(`${path}?location%5Bdirectory%5D=${encodeURIComponent(o.cwd)}`);
        return r.ok ? await r.json().catch(() => null) as unknown : null;
      };
      // 2.2.0 writes the guard proof inside setup() before adding loaded local plugins to /api/plugin, so wait until
      // /api/plugin reports at least one non-builtin entry (or is unreadable) before running opencode2PluginRefusal
      const pluginsSettled = (plugins: unknown) => {
        const list = (plugins as { data?: unknown } | null)?.data;
        if (!Array.isArray(list)) return true;
        return (list as { source?: { type?: unknown } }[]).some((p) => p?.source?.type !== 'builtin');
      };
      const cfg = await ask('/api/config');
      let plugs = await ask('/api/plugin');
      for (const until = Date.now() + waitMs; !pluginsSettled(plugs);) {
        if (Date.now() >= until) return refuse('the guard plugin did not appear in the server\'s loaded plugin list');
        await new Promise((r) => setTimeout(r, 100));
        plugs = await ask('/api/plugin');
      }
      const others = opencode2PluginRefusal(cfg, plugs, [seatCfg.guardPath]);
      if (others) return refuse(others);

      // a session for the TUI to show and the relay to send to
      const slash = o.model.indexOf('/');
      if (slash <= 0 || slash === o.model.length - 1) return refuse(`model must be provider/model (got ${JSON.stringify(o.model)})`);
      const answer = await api('/api/session', { method: 'POST',
        body: JSON.stringify({ location: { directory: o.cwd }, model: { providerID: o.model.slice(0, slash), id: o.model.slice(slash + 1) } }) });
      if (!answer.ok) return refuse(`creating the session answered ${answer.status}`);
      const body = await answer.json() as { id?: unknown; data?: { id?: unknown } } | null;
      const session = body?.data?.id ?? body?.id;
      if (typeof session !== 'string' || !SESSION_ID.test(session)) return refuse('creating the session returned no session id');
      writeOpencodeEndpoint(o.machine, o.pane, { port: o.port, password, session });
      return await deps.spawn('tui', ['--server', url, '--session', session, '--auto'], { ...seatEnv, OPENCODE_PASSWORD: password }).exited;
    } catch (e) {
      return refuse((e as Error).message);
    } finally {
      clearOpencodeEndpoint(o.machine, o.pane);
      rmSync(marker, { force: true });
      server.endStdin();
      server.kill();
    }
  } finally {
    seatCfg.cleanup();
  }
}

/** Parses what the PATH shim (`kit/seat/opencode2-bin/opencode`) passes: `<cwd> --port <p> --model <provider/model>`
 *  (optional `--machine` / `--pane`, else the prestart's env / HERDR_PANE_ID / hostname). Pure. */
export function parseLaunchArgs(argv: readonly string[], env: NodeJS.ProcessEnv): { ok: true; options: LaunchOptions } | { ok: false; error: string } {
  let cwd = '', portRaw = env.CB_OPENCODE_PORT ?? '', model = '';
  let machine = env.CB_OPENCODE_MACHINE || env.CB_MACHINE || hostname().toLowerCase();
  let pane = env.CB_OPENCODE_PANE || env.HERDR_PANE_ID || '';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]!; };
    try {
      if (a === '--port') portRaw = next();
      else if (a === '--model' || a === '-m') model = next();
      else if (a === '--machine') machine = next();
      else if (a === '--pane') pane = next();
      else if (a.startsWith('-')) return { ok: false, error: `unknown argument ${JSON.stringify(a)}` };
      else if (!cwd) cwd = a;
      else return { ok: false, error: `unexpected argument ${JSON.stringify(a)}` };
    } catch (e) { return { ok: false, error: (e as Error).message }; }
  }
  const abs = normalizeAbs(cwd);
  if (!abs) return { ok: false, error: `needs an absolute seat folder (got ${JSON.stringify(cwd)})` };
  const port = Number(portRaw);
  if (!validPort(port)) return { ok: false, error: `needs a port 1024-65535 (got ${JSON.stringify(portRaw)})` };
  if (!model || !OPENCODE_MODEL.test(model)) return { ok: false, error: `model must be provider/model (got ${JSON.stringify(model)})` };
  if (!machine.trim() || !pane.trim()) return { ok: false, error: 'needs machine and pane (set by the seat prestart or --machine / --pane)' };
  return { ok: true, options: { machine: machine.trim(), pane: pane.trim(), port, model, cwd: abs, env } };
}

/** Stops only the process we started, by its own process id, and only while it is still running: after exit a PID can
 *  belong to another process (#4922). On POSIX a detached child has its own process group (`-pid`). */
export function stopChild(
  child: Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode'>,
  detached: boolean,
  platform: NodeJS.Platform = process.platform,
  kill: (pid: number, signal?: NodeJS.Signals | number) => boolean = process.kill,
  run: (cmd: string, args: string[], opts: { windowsHide: boolean }) => unknown = spawnSync,
): void {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  if (platform === 'win32') run('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
  else try { kill(detached ? -child.pid : child.pid, 'SIGKILL'); } catch {}
}

/** Real process wiring for launchOpencode2: server with piped stdin/stdout and drained stderr; TUI on the pane terminal;
 *  every child stopped only by its own process id. */
export function realLaunchDeps(o: { cwd: string; exe?: string; waitMs?: number; env?: NodeJS.ProcessEnv }): LaunchDeps {
  const exe = o.exe ?? 'opencode2';
  const resolved = findOnPath(exe, o.env ?? process.env) ?? exe;
  // On Windows, CreateProcess does not execute .cmd/.bat shims directly: route those through cmd.exe /d /c
  // (every argument launchOpencode2 passes to opencode2 is a fixed flag, port, loopback URL or session id).
  const cmdFor = (args: string[]): [string, string[]] =>
    process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(resolved)
      ? [process.env.ComSpec || 'cmd.exe', ['/d', '/c', resolved, ...args]]
      : [resolved, args];
  return {
    waitMs: o.waitMs,
    version() {
      const [cmd, args] = cmdFor(['--version']);
      const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 30_000, windowsHide: true, ...(o.env ? { env: o.env } : {}) });
      return r.error || r.status !== 0 ? '' : String(r.stdout ?? '');
    },
    spawn(kind, args, env): Child {
      const [cmd, full] = cmdFor(args);
      if (kind === 'server') {
        const detached = process.platform !== 'win32';
        const child = spawn(cmd, full, { cwd: o.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached });
        child.stderr?.resume();
        child.stdin?.on('error', () => {});
        const stop = () => stopChild(child, detached);
        process.once('exit', stop);
        const exited = new Promise<number>((resolve) => {
          let done = false;
          const finish = (c: number) => { if (done) return; done = true; process.off('exit', stop); resolve(c); };
          child.once('error', () => finish(1));
          child.once('exit', (code) => finish(code ?? 1));
        });
        return { stdout: child.stdout, endStdin: () => { try { child.stdin?.end(); } catch {} }, kill: stop, exited };
      }
      const child = spawn(cmd, full, { cwd: o.cwd, env, stdio: 'inherit' });
      const exited = new Promise<number>((resolve) => {
        let done = false;
        const finish = (c: number) => { if (done) return; done = true; resolve(c); };
        child.once('error', () => finish(1));
        child.once('exit', (code) => finish(code ?? 1));
      });
      return { stdout: null, endStdin() {}, kill: () => stopChild(child, false), exited };
    },
    fetch: (url, init) => fetch(url, init),
    say: (line) => { process.stderr.write(`${line}\n`); },
  };
}

const isMain = () => { const a = process.argv[1]; if (!a) return false; try { return import.meta.url === pathToFileURL(realpathSync(a)).href; } catch { return import.meta.url === pathToFileURL(resolve(a)).href; } };
if (isMain()) {
  const parsed = parseLaunchArgs(process.argv.slice(2), process.env);
  if (!parsed.ok) { process.stderr.write(`cb: this OpenCode 2.x seat did not start: ${parsed.error}\n`); process.exitCode = 1; }
  else process.exitCode = await launchOpencode2(parsed.options, realLaunchDeps({ cwd: parsed.options.cwd }));
}
