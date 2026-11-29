// What a 2.x seat needs before anything is delivered to it (#4817 slice 2). Pure: no database.
import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

// what a server or a file says goes to the pane quoted and cut, with one kind of slash
const shown = (v: unknown) => JSON.stringify(typeof v === 'string' ? v.replace(/\\/g, '/') : v ?? null).slice(0, 200);
const listing = (found: string[]) => `${found.slice(0, 5).join('; ')}${found.length > 5 ? `; and ${found.length - 5} more` : ''}`;
const comparable = (path: string, win32: boolean) => { const full = resolve(path).replace(/\\/g, '/'); return win32 ? full.toLowerCase() : full; };
/** The files the board's guard installer puts in the config folder's plugins folder: the only plugins a seat may have. */
const BOARD_PLUGINS = ['cb-guard.js', 'cb-guard-v2.js'];
/** Where the guard's installer put them, for a server with this env. */
export function opencode2Home(env: NodeJS.ProcessEnv, win32 = process.platform === 'win32') {
  const home = (win32 ? env.USERPROFILE : env.HOME) || homedir();
  const folder = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode');
  return { home, folder, board: BOARD_PLUGINS.map((f) => join(folder, 'plugins', f)) };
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
    for (const file of ['opencode.json', 'opencode.jsonc'].map((f) => join(folder, f))) {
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
  for (const file of config as { path?: unknown; info?: { plugins?: unknown } }[]) {
    const listed = file?.info?.plugins;
    if (listed === undefined) continue;
    for (const entry of Array.isArray(listed) ? listed : [listed]) extra.push(`${shown(entry)} listed in ${shown(file.path)}`);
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
