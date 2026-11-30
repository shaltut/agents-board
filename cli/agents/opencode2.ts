// What a 2.x seat needs before anything is delivered to it, and the opencode2 adapter (#4817 slice 2). Pure: no database.
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { seatKey } from '../bridge.ts';
import { checkedEffort } from './effort.ts';
import { withNoPrompt } from './env.ts';
import {
  freellmRefusal, loadFreellmRule, normalizeAbs, OPENCODE_MODEL, opencodeAdapter, opencodeEnv, readOpencodeEndpoint, validPort,
  type FreellmRule, type OpencodeEndpoint,
} from './opencode.ts';
import type { AgentAdapter, LaunchInput, SeatHandle } from './types.ts';

// what a server or a file says goes to the pane quoted and cut, with one kind of slash
const shown = (v: unknown) => JSON.stringify(typeof v === 'string' ? v.replace(/\\/g, '/') : v ?? null).slice(0, 200);
const listing = (found: string[]) => `${found.slice(0, 5).join('; ')}${found.length > 5 ? `; and ${found.length - 5} more` : ''}`;
const comparable = (path: string, win32: boolean) => { const full = resolve(path).replace(/\\/g, '/'); return win32 ? full.toLowerCase() : full; };
/** The only plugin file a 2.x seat's own config folder holds: the board's v2 guard plugin (PR 263). */
const BOARD_PLUGINS = ['cb-guard-v2.js'];
/** The only OPENCODE_* env names a 2.x seat may inherit from its pane (PR 263): anything else
 *  (OPENCODE_CLI_CONFIG_CONTENT, OPENCODE_CONFIG*, OPENCODE_PASSWORD, OPENCODE_SERVER_PASSWORD, future names) is dropped. */
export const OPENCODE2_ENV_ALLOW: ReadonlySet<string> = new Set(['OPENCODE_DISABLE_AUTOUPDATE', 'OPENCODE_DISABLE_CLAUDE_CODE_PROMPT']);
/** Where the guard's installer put them, or where the seat's own config folder lives, for a server with this env. */
export function opencode2Home(env: NodeJS.ProcessEnv, win32 = process.platform === 'win32') {
  const home = (win32 ? env.USERPROFILE : env.HOME) || homedir();
  const folder = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode');
  return { home, folder, board: BOARD_PLUGINS.map((f) => join(folder, 'plugins', f)) };
}
/** Where the board makes each 2.x seat's isolated XDG_CONFIG_HOME (outside any repo, private to the user; fenced by #5004). */
export function opencode2SeatConfigRoot(env: NodeJS.ProcessEnv, machine: string, pane: string, win32 = process.platform === 'win32'): string {
  const home = (win32 ? env.USERPROFILE : env.HOME) || homedir();
  return join(home, '.claude-board', 'opencode2-seats', seatKey(machine, pane));
}

export const MAX_OPENCODE2_RULE_BYTES = 256 * 1024;
export type VettedRule = { name: string; realPath: string; content: Buffer };
export type SkippedRule = { path: string; reason: string };
export type RepoRulesOptions = {
  maxBytes?: number;
  hasGit?: (d: string) => boolean;
  onSkip?: (skip: SkippedRule) => void;
  /** Test hook invoked right after openSync(real) and before the post-open realpath + device/inode re-check. */
  afterOpen?: (candidate: string, real: string) => void;
};

