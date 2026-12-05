// The seat prestart helper (#4002 install gates). A non-Claude seat's pane dot-sources kit/seat/prestart.{sh,ps1} before
// herdr starts the agent there; the script drops the Claude-only env from the pane's own shell and then runs this file,
// as a child of that shell, so what it checks is the env the agent will inherit:
//   node seat-prestart.ts secret <machine> <pane> <port>   OpenCode: a new server password, written to the seat's 0600
//                                                            endpoint file and printed on stdout (the shell keeps it in
//                                                            OPENCODE_SERVER_PASSWORD: never on any argv or screen)
//   node seat-prestart.ts check <agent> <machine> <pane> <nonce>   prints cb-seat-ready:<nonce>, or
//                                    cb-seat-refused:<nonce>: <why>. squad up waits for that line (the nonce: never an older
//                                    line in the pane's scrollback) and closes the pane on anything else.
//                                    On ready it also starts the seat's relay (#4610; CB_SEAT_RELAY=off skips it).
// check refuses (fails closed) when the env still holds a Claude-only name, or the agent's guard would not run. The guard
// files are parsed, never substring-matched (review 70-I3): a PreToolUse entry whose matcher covers every tool the shim
// judges, and a command that is exactly node plus a shim that, with the core.mjs it loads, is byte for byte this board's
// kit/guard copy (#4551, review 70-M2); a hook file that repeats a key in one object is refused (70-M3). Codex also needs
// [features] hooks = true in its config.toml, no project config turning hooks off and no selected profile turning them
// off (70-M4); agy needs the seat folder trusted,
// since agy loads workspace hooks only after trust. Codex's hook trust is not checked: its launch passes
// --dangerously-bypass-hook-trust, so the installed hook always runs. Names only ever appear in a reason, never a value.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { GROK_MIN_TIMEOUT_S, codexHooksFeature, duplicateJsonKey, hookPath, readCodexToml, words } from '../../kit/guard/install.mjs';
import { HANDLED_TOOLS } from '../../kit/guard/shim-codex.mjs';
import { ASK_TOOLS, EDIT_TOOLS, READ_TOOLS, SHELL_TOOLS } from '../../kit/guard/shim-agy.mjs';
import { HANDLED_TOOLS as CURSOR_TOOLS } from '../../kit/guard/shim-cursor.mjs';
import { CURSOR_BIN, CURSOR_VERSION, grokPreseed } from './cursor.ts';
import { findOnPath, runCli, type SpawnSyncFn } from '../agent-flags.ts';
import { isClaudeOnly } from './env.ts';
import { readOpencodeEndpoint, writeOpencodeEndpoint } from './opencode.ts';
import { opencode2FilesRefusal, opencode2SeatConfigRoot } from './opencode2.ts';
import { PI_VERSION } from './pi.ts';

const read = (f: string) => { try { return readFileSync(f, 'utf8'); } catch { return null; } };
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const isFile = (f: string) => { try { return statSync(f).isFile(); } catch { return false; } };
const isAbs = (p: string) => /^(?:\/|[a-z]:[\\/])/i.test(p);

/** The matcher, read as an anchored regex, matches every name (anchored is the strict reading: a matcher that passes here
 *  also passes unanchored). Not a string, empty or not a regex: covers nothing. */
export function coversAll(matcher: unknown, names: readonly string[]): boolean {
  if (typeof matcher !== 'string' || !matcher) return false;
  let re: RegExp;
  try { re = new RegExp(`^(?:${matcher})$`); } catch { return false; }
  return names.every((n) => re.test(n));
}

// this board's own guard files: an installed shim must be these bytes (review 70-M2)
const KIT_GUARD = fileURLToPath(new URL('../../kit/guard/', import.meta.url));
const sha256 = (f: string) => { try { return createHash('sha256').update(readFileSync(f)).digest('hex'); } catch { return null; } };

/** The shim, and the core.mjs it loads, are byte for byte this board's kit/guard copies (review 70-M2: a lookalike folder
 *  or a link to a fake passed on names alone). core.mjs is read beside the shim's REAL path: node resolves the shim's
 *  ./core.mjs from there, so a link to a real shim beside a fake core is caught too. */
export function sameAsKitGuard(file: string, shim: string, kit = KIT_GUARD): boolean {
  let real: string;
  try { real = realpathSync(file); } catch { return false; }
  const a = sha256(real), b = sha256(join(dirname(real), 'core.mjs'));
  return a !== null && b !== null && a === sha256(join(kit, shim)) && b === sha256(join(kit, 'core.mjs'));
}

/** The hook command runs exactly `node <shim>`: two words, the first node (an absolute file unless bareNode: a bare node
 *  missing from PATH fails the hook, which Codex treats as allow, while agy treats it as deny), the second an absolute,
 *  existing file named `shim` that, with the core.mjs it loads, is this board's kit/guard copy. Anything else (an echo, a
 *  chain, a missing file, a stale or changed copy) is not the guard. */
