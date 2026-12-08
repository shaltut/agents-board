// Pi guard shim (#4964). The board's extension (pi-extension.js) runs this on every tool call with
// {"tool":"<Pi tool name>","input":{...},"cwd":"..."} on stdin, and CB_ROLE, CB_PROTECTED_BRANCHES and CB_ALLOW_ASK in the
// env. It prints {} (allow) or {"decision":"block","reason":"..."}, exit 0; the extension blocks on anything else. Same
// fail-closed rules as shim-claude.mjs. The extension is loaded into board seats only, so a tool this shim does not know
// is blocked with a role or without (powershell too: seats are not started with it). CB_AGENT without CB_ROLE blocks, and
// so does a call with neither.
import { closeSync, openSync, readFileSync, readdirSync, readSync, realpathSync, statSync, writeSync } from 'node:fs';
import { homedir, hostname, networkInterfaces } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

let core = null;
let loadErr = null;
try {
  core = await import('./core.mjs');
} catch (e) {
  loadErr = e;
}

const FS = { resolve, dirname, basename, join, realpathSync };
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const detail = (e) => String(e?.message ?? e).replace(/\s+/g, ' ').slice(0, 200);
const unreadable = (why) => ({ ok: false, reason: `guard could not read hook input (${why})` });
const block = (reason) => ({ decision: 'block', reason });

// Pi's tools and the input fields that name files (core/tools/*.ts, read at 1.7.0): need, a string the call must have;
// may, one it may leave out. grep's pattern is the text searched for, not a name. content and edits[] name no target
const FILE_TOOLS = {
  read: { kind: 'read', need: ['path'], may: [] },
  edit: { kind: 'edit', need: ['path'], may: [] },
  write: { kind: 'edit', need: ['path'], may: [] },
  grep: { kind: 'read', need: [], may: ['path', 'glob'] },
  find: { kind: 'read', need: ['pattern'], may: ['path'] },
  ls: { kind: 'read', need: [], may: ['path'] },
};