const lstatSafe = (p: string) => { try { return lstatSync(p); } catch { return null; } };
function isInsideDir(rootReal: string, targetReal: string, win32 = process.platform === 'win32'): boolean {
  const norm = (p: string) => (win32 ? p.toLowerCase() : p);
  const rel = relative(norm(rootReal), norm(targetReal));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel);
}
function readVettedFile(
  candidate: string, real: string, rootReal: string, maxBytes: number, win32: boolean,
  afterOpen?: (candidate: string, real: string) => void,
): { ok: true; content: Buffer } | { ok: false; reason: string } {
  let fd: number;
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  try { fd = openSync(real, flags); } catch (e) {
    return { ok: false, reason: `cannot be opened (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})` };
  }
  try {
    afterOpen?.(candidate, real);
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile()) return { ok: false, reason: 'not a regular file' };
    if (st.nlink > 1n) return { ok: false, reason: `hard link (nlink=${st.nlink})` };
    if (st.size > BigInt(maxBytes)) return { ok: false, reason: `over ${Math.round(maxBytes / 1024)} KB` };
    // #5066: re-resolve and verify containment + device/inode identity against the open descriptor to stop TOCTOU swaps
    let realAfter: string;
    try { realAfter = realpathSync(candidate); } catch {
      return { ok: false, reason: 'changed while opening (no longer resolves)' };
    }
    if (!isInsideDir(rootReal, realAfter, win32)) {
      return { ok: false, reason: 'changed while opening (outside repo root)' };
    }
    let post: ReturnType<typeof lstatSync>;
    try { post = lstatSync(realAfter, { bigint: true }); } catch {
      return { ok: false, reason: 'changed while opening (cannot be checked)' };
    }
    if (!post.isFile() || post.nlink > 1n || post.dev !== st.dev || post.ino !== st.ino) {
      return { ok: false, reason: 'changed while opening (device/inode mismatch)' };
    }
    const buf = Buffer.allocUnsafe(Math.min(Number(st.size), maxBytes) + 1);
    let total = 0;
    while (total <= maxBytes) {
      const n = readSync(fd, buf, total, buf.length - total, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) return { ok: false, reason: `over ${Math.round(maxBytes / 1024)} KB` };
      if (total === buf.length) {
        const probe = Buffer.allocUnsafe(1);
        if (readSync(fd, probe, 0, 1, null) > 0) return { ok: false, reason: `over ${Math.round(maxBytes / 1024)} KB` };
        break;
      }
    }
    return { ok: true, content: buf.subarray(0, total) };
  } catch (e) {
    return { ok: false, reason: `cannot be read (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})` };
  } finally { try { closeSync(fd); } catch {} }
}

/** Repo-local instruction files (AGENTS.md preferred over CLAUDE.md per folder, from git root down to cwd) vetted for
 *  realpath containment inside the repo root, single link count (nlink <= 1), post-open device/inode identity, and a
 *  256 KB size cap, so realPrepareSeatConfig can copy the vetted bytes into the fenced per-seat folder (#4971, #5066). */
