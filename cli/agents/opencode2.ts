// What a 2.x seat needs before anything is delivered to it (#4817 slice 2). Pure: no database.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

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
  const same = (p: string) => { const full = resolve(p).replace(/\\/g, '/'); return win32 ? full.toLowerCase() : full; };
  const allowed = new Set(ours.map(same));
  // these are the server's words, some from files in the seat's folder: quoted and cut before they reach the pane
  const shown = (v: unknown) => JSON.stringify(typeof v === 'string' ? v.replace(/\\/g, '/') : v ?? null).slice(0, 200);
  const extra: string[] = [];
  for (const file of config as { path?: unknown; info?: { plugins?: unknown } }[]) {
    const listed = file?.info?.plugins;
    if (listed === undefined) continue;
    for (const entry of Array.isArray(listed) ? listed : [listed]) extra.push(`${shown(entry)} listed in ${shown(file.path)}`);
  }
  for (const p of list as { id?: unknown; source?: { type?: unknown; path?: unknown; package?: unknown } }[]) {
    const source = p?.source;
    if (source?.type === 'builtin' || (source?.type === 'local' && typeof source.path === 'string' && allowed.has(same(source.path)))) continue;
    extra.push(`${shown(p?.id)} from ${shown(source?.path ?? source?.package ?? source)}`);
  }
  if (!extra.length) return null;
  return `it loads plugins besides the built-in ones and the board's guard, and a plugin runs inside the server, with this seat's sign-in in its reach: ${extra.slice(0, 5).join('; ')}${extra.length > 5 ? `; and ${extra.length - 5} more` : ''}. Remove each entry from the config file named, or the plugin file, then start the seat again`;
}

/** Whether the guard plugin inside this launch's agent wrote its proof (kit/guard/opencode-plugin-v2.js prove()): the
 *  marker file holds the nonce the launch put in its env. No file, another nonce or unreadable text: not proven. */
export function guardProven(marker: string, nonce: string): boolean {
  if (!nonce) return false;
  try { return JSON.parse(readFileSync(marker, 'utf8'))?.nonce === nonce; } catch { return false; }
}