// The input as { ok: true, tool, cwd?, command? , paths? } or { ok: false, reason }.
export function parsePiInput(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return unreadable('empty stdin');
  let p;
  try {
    p = JSON.parse(raw);
  } catch (e) {
    return unreadable(`invalid JSON: ${detail(e)}`);
  }
  if (!isObject(p)) return unreadable(`the input is ${p === null ? 'null' : Array.isArray(p) ? 'an array' : `a ${typeof p}`}, not an object`);
  const { tool, input, cwd } = p;
  if (tool !== 'bash' && !(typeof tool === 'string' && Object.hasOwn(FILE_TOOLS, tool))) {
    return { ok: false, reason: `unrecognized tool ${String(JSON.stringify(tool)).slice(0, 80)}: this guard reads bash, ${Object.keys(FILE_TOOLS).join(', ')}` };
  }
  if (!isObject(input)) return unreadable(`input is ${input === undefined ? 'missing' : 'not an object'}`);
  if (cwd !== undefined && typeof cwd !== 'string') return unreadable('cwd is not a string');
  if (tool === 'bash') {
    if (typeof input.command !== 'string') return unreadable(`input.command is ${input.command === undefined ? 'missing' : 'not a string'}`);
    return { ok: true, tool: 'shell', cwd, command: input.command };
  }
  const { kind, need, may } = FILE_TOOLS[tool];
  const named = {};
  for (const key of [...need, ...may]) {
    const v = input[key];
    const left = v === undefined || v === null || v === '';
    if (left && !need.includes(key)) continue;
    if (typeof v !== 'string' || !v.trim()) return unreadable(`input.${key} is ${v === undefined ? 'missing' : 'not a name'}`);
    named[key] = v;
  }
  return { ok: true, tool: kind, name: tool, cwd, named };
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const WIN_SHELL_PATH = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i;
/** A path as Pi opens it (utils/paths.ts normalizePath, core/tools/path-utils.ts expandPath, at 1.7.0): Unicode space
 *  variants as a space, one leading @ dropped, on Windows a Git Bash, mnt or cygdrive drive path as a drive path, a
 *  leading ~ expanded, a file URL resolved. Throws on a file URL Pi could not read either: the shim then blocks. */
export function piPath(raw) {
  const win = process.platform === 'win32';
  let s = String(raw).replace(UNICODE_SPACES, ' ');
  if (s.startsWith('@')) s = s.slice(1);
  if (win && s.startsWith('/') && !s.startsWith('//') && !s.includes('\\')) {
    const m = WIN_SHELL_PATH.exec(s);
    if (m) s = `${m[1].toUpperCase()}:\\${(m[2] ?? '').replaceAll('/', '\\')}`;
  }
  if (s === '~') return homedir();
  if (s.startsWith('~/') || (win && s.startsWith('~\\'))) return join(homedir(), s.slice(2));
  return /^file:\/\//.test(s) ? fileURLToPath(s) : s;
}

// is `path` the folder `dir`, or in it? Both resolved; case is ignored on Windows
function within(path, dir) {
  const norm = (p) => {
    const s = resolve(p).replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? s.toLowerCase() : s;
  };
  const a = norm(path);
  const b = norm(dir);
  return a === b || a.startsWith(`${b}/`) || a.startsWith(`${b}\\`);
}
// Pi's folders, which hold keys in files of any name: its default, one the board may make, and the one
// PI_CODING_AGENT_DIR moves it to (core.mjs reads the first two by name; only the shim knows where the third is)
function piFolders(env, cwd) {
  const moved = String(env.PI_CODING_AGENT_DIR ?? '').trim();
  const named = [join(homedir(), '.pi', 'agent'), join(homedir(), '.claude-board', 'pi-agent'), ...(moved ? [resolve(cwd, piPath(moved))] : [])];
  return { moved: moved ? core.editPathForms(named[2], cwd, FS) : [], all: named.flatMap((d) => core.editPathForms(d, cwd, FS)) };
}
const PRIVATE = 'secret files (#4964): Pi\'s folder holds keys in files of any name';
// ls and find show names only. A grep reads the files, hidden ones too (Pi runs rg with --hidden), so it may start neither
// in such a folder nor anywhere above one; the other file tools may not name a file in the moved one
function piFolderCall(p, paths, env, cwd) {
  if (p.name === 'ls' || p.name === 'find') return null;
  const { moved, all } = piFolders(env, cwd);
  if (p.name === 'grep') {
    const from = core.editPathForms(piPath(p.named.path ?? '.'), cwd, FS).map((f) => resolve(cwd, f));
    // #5012: the admin share names the same folders (\\host\C$\Users\me is C:\Users\me), and a folder above any
    // protected one (Claude's credentials, the worker keys) is no place to search either
    const reaches = from.some((f) => core.piPrivate(f) || core.aboveProtected(f) || all.some((d) => within(core.plainShare(f), d) || within(d, core.plainShare(f))));
    return reaches ? `${PRIVATE}, and a search of it, or of a folder above it such as the home folder, reads them with Claude's credentials and the worker keys (#5012). Search a project folder instead. A value you need: cb ask` : null;
  }
  const named = paths.some((f) => moved.some((d) => within(resolve(cwd, f), d)));
  return named ? `${PRIVATE}, so no seat reads or edits one. A value you need: cb ask` : null;
}

// #4669: an older core.mjs beside this shim (a hand copy, or mid-update) has no scriptReader: judge without the script read
const readerFor = (cwd, seatRepo) => (typeof core?.scriptReader === 'function' ? core.scriptReader(cwd, { readFileSync, statSync, resolve, openSync, readSync, closeSync, readdirSync, dirname, join, relative, basename, isAbsolute, realpathSync }, seatRepo) : null);

export function runPiShim(raw, env = process.env) {
  try {
    if (!core) return block(`Blocked: guard failed to load core (${detail(loadErr)})`);
    const p = parsePiInput(raw);
    if (!p.ok) return block(`Blocked: ${p.reason}`);
    const role = String(env.CB_ROLE ?? '').trim();
    // CB_AGENT without CB_ROLE blocks (a broken seat launch, #4002)
    const agent = String(env.CB_AGENT ?? '').trim() || null;
    // the extension is loaded into seats only, so with neither the seat was launched wrong and no role rule would apply
    if (!role && !agent) return block('Blocked: neither CB_ROLE nor CB_AGENT is set. This guard runs in board seats only, so the seat was launched wrong: start it with cb squad up');
    const protectedBranches = String(env.CB_PROTECTED_BRANCHES ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const cwd = p.cwd || process.cwd();
    let paths;
    if (p.named) {
      // each name as written and as Pi opens it, each also resolved against Pi's folder and through the real path
      paths = [...new Set(Object.values(p.named).flatMap((t) => [t, piPath(t)]).flatMap((t) => core.editPathForms(t, cwd, FS)))];
      const why = role ? piFolderCall(p, paths, env, cwd) : null;
      if (why) return block(`Blocked by role (${role}): ${why}`);
    }
    // #4669: a shell script the command runs is read from the folder it runs in and judged too; ssh to this machine's own name counts
    const v = core.evaluate({ tool: p.tool, command: p.command, freshShell: false, role: role || null, caps: env.CB_CAPS, protectedBranches, allowAsk: env.CB_ALLOW_ASK === '1', agent, paths,
      cwd, readScript: readerFor(cwd, env.CB_SEAT_REPO), hosts: core.localHosts(hostname(), networkInterfaces()), deployHost: env.VPS,
      listing: p.name === 'ls' || p.name === 'find' });
    if (v?.allow === true) return {};
    const prefix = v?.kind === 'dangerous' ? 'Blocked dangerous command: ' : v?.kind === 'role' ? `Blocked by role (${role}): ` : 'Blocked: ';
    return block(prefix + (typeof v?.reason === 'string' && v.reason ? v.reason : 'the guard gave no decision'));
  } catch (e) {
    return block(`Blocked: guard error (${detail(e)})`);
  }
}

function isMain() {
  const a = process.argv[1];
  if (!a) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(a)).href;
  } catch {
    return import.meta.url === pathToFileURL(resolve(a)).href;
  }
}

// #5208: the hook run judges in a child process (core.runGuarded), so an abort or an overrun is a block, never a skipped hook.
// The child is this file with --cb-guard-child: it answers on stdout. An older core.mjs has no runGuarded: judge here, as before.
if (process.argv.includes('--cb-guard-child')) {
  writeSync(1, ' '); // #6412: loaded (node and the guard's modules): the judging bound starts now; sync, so it is not held behind the judging
  process.stdout.write(JSON.stringify(runPiShim(readFileSync(0, 'utf8'), process.env)));
} else if (isMain()) {
  let out;
  try {
    const raw = readFileSync(0, 'utf8');
    out = typeof core?.runGuarded === 'function' ? await core.runGuarded(fileURLToPath(import.meta.url), raw, block) : runPiShim(raw, process.env);
  } catch (e) {
    out = block(`Blocked: guard could not read hook input (${detail(e)})`);
  }
  process.stdout.write(JSON.stringify(out), () => process.exit(0));
}