export function opencode2RepoRules(cwd: string, opts: RepoRulesOptions = {}): VettedRule[] {
  const maxBytes = opts.maxBytes ?? MAX_OPENCODE2_RULE_BYTES;
  const hasGit = opts.hasGit ?? ((d: string) => existsSync(join(d, '.git')));
  const chain: string[] = [];
  let cur = resolve(cwd), foundGit = false;
  while (true) {
    chain.push(cur);
    if (hasGit(cur)) { foundGit = true; break; }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const dirs = foundGit ? chain.reverse() : [resolve(cwd)];
  let rootReal: string;
  try { rootReal = realpathSync(dirs[0]!); } catch { return []; }
  const win32 = process.platform === 'win32';
  const seen = new Set<string>();
  const skip = (path: string, reason: string) => { opts.onSkip?.({ path, reason }); return null; };
  const vet = (candidate: string): VettedRule | null => {
    let real: string;
    try { real = realpathSync(candidate); } catch (e) {
      return skip(candidate, `cannot be resolved (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`);
    }
    if (!isInsideDir(rootReal, real, win32)) return skip(candidate, 'outside repo root');
    const key = win32 ? real.toLowerCase() : real;
    if (seen.has(key)) return null;
    const res = readVettedFile(candidate, real, rootReal, maxBytes, win32, opts.afterOpen);
    if (!res.ok) return skip(candidate, res.reason);
    seen.add(key);
    return { name: basename(candidate), realPath: real, content: res.content };
  };
  const out: VettedRule[] = [];
  for (const d of dirs) {
    const agents = join(d, 'AGENTS.md'), claude = join(d, 'CLAUDE.md');
    const stA = lstatSafe(agents), stC = lstatSafe(claude);
    // An AGENTS.md directory does not hide a valid CLAUDE.md (#5066)
    const picked = stA && !stA.isDirectory() ? vet(agents) : stC && !stC.isDirectory() ? vet(claude) : null;
    if (picked) out.push(picked);
  }
  return out;
}

/** How the check below reads the disk. null: not there. A throw: there, and it cannot be read. */
export type ConfigDisk = { text(path: string): string | null; names(folder: string): string[] | null };
const orGone = <T>(read: () => T): T | null => {
  try { return read(); } catch (e) {
    if (['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) return null;
    throw e;
  }
};
export const realDisk: ConfigDisk = {
  text: (path) => orGone(() => readFileSync(path, 'utf8')),
  names: (folder) => orGone(() => readdirSync(folder)),
};
const MAX_CONFIG = 256 * 1024;
// OpenCode takes comments and trailing commas in its config. Strings stay as they are; a comment or a string left open
// runs to its end, so each pattern reads the text once, and what is left then does not parse
const COMMENTS = /("(?:[^"\\\n]|\\.)*"?)|\/\/[^\n\r]*|\/\*[\s\S]*?(?:\*\/|$)/g;
const TRAILING_COMMAS = /("(?:[^"\\\n]|\\.)*"?)|,(?=\s*[}\]])/g;
const jsonc = (text: string): unknown => JSON.parse(text.replace(/^\uFEFF/, '').replace(COMMENTS, (_, s) => s ?? ' ').replace(TRAILING_COMMAS, (_, s) => s ?? ''));
// what a file manager leaves behind
const NOT_PLUGINS = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

/** What a seat's files would give a 2.x server besides the board's two plugin files, one line each. Read:
 *  opencode.json[c] in the seat's folder and every folder above it, and in each .opencode there, in the home's, the config
 *  folder and the machine's; and every file in a plugin or plugins folder of those OpenCode folders (2.2.0, seen live;
 *  the home's and the machine's are read here whether or not a build reads them). A file or folder that cannot be read or
 *  checked is a line too. The server watches these folders: what arrives after the start is not seen here */
export function opencode2FilesFound(cwd: string, env: NodeJS.ProcessEnv, disk: ConfigDisk = realDisk, platform: NodeJS.Platform = process.platform): string[] {
  const win32 = platform === 'win32';
  const { home, folder: own, board } = opencode2Home(env, win32);
  const machine = win32 ? join(env.ProgramData || env.PROGRAMDATA || 'C:\\ProgramData', 'opencode')
    : platform === 'darwin' ? '/Library/Application Support/opencode' : '/etc/opencode';
  const allowed = new Set(board.map((f) => comparable(f, win32)));
  const above = (dir: string): string[] => (dirname(dir) === dir ? [dir] : [dir, ...above(dirname(dir))]);
  const folders = above(resolve(cwd));
  // plugins: an OpenCode folder, whose plugin folders load too
  const places = [...folders.map((f) => ({ folder: f, plugins: false })),
    ...[...folders.map((f) => join(f, '.opencode')), join(home, '.opencode'), own, machine].map((f) => ({ folder: f, plugins: true }))];
  const found: string[] = [], seen = new Set<string>();
  const unreadable = (path: string, e: unknown) => found.push(`${shown(path)} cannot be read (${(e as Error).message.slice(0, 80)})`);
  for (const { folder, plugins } of places) {
    const key = `${plugins} ${comparable(folder, win32)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const file of ['opencode.json', 'opencode.jsonc', 'cli.json', 'cli.jsonc', 'tui.json', 'tui.jsonc'].map((f) => join(folder, f))) {
      let text: string | null;
      try { text = disk.text(file); } catch (e) { unreadable(file, e); continue; }
      if (text === null) continue;
      let config: unknown;
      try { config = text.length > MAX_CONFIG ? null : jsonc(text); } catch { config = null; }
      // a key with a { could be filled in by OpenCode into any name
      if (!config || typeof config !== 'object' || Array.isArray(config) || Object.keys(config).some((k) => k.includes('{'))) {
        found.push(`${shown(file)} cannot be checked (not a JSON object, over ${MAX_CONFIG / 1024} KB, or a key that is filled in)`);
        continue;
      }
      for (const name of ['plugins', 'plugin']) {
        const listed = (config as Record<string, unknown>)[name];
        if (listed === undefined) continue;
        for (const entry of Array.isArray(listed) ? listed : [listed]) found.push(`${shown(entry)} listed in ${shown(file)}`);
      }
    }
    if (!plugins) continue;
    for (const dir of ['plugin', 'plugins'].map((f) => join(folder, f))) {
      let names: string[] | null;
      try { names = disk.names(dir); } catch (e) { unreadable(dir, e); continue; }
      for (const name of names ?? []) {
        if (!NOT_PLUGINS.has(name) && !allowed.has(comparable(join(dir, name), win32))) found.push(`${shown(join(dir, name))} is in a plugin folder`);
      }
    }
  }
  return found;
}

/** A plugin's code runs as soon as the server loads it, so a 2.x seat's files are read before there is a server. Null
 *  when they give it nothing but the board's two files, else what to remove. */
export function opencode2FilesRefusal(cwd: string, env: NodeJS.ProcessEnv, disk: ConfigDisk = realDisk, platform: NodeJS.Platform = process.platform): string | null {
  const found = opencode2FilesFound(cwd, env, disk, platform);
  if (!found.length) return null;
  return `OpenCode 2.x would load more than the board's guard from this seat's files, and a plugin's code runs inside the server as soon as it loads: ${listing(found)}. Remove each entry or file named (or repair the one that cannot be read), then start the seat again`;
}

/** The 2.x builds someone has watched call the guard's hook for a tool call (a blocked write, then a call that ran). The
 *  marker below shows the hook is in, not that OpenCode calls it, so a new build is added only after the same check. */
export const OPENCODE2_ACCEPTED: readonly string[] = ['2.2.0'];
/** The flags `cli/agents/opencode2-launch.ts` passes to the real `opencode2` TUI (checked by `cb doctor` against `--help`). */
export const OPENCODE2_TUI_FLAGS: readonly string[] = ['--server', '--session', '--auto'];

/** `opencode2 --version` prints one line, `opencode v<version>`. Anything else is refused. */
export function opencode2VersionRefusal(printed: string): string | null {
  const version = /^opencode v(\S+)$/.exec(printed.trim())?.[1];
  if (version !== undefined && OPENCODE2_ACCEPTED.includes(version)) return null;
  return `this OpenCode 2.x build is not accepted (--version printed ${JSON.stringify(printed.trim().slice(0, 80))}; accepted: ${OPENCODE2_ACCEPTED.join(', ')}): check that it runs the guard's hook, then add it to OPENCODE2_ACCEPTED`;
}

/** A plugin runs inside the server, with the seat's sign-in in its reach, so a 2.x seat starts with the built-in ones and
 *  the board's own files (`ours`, full paths: an id is whatever a plugin calls itself) and nothing else. `config` is the
 *  answer of GET /api/config, `plugins` that of GET /api/plugin. Any plugin a config lists counts, loaded or not: a
 *  package is fetched after the boot, so the server's plugin list may not hold it yet. Null when there is none; an answer
 *  that cannot be read refuses. This reads what a server has already loaded: it stops the seat, not the plugin's first run */
export function opencode2PluginRefusal(config: unknown, plugins: unknown, ours: readonly string[], win32 = process.platform === 'win32'): string | null {
  const list = (plugins as { data?: unknown } | null)?.data;
  if (!Array.isArray(config) || !Array.isArray(list)) return 'could not read which plugins and config files the server loaded';
  const allowed = new Set(ours.map((f) => comparable(f, win32)));
  const extra: string[] = [];
  for (const file of config as { path?: unknown; info?: { plugins?: unknown; plugin?: unknown } }[]) {
    for (const key of ['plugins', 'plugin'] as const) {
      const listed = file?.info?.[key];
      if (listed === undefined) continue;
      for (const entry of Array.isArray(listed) ? listed : [listed]) extra.push(`${shown(entry)} listed in ${shown(file.path)}`);
    }
  }
  for (const p of list as { id?: unknown; source?: { type?: unknown; path?: unknown; package?: unknown } }[]) {
    const source = p?.source;
    if (source?.type === 'builtin' || (source?.type === 'local' && typeof source.path === 'string' && allowed.has(comparable(source.path, win32)))) continue;
    extra.push(`${shown(p?.id)} from ${shown(source?.path ?? source?.package ?? source)}`);
  }
  if (!extra.length) return null;
  return `it loads plugins besides the built-in ones and the board's guard, and a plugin runs inside the server, with this seat's sign-in in its reach: ${listing(extra)}. Remove each entry from the config file named, or the plugin file, then start the seat again`;
}

/** Whether the guard plugin inside this launch's agent wrote its proof (kit/guard/opencode-plugin-v2.js prove()): the
 *  marker file holds the nonce the launch put in its env. No file, another nonce or unreadable text: not proven. */
export function guardProven(marker: string, nonce: string): boolean {
  if (!nonce) return false;
  try { return JSON.parse(readFileSync(marker, 'utf8'))?.nonce === nonce; } catch { return false; }
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
const auth = (ep: OpencodeEndpoint) => 'Basic ' + Buffer.from(`${ep.username || 'opencode'}:${ep.password}`).toString('base64');
const base = (ep: OpencodeEndpoint) => `http://127.0.0.1:${ep.port}`;
const TIMEOUT = 5000;

/** The OpenCode 2.x adapter (#4817 slice 2). Launched through herdr `--kind opencode` via the PATH shim
 *  (`kit/seat/opencode2-bin/opencode` -> `cli/agents/opencode2-launch.ts`), which starts a private `opencode2 serve --stdio`,
 *  checks the files and the guard's in-server proof before creating a session, writes the 0600 endpoint file (with the
 *  session id), and runs the TUI attached to it. Only the server and TUI get the password. */
export function makeOpencode2Adapter(f: Fetch = (u, i) => fetch(u, i), readEp: typeof readOpencodeEndpoint = readOpencodeEndpoint, rule?: FreellmRule | null): AgentAdapter {
  const call = (ep: OpencodeEndpoint, path: string, init: RequestInit = {}) =>
    f(base(ep) + path, { ...init, redirect: 'error', headers: { authorization: auth(ep), 'content-type': 'application/json', ...(init.headers as object) }, signal: AbortSignal.timeout(TIMEOUT) });

  return {
    kind: 'opencode2',
    relayStart: 'pane-prestart',

    buildLaunch(l: LaunchInput) {
      checkedEffort('opencode2', l.name, l.effort);
      const model = l.model ?? '';
      if (!model || !OPENCODE_MODEL.test(model)) throw new Error(`opencode2 model must be provider/model (got ${JSON.stringify(l.model)})`);
      const cwd = normalizeAbs(l.cwd);
      if (!cwd) throw new Error(`opencode2 launch needs an absolute cwd (got ${JSON.stringify(l.cwd)})`);
      if (model.startsWith('freellmapi/')) { const r = freellmRefusal(cwd, rule === undefined ? loadFreellmRule() : rule); if (r) throw new Error(r); }
      const raw = withNoPrompt(opencodeEnv(l.env));
      const port = Number(raw.CB_OPENCODE_PORT);
      if (!validPort(port)) throw new Error('opencode2 launch needs env CB_OPENCODE_PORT (1024-65535)');
      if (Object.keys(raw).some((k) => /^OPENCODE_(?:SERVER_)?PASSWORD$/i.test(k))) {
        throw new Error('opencode2 launch refuses OPENCODE_PASSWORD / OPENCODE_SERVER_PASSWORD in its env: the launch env goes on herdr\'s argv; the launcher makes the password for the server and TUI only');
      }
      const env = Object.fromEntries(Object.entries(raw).filter(([k]) => {
        const u = k.toUpperCase();
        return !u.startsWith('OPENCODE_') || OPENCODE2_ENV_ALLOW.has(u);
      }));
      return {
        kind: 'opencode',
        args: [cwd, '--port', String(port), '--model', model],
        env: { ...env, OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: '1', OPENCODE_DISABLE_AUTOUPDATE: '1' },
        prestart: { args: [] },
      };
    },

    // 2.x API (seen live on 2.2.0): POST /api/session/<id>/prompt with { text }; session id comes from the endpoint file.
    async deliver(seat: SeatHandle, text: string) {
      const ep = readEp(seat.machine, seat.pane);
      if (!ep) throw new Error('no opencode2 endpoint for this seat');
      if (!ep.session) throw new Error('opencode2 endpoint has no session id');
      const r = await call(ep, `/api/session/${encodeURIComponent(ep.session)}/prompt`, { method: 'POST', body: JSON.stringify({ text }) });
      if (!r.ok) throw new Error(`opencode2 prompt answered ${r.status}`);
    },

    // Never /global/health (2.x answers 200 with its web app HTML on unknown paths). Check the seat's session on /api:
    // 401/403/404 or an HTML page is dead; an API JSON answer (or 5xx from our server) or a timeout is alive.
    async isAlive(seat) {
      const ep = readEp(seat.machine, seat.pane);
      if (!ep || !ep.session) return false;
      try {
        const r = await call(ep, `/api/session/${encodeURIComponent(ep.session)}`);
        if (r.status === 401 || r.status === 403 || r.status === 404) return false;
        if (r.ok && /text\/html/i.test(r.headers.get('content-type') ?? '')) return false;
        return true;
      } catch (e) {
        const n = (e as any)?.name;
        return n === 'TimeoutError' || n === 'AbortError';
      }
    },

    sessionId(seat) {
      return readEp(seat.machine, seat.pane)?.session ?? null;
    },

    readStatus: (seat, herdrAgent) => opencodeAdapter.readStatus(seat, herdrAgent),
    close: (seat, run) => opencodeAdapter.close(seat, run),
    atQuotaBanner: (paneTail) => opencodeAdapter.atQuotaBanner(paneTail),
    detectQuotaStop: (seat, herdrAgent, paneTail) => opencodeAdapter.detectQuotaStop(seat, herdrAgent, paneTail),

    guardInstallSpec(boardDir) {
      const t = 'shell|edit|write|patch|apply_patch|multiedit|read|grep|glob|list|question';
      return {
        targetPath: '~/.config/opencode/plugins/cb-guard-v2.js',
        shimFile: `${boardDir.replace(/[\/\\]+$/, '')}/kit/guard/shim-opencode.mjs`,
        matchers: { win32: t, darwin: t, linux: t },
        notes: 'A 2.x {id, setup} plugin whose ctx.tool.hook("execute.before") runs the shim, throws Error(reason) on {"decision":"block"} or any shim failure, and writes its launch proof marker once hooked and self-tested',
      };
    },

    userRulesFile: (home, env) => opencodeAdapter.userRulesFile(home, env),
    instructionMapping: (launch) => opencodeAdapter.instructionMapping(launch),

    trustSpec() {
      return { dialogHint: 'none expected: OpenCode 2.x has no folder-trust dialog (--auto answers permission prompts)', extraArgs: [] };
    },

    disableAskSpec: () => opencodeAdapter.disableAskSpec(),

    cliFlags: OPENCODE2_TUI_FLAGS,
    mcpGate: 'no enabled "mcp" entry in the OpenCode config the seat loads on its machine (the seat runs on an isolated per-seat config folder, plus ' +
      "any repo opencode.json[c]; check: opencode2 mcp list from the seat's folder lists none): " +
      'OpenCode 2.x has no per-run MCP off flag (the launcher allow-lists OPENCODE_* env)',
    mcpOff() {
      return {
        args: [],
        env: {},
        note: 'nothing is added to the launch; the launcher drops OPENCODE_CONFIG*, and the guard shim refuses unknown tools (including MCP tools) in a seat',
      };
    },
  };
}

export const opencode2Adapter: AgentAdapter = makeOpencode2Adapter();