export function runsShim(command: unknown, shim: string, o: { bareNode?: boolean; platform?: NodeJS.Platform; home?: string } = {}): boolean {
  if (typeof command !== 'string') return false;
  const win = (o.platform ?? process.platform) === 'win32', home = o.home ?? homedir();
  const w: string[] = words(command);
  if (w.length !== 2) return false;
  const [exe, file] = w.map((x) => hookPath(x, win, home) as string) as [string, string];
  if (!/^node(?:\.exe)?$/i.test(basename(exe))) return false;
  if (isAbs(exe) ? !isFile(exe) : !(o.bareNode && exe === basename(exe))) return false;
  return isAbs(file) && basename(file).toLowerCase() === shim && isFile(file) && sameAsKitGuard(file, shim);
}

// duplicateJsonKey (review 70-M3), readCodexToml and codexHooksFeature (review 70-M4) live in kit/guard/install.mjs
// (#4609), so the guard installer and this check read hooks.json and config.toml alike.
export { codexHooksFeature, duplicateJsonKey, readCodexToml };

const hookEntries = (list: unknown) => (Array.isArray(list) ? list.filter(isObject) : []);
const runs = (e: Record<string, unknown>, shim: string, o: Parameters<typeof runsShim>[2]) =>
  e.enabled !== false && hookEntries(e.hooks).some((h) => (h.type === undefined || h.type === 'command') && h.enabled !== false && runsShim(h.command, shim, o));

/** A hook file's JSON, or a refusal when it repeats a key in one object (review 70-M3). Unreadable or not JSON: null doc. */
function hookFile(f: string, what: string): { doc: unknown; refusal: string | null } {
  const text = read(f);
  let doc: unknown = null;
  try { doc = text === null ? null : JSON.parse(text); } catch { return { doc: null, refusal: null }; }
  const dup = text === null ? null : duplicateJsonKey(text);
  return { doc, refusal: dup === null ? null : `${what} repeats the key "${dup.slice(0, 40)}" in one object, so the agent and this check could read different hooks: keep one` };
}

function codexRefusal(env: NodeJS.ProcessEnv, cwd: string, home: string, platform: NodeJS.Platform): string | null {
  const dir = env.CODEX_HOME || join(home, '.codex');
  const user = readCodexToml(read(join(dir, 'config.toml')) ?? ''), seat = readCodexToml(read(join(cwd, '.codex', 'config.toml')) ?? '');
  if (user.hooks !== true) return 'the Codex config.toml does not set [features] hooks = true, so no hook (the guard included) would run';
  if (seat.hooks === false) return 'the seat folder\'s .codex/config.toml turns Codex hooks off, so the guard would not run';
  // review 70-M4: a profile = "<name>" at the top of either file makes that profile's features win
  for (const name of [user.profile, seat.profile]) {
    if (name !== undefined && (user.profiles.get(name) === false || seat.profiles.get(name) === false)) {
      return 'the Codex profile that config.toml selects (profile = ...) sets [profiles.<name>.features] hooks = false, so the guard would not run';
    }
  }
  const want = platform === 'win32' ? HANDLED_TOOLS : HANDLED_TOOLS.filter((t: string) => t !== 'PowerShell');
  const { doc, refusal } = hookFile(join(dir, 'hooks.json'), 'the Codex hooks.json');
  if (refusal) return refusal;
  const pre = isObject(doc) && isObject(doc.hooks) ? hookEntries(doc.hooks.PreToolUse) : [];
  if (!pre.some((e) => coversAll(e.matcher, want) && runs(e, 'shim-codex.mjs', { platform, home }))) {
    return `no PreToolUse hook in the Codex hooks.json whose matcher covers ${want.join(', ')} and whose command is an absolute node running this board's kit/guard/shim-codex.mjs (the same bytes, with its core.mjs): install or reinstall the guard`;
  }
  return null;
}

// Every tool shim-agy judges, plus a name it has never seen: its hook is a catch-all, since it denies what it does not list.
const AGY_PROBE = [...SHELL_TOOLS, ...EDIT_TOOLS, ...READ_TOOLS, ...ASK_TOOLS, 'cb_unlisted_tool_probe'];
function agyHookRefusal(cwd: string, home: string, platform: NodeJS.Platform): string | null {
  const { doc, refusal } = hookFile(join(cwd, '.agents', 'hooks.json'), 'the seat folder\'s .agents/hooks.json');
  if (refusal) return refusal;
  const groups = isObject(doc) ? Object.values(doc).filter(isObject).filter((g) => g.enabled !== false) : [];
  const ok = groups.some((g) => hookEntries(g.PreToolUse).some((e) => coversAll(e.matcher, AGY_PROBE) && runs(e, 'shim-agy.mjs', { bareNode: true, platform, home })));
  return ok ? null : 'no enabled PreToolUse hook in the seat folder\'s .agents/hooks.json with a catch-all matcher whose command is node running this board\'s kit/guard/shim-agy.mjs (the same bytes, with its core.mjs): install or reinstall the guard';
}

const OPENCODE_SHIM_RE = /["'\x60]([^"'\x60\r\n]*shim-opencode\.mjs)["'\x60]/g;

/** The OpenCode plugin is the board's cb-guard.js: it registers tool.execute.before and shell.env (#4892: it empties the
 *  server password in the seat's shells, so an older plugin is refused), and runs this board's shim-opencode.mjs
 *  (a quoted absolute path in its source; the same bytes as kit/guard's, with its core.mjs, review 70-M2). Files in the plugins folder load without a config entry. */
function opencodePluginRefusal(env: NodeJS.ProcessEnv, home: string, platform: NodeJS.Platform): string | null {
  const src = read(join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode', 'plugins', 'cb-guard.js'));
  if (src === null) return 'no cb-guard plugin in the OpenCode plugins folder: install the guard first';
  const win = platform === 'win32';
  const shims = [...src.matchAll(OPENCODE_SHIM_RE)].map((m) => hookPath(m[1]!, win, home) as string);
  const hooked = /tool\.execute\.before/.test(src) && /["']shell\.env["']\s*:/.test(src);
  const ok = hooked && shims.some((f) => isAbs(f) && isFile(f) && sameAsKitGuard(f, 'shim-opencode.mjs'));
  return ok ? null : 'the OpenCode cb-guard plugin does not register tool.execute.before and shell.env with this board\'s kit/guard/shim-opencode.mjs (the same bytes, with its core.mjs): reinstall the guard';
}

/** The OpenCode 2.x plugin is the board's cb-guard-v2.js: it registers execute.before on tool.hook, writes its launch
 *  proof marker (CB_GUARD_MARKER / CB_GUARD_NONCE), and runs this board's shim-opencode.mjs (same bytes as kit/guard's,
 *  with its core.mjs). Also checks the seat's OpenCode config and plugin folders before any 2.x server starts (#4817). */
function opencode2PluginRefusal(env: NodeJS.ProcessEnv, cwd: string, home: string, machine: string, pane: string, platform: NodeJS.Platform): string | null {
  const src = read(join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode', 'plugins', 'cb-guard-v2.js'));
  if (src === null) return 'no cb-guard-v2 plugin in the OpenCode plugins folder: install the guard first';
  const win = platform === 'win32';
  const shims = [...src.matchAll(OPENCODE_SHIM_RE)].map((m) => hookPath(m[1]!, win, home) as string);
  const hooked = /tool\.hook\s*\(\s*["']execute\.before["']/.test(src) && /CB_GUARD_MARKER/.test(src) && /CB_GUARD_NONCE/.test(src);
  const ok = hooked && shims.some((f) => isAbs(f) && isFile(f) && sameAsKitGuard(f, 'shim-opencode.mjs'));
  if (!ok) return 'the OpenCode 2.x cb-guard-v2 plugin does not register execute.before with proof and this board\'s kit/guard/shim-opencode.mjs (the same bytes, with its core.mjs): reinstall the guard';
  // The seat runs on a board-made per-seat XDG_CONFIG_HOME (PR 263), so owner global cli.json/plugins never load in it
  const seatHomeEnv = { ...env, HOME: home, USERPROFILE: home };
  const seatCfgRoot = opencode2SeatConfigRoot(seatHomeEnv, machine, pane, win);
  return opencode2FilesRefusal(cwd, { ...seatHomeEnv, XDG_CONFIG_HOME: seatCfgRoot }, undefined, platform);
}

function readJsonStringAt(src: string, pos: number): { value: string; end: number } | null {
  if (src[pos] !== '"') return null;
  for (let i = pos + 1; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === '\\') { i++; continue; }
    if (ch === '"') {
      try {
        const v = JSON.parse(src.slice(pos, i + 1));
        return typeof v === 'string' ? { value: v, end: i + 1 } : null;
      } catch { return null; }
    }
  }
  return null;
}

/** Verifies that `src` is byte for byte `tpl` with `"__CB_NODE__"` and `"__CB_SHIM__"` replaced by JSON string literals. */
function matchPiExtension(tpl: string, src: string): { nodes: string[]; shims: string[] } | null {
  const marks: { pos: number; len: number; kind: 'node' | 'shim' }[] = [];
  for (const [m, kind] of [['"__CB_NODE__"', 'node'], ['"__CB_SHIM__"', 'shim']] as const) {
    let at = tpl.indexOf(m);
    while (at >= 0) { marks.push({ pos: at, len: m.length, kind }); at = tpl.indexOf(m, at + m.length); }
  }
  marks.sort((a, b) => a.pos - b.pos);
  const nodes: string[] = [], shims: string[] = [];
  let tPos = 0, sPos = 0;
  for (const m of marks) {
    const staticPart = tpl.slice(tPos, m.pos);
    if (!src.startsWith(staticPart, sPos)) return null;
    sPos += staticPart.length;
    const lit = readJsonStringAt(src, sPos);
    if (!lit) return null;
    if (m.kind === 'node') nodes.push(lit.value); else shims.push(lit.value);
    sPos = lit.end;
    tPos = m.pos + m.len;
  }
  if (src.slice(sPos) !== tpl.slice(tPos)) return null;
  return nodes.length > 0 && shims.length > 0 ? { nodes, shims } : null;
}

type PiVersionProbe = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => { ok: true; version: string } | { ok: false; error: string };
function defaultPiVersion(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): { ok: true; version: string } | { ok: false; error: string } {
  const file = findOnPath('pi', env, platform);
  if (!file) return { ok: false, error: 'not found on PATH' };
  const [r] = runCli(file, ['--version'], 10_000, { ...env, PI_OFFLINE: '1' }, spawnSync as unknown as SpawnSyncFn);
  if (r!.error) return { ok: false, error: r!.error };
  if (r!.status !== 0) return { ok: false, error: `exit ${r!.status}` };
  const version = `${r!.out}\n${r!.err}`.split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? '';
  return version ? { ok: true, version } : { ok: false, error: 'printed no version' };
}

/** Exact project-local .pi entries that Pi 1.7.0 treats as requiring trust (dist/core/trust-manager.js:8-17). */
export const PI_PROJECT_FILES = [
  'settings.json',
  'mcp.json',
  'extensions',
  'skills',
  'prompts',
  'themes',
  'SYSTEM.md',
  'APPEND_SYSTEM.md',
] as const;
const PI_PROJECT_FILES_LOWER = new Set(PI_PROJECT_FILES.map((n) => n.toLowerCase()));

type LstatFn = (p: string) => { isSymbolicLink(): boolean };
type StatFn = (p: string) => unknown;
type ReaddirFn = (p: string) => string[];
type PathProbe = { state: 'present'; isLink: boolean } | { state: 'missing' } | { state: 'error'; code: string };

function probePath(p: string, lstatFn: LstatFn): PathProbe {
  try {
    return { state: 'present', isLink: Boolean(lstatFn(p).isSymbolicLink()) };
  } catch (e: any) {
    const code = e?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { state: 'missing' };
    return { state: 'error', code: String(code || e?.message || 'stat failed') };
  }
}

/** #4964, #5001: a Pi seat refuses to start unless this board's Pi guard (pi-extension.js, shim-pi.mjs, core.mjs) is
 *  installed and matches byte for byte, the seat folder (and ancestors for .agents/skills, excluding trusted ~/.agents/skills)
 *  holds no project-local Pi resource that requires trust (Pi 1.7.0 trust-manager.js:8-17,166), Pi's global settings.json
 *  sets neither shellCommandPrefix nor shellPath, and the pinned Pi version is installed. Fail closed by name, including on
 *  stat errors (EACCES/EPERM). */
export function piRefusal(
  env: NodeJS.ProcessEnv,
  cwd: string,
  home: string,
  platform: NodeJS.Platform,
  o: { kit?: string; probeVersion?: PiVersionProbe; lstat?: LstatFn; stat?: StatFn; readdir?: ReaddirFn } = {},
): string | null {
  const kit = o.kit ?? KIT_GUARD;
  const lstatFn: LstatFn = o.lstat ?? ((p) => lstatSync(p));
  const statFn: StatFn = o.stat ?? ((p) => statSync(p));
  const readdirFn: ReaddirFn = o.readdir ?? ((p) => readdirSync(p));
  const tpl = read(join(kit, 'pi-extension.js'));
  if (tpl === null || sha256(join(kit, 'shim-pi.mjs')) === null) {
    return 'the Pi guard (kit/guard/pi-extension.js and kit/guard/shim-pi.mjs) is not in this board checkout yet: cannot start a Pi seat unguarded';
  }
  const installed = join(home, '.claude-board', 'guard', 'pi-extension.js');
  const src = read(installed);
  if (src === null) return 'no Pi guard extension at ~/.claude-board/guard/pi-extension.js: install the guard first (node kit/guard/install.mjs --agents pi)';
  const win = platform === 'win32';
  const matched = matchPiExtension(tpl, src);
  if (!matched || !/tool_call/.test(src) || !/user_bash/.test(src)) {
    return 'the installed Pi guard extension (~/.claude-board/guard/pi-extension.js) does not match this board\'s kit/guard/pi-extension.js: reinstall the guard (node kit/guard/install.mjs --agents pi)';
  }
  const nodesOk = matched.nodes.every((n) => {
    const exe = hookPath(n, win, home) as string;
    return isAbs(exe) && /^node(?:\.exe)?$/i.test(basename(exe)) && isFile(exe);
  });
  const shimsOk = matched.shims.every((s) => {
    const file = hookPath(s, win, home) as string;
    return isAbs(file) && basename(file).toLowerCase() === 'shim-pi.mjs' && isFile(file) && sameAsKitGuard(file, 'shim-pi.mjs', kit);
  });
  if (!nodesOk || !shimsOk) {
    return 'the installed Pi guard extension does not run this board\'s kit/guard/shim-pi.mjs (the same bytes, with its core.mjs) through an absolute node: reinstall the guard (node kit/guard/install.mjs --agents pi)';
  }
  const localPi = join(cwd, '.pi');
  const piDirProbe = probePath(localPi, lstatFn);
  if (piDirProbe.state === 'error') {
    return `cannot check project .pi folder (${piDirProbe.code}): fix the permissions on ${localPi} or start the seat in a clean worktree`;
  }
  if (piDirProbe.state === 'present') {
    if (piDirProbe.isLink) {
      try { statFn(localPi); } catch (e: any) {
        return `the seat folder holds an unusable .pi link (${e?.code || 'unreadable'}): remove the broken .pi link from the seat folder or start the seat in a clean worktree`;
      }
    }
    for (const name of PI_PROJECT_FILES) {
      const p = probePath(join(localPi, name), lstatFn);
      if (p.state === 'error') {
        return `cannot check project-local Pi path .pi/${name} (${p.code}): fix the permissions on .pi/${name} or start the seat in a clean worktree`;
      }
      if (p.state === 'present') {
        return `the seat folder holds project-local Pi files (.pi/${name}): remove .pi/${name} from the seat folder or start the seat in a clean worktree`;
      }
    }
    // Catch case variants on case-sensitive filesystems (e.g. System.md, SETTINGS.JSON) too.
    let entries: string[] = [];
    try { entries = readdirFn(localPi); } catch (e: any) {
      if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') {
        return `cannot read project .pi folder (${e?.code || 'unreadable'}): fix the permissions on ${localPi} or start the seat in a clean worktree`;
      }
    }
    for (const entry of entries) {
      if (PI_PROJECT_FILES_LOWER.has(entry.toLowerCase())) {
        return `the seat folder holds project-local Pi files (.pi/${entry}): remove .pi/${entry} from the seat folder or start the seat in a clean worktree`;
      }
    }
  }
  // Ancestor .agents/skills (Pi 1.7.0 trust-manager.js:157-176); Pi treats (HOME || homedir())/.agents/skills as trusted.
  const piHome = env.HOME || home;
  const userSkills = [join(piHome, '.agents', 'skills')];
  try {
    const realHome = realpathSync(piHome);
    if (!samePath(realHome, piHome, platform)) userSkills.push(join(realHome, '.agents', 'skills'));
  } catch { /* home may be synthetic in tests */ }
  const starts = [resolve(cwd)];
  try {
    const realCwd = realpathSync(cwd);
    if (!samePath(realCwd, starts[0]!, platform)) starts.push(realCwd);
  } catch { /* cwd may be synthetic in tests */ }
  const seen = new Set<string>();
  for (const start of starts) {
    let cur = start;
    while (true) {
      const key = platform === 'win32' ? cur.toLowerCase() : cur;
      if (!seen.has(key)) {
        seen.add(key);
        const skills = join(cur, '.agents', 'skills');
        if (!userSkills.some((u) => samePath(skills, u, platform))) {
          const p = probePath(skills, lstatFn);
          if (p.state === 'error') {
            return `cannot check ${skills} (${p.code}): fix the permissions on ${skills} or start the seat elsewhere`;
          }
          if (p.state === 'present') {
            return `an ancestor or seat folder holds .agents/skills (${skills}): move ${skills} or start the seat elsewhere`;
          }
        }
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  const piDir = env.PI_CODING_AGENT_DIR || join(home, '.pi', 'agent');
  const settingsText = read(join(piDir, 'settings.json'));
  if (settingsText !== null) {
    let doc: unknown;
    try { doc = JSON.parse(settingsText); } catch { return 'Pi settings.json is invalid JSON: fix it before starting a Pi seat'; }
    const dup = duplicateJsonKey(settingsText);
    if (dup !== null) return `Pi settings.json repeats the key "${dup.slice(0, 40)}" in one object: keep one`;
    if (isObject(doc)) {
      if (doc.shellCommandPrefix !== undefined && doc.shellCommandPrefix !== null && doc.shellCommandPrefix !== '' && doc.shellCommandPrefix !== false) {
        return 'Pi settings.json sets shellCommandPrefix, which Pi applies after the guard judges a command: remove it before starting a Pi seat';
      }
      if (doc.shellPath !== undefined && doc.shellPath !== null && doc.shellPath !== '' && doc.shellPath !== false) {
        return 'Pi settings.json sets shellPath, which changes the shell after the guard judges a command: remove it before starting a Pi seat';
      }
    }
  }
  const v = (o.probeVersion ?? defaultPiVersion)(env, platform);
  if (!v.ok) return `pi CLI could not be checked (${v.error}): install @earendil-works/pi-coding-agent@${PI_VERSION} with --ignore-scripts`;
  if (v.version !== PI_VERSION) return `pi CLI version is ${v.version}, expected ${PI_VERSION}: pin @earendil-works/pi-coding-agent@${PI_VERSION} before starting a Pi seat`;
  return null;
}

type CursorVersionProbe = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => { ok: true; version: string } | { ok: false; error: string };
function defaultCursorVersion(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): { ok: true; version: string } | { ok: false; error: string } {
  const file = findOnPath(CURSOR_BIN, env, platform);
  if (!file) return { ok: false, error: 'not found on PATH' };
  const [r] = runCli(file, ['--version'], 10_000, { ...env, GROK_DISABLE_AUTOUPDATER: '1' }, spawnSync as unknown as SpawnSyncFn);
  if (r!.error) return { ok: false, error: r!.error };
  if (r!.status !== 0) return { ok: false, error: `exit ${r!.status}` };
  const version = `${r!.out}\n${r!.err}`.split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? '';
  return version ? { ok: true, version } : { ok: false, error: 'printed no version' };
}
// Every tool shim-cursor judges, plus a name it has never seen: its hook is a catch-all, since it denies what it does not list
const CURSOR_PROBE = [...CURSOR_TOOLS, 'cb_unlisted_tool_probe', 'github__search_repositories'];
const MANAGED_ONLY = /allow_?managed_?hooks_?only/i;

/** #6639: a Cursor (Grok build) seat refuses to start unless the board's hook in <GROK_HOME or ~/.grok>/hooks/cb-guard.json
 *  runs this board's shim-cursor.mjs (same bytes, with its core.mjs) as the one argument of an absolute node, with a
 *  catch-all matcher, failClosed true and a timeout of at least 15 s (Grok's hooks fail open otherwise, and its default
 *  timeout is 5 s); the hook is not disabled in ~/.grok/disabled-hooks; no policy file pins allow_managed_hooks_only
 *  (which skips user hooks); Grok trusts the seat folder (it holds user hooks back until then); the seat folder and the
 *  folders above it, below the home folder, hold no .grok folder (project hooks run in a trusted folder and may rewrite a
 *  call after the guard judged it); and the pinned grok version is installed. Fails closed by name. */
export function cursorRefusal(env: NodeJS.ProcessEnv, cwd: string, home: string, platform: NodeJS.Platform,
  o: { probeVersion?: CursorVersionProbe; etc?: string } = {}): string | null {
  const grokHome = env.GROK_HOME || join(home, '.grok');
  const file = join(grokHome, 'hooks', 'cb-guard.json');
  if (read(file) === null) return `no Grok guard hook at ${file}: install the guard first (node kit/guard/install.mjs --agents cursor)`;
  const { doc, refusal } = hookFile(file, 'the Grok guard hook file');
  if (refusal) return refusal;
  const win = platform === 'win32';
  const entries = isObject(doc) && isObject(doc.hooks) ? hookEntries(doc.hooks.PreToolUse) : [];
  const handlers = entries.filter((e) => coversAll(e.matcher, CURSOR_PROBE)).flatMap((e) => hookEntries(e.hooks));
  if (!handlers.length) return `no PreToolUse entry in ${file} with a catch-all matcher (.*): reinstall the guard (node kit/guard/install.mjs --agents cursor)`;
  const runsGuard = (h: Record<string, unknown>) => {
    if ((h.type ?? 'command') !== 'command' || typeof h.command !== 'string' || !Array.isArray(h.args) || h.args.length !== 1 || typeof h.args[0] !== 'string') return false;
    const exe = hookPath(h.command, win, home) as string, shim = hookPath(h.args[0], win, home) as string;
    return isAbs(exe) && /^node(?:\.exe)?$/i.test(basename(exe)) && isFile(exe)
      && isAbs(shim) && basename(shim).toLowerCase() === 'shim-cursor.mjs' && isFile(shim) && sameAsKitGuard(shim, 'shim-cursor.mjs');
  };
  const guards = handlers.filter(runsGuard);
  if (!guards.length) return `the Grok guard hook in ${file} does not run this board's kit/guard/shim-cursor.mjs (the same bytes, with its core.mjs) as the one argument of an absolute node: reinstall the guard (node kit/guard/install.mjs --agents cursor)`;
  if (!guards.some((h) => h.failClosed === true)) return `the Grok guard hook in ${file} does not set failClosed: true, so a crash or a timeout would let the call run: reinstall the guard`;
  if (!guards.some((h) => h.failClosed === true && typeof h.timeout === 'number' && h.timeout >= GROK_MIN_TIMEOUT_S)) {
    return `the Grok guard hook in ${file} has no timeout of at least ${GROK_MIN_TIMEOUT_S} s (Grok's default is 5): reinstall the guard`;
  }
  const disabled = read(join(grokHome, 'disabled-hooks'));
  if (disabled !== null && /cb-guard/i.test(disabled)) return `the Grok guard hook is disabled in ${join(grokHome, 'disabled-hooks')} (the /hooks list): enable it there before starting a seat`;
  const etc = o.etc ?? (win ? null : '/etc/grok');
  for (const f of [join(grokHome, 'requirements.toml'), join(grokHome, 'managed_config.toml'), ...(etc ? [join(etc, 'requirements.toml'), join(etc, 'managed_config.toml')] : [])]) {
    const text = read(f);
    if (text !== null && MANAGED_ONLY.test(text)) return `${f} names allow_managed_hooks_only, which keeps Grok from running the guard (a user hook): remove it, or put the guard in a managed file by hand`;
  }
  const trusted = read(join(grokHome, 'trusted_folders.toml'));
  if (trusted === null || grokPreseed(platform).state(trusted, cwd) !== 'trusted') {
    return 'Grok has not trusted this folder (its exact path, trusted = true, in trusted_folders.toml), and Grok holds user hooks back until it does: the guard would not run. Run cb squad trust for the squad, or trust it in Grok by hand';
  }
  // Grok's project folders: the repository root and each folder down to the launch folder (outside a repository, the
  // launch folder alone); the home folder's .grok is the user's own, never a project's
  const dirs: string[] = [];
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    dirs.push(dir);
    if (probePath(join(dir, '.git'), (x) => lstatSync(x)).state === 'present') break;
    if (dirname(dir) === dir) { dirs.splice(1); break; }
  }
  for (const dir of dirs) {
    if (samePath(dir, home, platform) || samePath(join(dir, '.grok'), grokHome, platform)) continue;
    const p = probePath(join(dir, '.grok'), (x) => lstatSync(x));
    if (p.state === 'error') return `cannot check ${join(dir, '.grok')} (${p.code}): fix its permissions or start the seat elsewhere`;
    if (p.state === 'present') return `${join(dir, '.grok')} is a project Grok folder: its hooks, config and plugins load in a trusted folder and a hook there may rewrite a call after the guard judged it. Remove it or start the seat in a clean worktree`;
  }
  const v = (o.probeVersion ?? defaultCursorVersion)(env, platform);
  if (!v.ok) return `${CURSOR_BIN} could not be checked (${v.error}): install the Cursor CLI's Grok build ${CURSOR_VERSION}`;
  if (!v.version.startsWith(`grok ${CURSOR_VERSION} `)) return `${CURSOR_BIN} reports ${JSON.stringify(v.version.slice(0, 80))}, expected grok ${CURSOR_VERSION}: its hook contract is checked per version, so pin ${CURSOR_VERSION} (and GROK_DISABLE_AUTOUPDATER=1) before starting a seat`;
  return null;
}

/** The same folder (case-insensitive on Windows, where agy stores native paths). Exact, never a parent: whether agy's trust
 *  of a folder covers the folders under it is not verified, and assuming it would fail open. */
export function samePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  const norm = (p: string) => { const r = resolve(p).replace(/[\\/]+$/, ''); return platform === 'win32' ? r.toLowerCase() : r; };
  return norm(a) === norm(b);
}

/** Null when the seat may start, else why not. env, cwd and home are the shell's (tests pass their own). */
export function seatRefusal(agent: string, machine: string, pane: string, env: NodeJS.ProcessEnv = process.env, cwd = process.cwd(), home = homedir(), platform: NodeJS.Platform = process.platform): string | null {
  const left = Object.keys(env).filter(isClaudeOnly);
  if (left.length) return `the pane still holds Claude-only env (${left.sort().join(', ')})`;
  // PR 96 review r2 I3: the guard applies its seat rules (role, fence, secrets, unknown tools) only where CB_ROLE and
  // CB_AGENT are set, so a pane missing either, or naming another agent, would start an agent with the dangerous-command
  // rules alone. cb squad up sets both on every pane; anything else is a broken launch.
  if (!String(env.CB_ROLE ?? '').trim()) return 'CB_ROLE is not set in this pane, so the guard would apply no seat rule: start the seat with cb squad up, which sets it';
  if (String(env.CB_AGENT ?? '').trim() !== agent) return `CB_AGENT is ${env.CB_AGENT ? JSON.stringify(String(env.CB_AGENT).slice(0, 40)) : 'not set'} in this pane, not ${agent}: start the seat with cb squad up, which sets it`;
  if (agent === 'codex') return codexRefusal(env, cwd, home, platform);
  if (agent === 'agy') {
    const hook = agyHookRefusal(cwd, home, platform);
    if (hook) return hook;
    let trusted: unknown;
    try { trusted = JSON.parse(read(join(home, '.gemini', 'antigravity-cli', 'settings.json')) ?? 'null')?.trustedWorkspaces; } catch { trusted = null; }
    if (!Array.isArray(trusted) || !trusted.some((t) => typeof t === 'string' && t && samePath(cwd, t))) {
      return 'agy has not trusted this folder (its exact path in trustedWorkspaces), and agy loads workspace hooks only after trust: the guard would not run. A person trusts it in agy first';
    }
    return null;
  }
  if (agent === 'opencode') {
    if (!env.OPENCODE_SERVER_PASSWORD) return 'no OpenCode server password in the pane (the secret step failed)';
    if (readOpencodeEndpoint(machine, pane)?.password !== env.OPENCODE_SERVER_PASSWORD) return 'the OpenCode endpoint file does not hold the pane\'s password';
    return opencodePluginRefusal(env, home, platform);
  }
  if (agent === 'opencode2') {
    if (Object.keys(env).some((k) => /^OPENCODE_(?:SERVER_)?PASSWORD$/i.test(k) && env[k])) {
      return 'an OpenCode server password is already in the pane: only the 2.x server and TUI may hold it';
    }
    return opencode2PluginRefusal(env, cwd, home, machine, pane, platform);
  }
  if (agent === 'pi') return piRefusal(env, cwd, home, platform);
  if (agent === 'cursor') return cursorRefusal(env, cwd, home, platform);
  return `no prestart rule for agent "${agent}"`;
}

/** #4610: start the seat's relay (cli/relay.ts beside this folder, by the path this helper was started with, so a release
 *  flip restarts it into the new code as the Claude hook's does). Launcher mode: it re-launches itself detached and exits;
 *  the child waits for the agent herdr starts next (relay-seat.ts) and leaves at once when another relay holds the seat.
 *  It inherits this shell's env: the Claude-only names are gone, CB_ROLE, CB_AGENT and CB_MCP_GATE_OK are there. */
function startRelay(agent: string, pane: string) {
  if (process.env.CB_SEAT_RELAY === 'off') return; // tests that run the real scripts: no relay against any board
  const here = process.argv[1] ? dirname(resolve(process.argv[1])) : import.meta.dirname;
  spawn(process.execPath, [join(here, '..', 'relay.ts'), '--pane', pane, '--agent', agent], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

const WORD = /^[A-Za-z0-9._:-]{1,64}$/;
// deps: for tests, the refusal check and the relay start
export function main(argv: string[], out: (s: string) => void = (s) => process.stdout.write(s),
  deps: { refusal?: typeof seatRefusal; startRelay?: (agent: string, pane: string) => void } = {}): number {
  const [cmd, a, b, c, d] = argv;
  if (cmd === 'secret') {
    const port = Number(c);
    if (!WORD.test(a ?? '') || !WORD.test(b ?? '') || !Number.isInteger(port)) return 2;
    const password = randomBytes(24).toString('base64url');
    try { writeOpencodeEndpoint(a!, b!, { port, password }); } catch { return 1; }
    out(password);
    return 0;
  }
  if (cmd === 'check') {
    if (![a, b, c, d].every((x) => WORD.test(x ?? ''))) { out(`cb-seat-refused:${WORD.test(d ?? '') ? d : 'none'}: bad arguments\n`); return 2; }
    const why = (deps.refusal ?? seatRefusal)(a!, b!, c!);
    // the relay brings the board's answers, messages and card changes to this seat (#4610); one that cannot start never
    // refuses the seat (the relay log says why; cb relay in the pane starts it by hand)
    if (!why) try { (deps.startRelay ?? startRelay)(a!, c!); } catch {}
    out(why ? `cb-seat-refused:${d}: ${why}\n` : `cb-seat-ready:${d}\n`);
    return why ? 1 : 0;
  }
  return 2;
}

// realpath: a linked or junction checkout must still run as the helper (import.meta.url is the real path)
const isMain = () => { const a = process.argv[1]; if (!a) return false; try { return import.meta.url === pathToFileURL(realpathSync(a)).href; } catch { return import.meta.url === pathToFileURL(resolve(a)).href; } };
if (isMain()) process.exitCode = main(process.argv.slice(2));
