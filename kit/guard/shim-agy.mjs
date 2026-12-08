// Antigravity (agy) PreToolUse hook (#4002 phase 5). Reads the hook input on stdin (camelCase protojson: toolCall {name,
// args}, cwd, workspacePaths; a shell command's text is args.CommandLine of tool run_command) and CB_ROLE, CB_AGENT,
// CB_PROTECTED_BRANCHES and CB_ALLOW_ASK from its pane's env, asks core.mjs, and prints {"decision":"allow"} or
// {"decision":"deny","reason":"..."}, exit 0. agy treats anything else as a deny, and {} is not an allow, so allow is
// printed explicitly. agy's "allow" means auto-approve this call (docs/hooks.md in agy's builtin skill), not Claude's
// "no opinion": so every allow here is a decision, and a tool this shim cannot judge is a deny, never an allow.
// The hook is installed per seat with a catch-all matcher (guardInstallSpec in cli/agents/agy.ts), so EVERY tool reaches
// this file. It fails closed like shim-claude.mjs: empty or unreadable input, a missing toolCall, an unlisted tool, a
// shell call without a string CommandLine, an unknown CB_ROLE, a missing or broken core.mjs, or any error denies. No
// static local imports: core.mjs loads dynamically, so a shim copied without it still denies.
// A pane with neither CB_ROLE nor CB_AGENT is not a board seat: this hook is deployed per seat, so it denies and names
// the board guard rather than auto-approving a hand-started session. A pane with CB_AGENT but no CB_ROLE is denied too
// (#4392): cb squad up always sets both, and core applies no secret or fence rule to a null role.
// agy reads and edits files natively, so core.evaluate never sees those paths: secretPath (core, #4347) is checked here on
// every path arg, as given and as resolved (a link named notes.txt can lead to .env).
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync, writeSync } from 'node:fs';
import { homedir, hostname, networkInterfaces } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

let core = null;
let loadErr = null;
try {
  core = await import('./core.mjs');
} catch (e) {
  loadErr = e;
}

// Evidence per name: run_command (agy hooks.md); write_file, edit_file, read_file (agy builtin skills: native tool names);
// write_to_file, view_file (agy builtin skills and hooks.md examples). replace_file_content and multi_replace_file_content
// are strings in agy.exe, not confirmed as tools. The FIRST LIVE CHECK must capture the real tool names from a hook log and
// fill these sets; until then a seat is refused tools it needs, on purpose.
export const SHELL_TOOLS = Object.freeze(['run_command']);
export const EDIT_TOOLS = Object.freeze(['write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content']);
export const READ_TOOLS = Object.freeze(['read_file', 'view_file']);
export const ASK_TOOLS = Object.freeze(['ask_question']);
// #5011: agy's own background-task manager (reactive completion wakeups). It starts and runs nothing a run_command would not
// (that is judged on its own), and changes no file, so the name is allowed, exactly (a Set match, like Codex's clock tools).
export const TASK_TOOLS = Object.freeze(['manage_task']);
export const TASK_ACTIONS = Object.freeze(['list', 'status', 'kill']);
// agy keeps each task's log under <home>/.gemini/antigravity-cli/brain/: reads there (and only reads) are allowed.
export const TASK_LOG_DIR = Object.freeze(['.gemini', 'antigravity-cli', 'brain']);
// Known and denied for every role: send_command_input writes stdin into a running command (an interpreter or ssh started
// by an allowed run_command would take git push or a kill from it, past core.check). It can be evaluated as shell once a
// hook log confirms its text field.
export const DENIED_TOOLS = Object.freeze(['send_command_input']);
// The edit target's argument name is unconfirmed too: only these are read; none present or a non-string denies.
export const PATH_ARGS = Object.freeze(['TargetFile', 'AbsolutePath', 'FilePath', 'path', 'file_path']);
const WRITE_DENY_SEGMENTS = ['.git', '.agents', '.gemini'];
const WRITE_DENY_PREFIXES = [['kit', 'guard']];

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const detail = (e) => String(e?.message ?? e).replace(/\s+/g, ' ').slice(0, 200);
const unreadable = (why) => ({ ok: false, reason: `guard could not read hook input (${why})` });
const deny = (reason) => ({ decision: 'deny', reason });

// The hook input as { ok: true, tool, command?, call, input } or { ok: false, reason }.
export function parseAgyInput(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return unreadable('empty stdin');
  let p;
  try {
    p = JSON.parse(raw);
  } catch (e) {
    return unreadable(`invalid JSON: ${detail(e)}`);
  }
  if (!isObject(p)) return unreadable(`the input is ${p === null ? 'null' : Array.isArray(p) ? 'an array' : `a ${typeof p}`}, not an object`);
  const call = p.toolCall;
  if (!isObject(call)) return unreadable(`toolCall is ${call === undefined ? 'missing' : 'not an object'}`);
  const name = call.name;
  if (typeof name !== 'string' || !name) return unreadable('toolCall.name is missing or not a string');
  if (SHELL_TOOLS.includes(name)) {
    const cmd = isObject(call.args) ? call.args.CommandLine : undefined;
    if (typeof cmd !== 'string') return unreadable(`toolCall.args.CommandLine is ${cmd === undefined ? 'missing' : 'not a string'}`);
    return { ok: true, tool: 'shell', command: cmd, call, input: p };
  }
  if (EDIT_TOOLS.includes(name)) return { ok: true, tool: 'edit', call, input: p };
  if (READ_TOOLS.includes(name)) return { ok: true, tool: 'read', call, input: p };
  if (ASK_TOOLS.includes(name)) return { ok: true, tool: 'ask', call, input: p };
  if (TASK_TOOLS.includes(name)) {
    // manage_task with action send_input types into a running task: the hole send_command_input is denied for. Only a listed
    // action passes; a missing, unknown, repeated (any case) or non-string one does not
    const keys = isObject(call.args) ? Object.keys(call.args).filter((k) => k.toLowerCase() === 'action') : [];
    const action = keys.length === 1 ? call.args[keys[0]] : undefined;
    if (typeof action === 'string' && TASK_ACTIONS.includes(action.trim().toLowerCase())) return { ok: true, tool: 'plan', call, input: p };
    return { ok: false, reason: `manage_task is allowed only with an Action of ${TASK_ACTIONS.join(', ')} (send_input types into a running task, past the command rules)` };
  }
  if (DENIED_TOOLS.includes(name)) return { ok: false, reason: `tool ${name} is denied for every role until a hook log confirms its text field` };
  return { ok: false, reason: `unrecognized tool ${String(JSON.stringify(name)).slice(0, 80)}: this guard judges ${[...SHELL_TOOLS, ...EDIT_TOOLS, ...READ_TOOLS, ...ASK_TOOLS, ...TASK_TOOLS].join(', ')} only` };
}

// realpath of the nearest existing ancestor plus the rest: a symlink inside the workspace cannot lead a write out of it.
// PR 110 S2: the native realpath, which expands Windows short names (GIT~1 is .git); the JS one keeps them. null: a
// short name that could not be expanded (S3), which the callers deny.
function real(p) {
  let head = p;
  const tail = [];
  while (!existsSync(head)) {
    const up = dirname(head);
    if (up === head) return p;
    tail.unshift(head.slice(up.length).replace(/^[\\/]+/, ''));
    head = up;
  }
  try { return resolve(realpathSync.native(head), ...tail); } catch { /* the JS one below */ }
  let r;
  try { r = resolve(realpathSync(head), ...tail); } catch { r = p; }
  return core?.SHORT_SEGMENT?.test(r) ? null : r;
}
const SHORT = 'the guard could not expand a Windows short name (~1) in the path to the file it names: use the long name';

// PR 110 S1: the path arguments in any case (agy, a Go binary, decodes JSON keys case-insensitively, the last one
// winning), and any other path key core reads (move_path, a rename's keys), top level only: content is text (M1)
const PATH_ARGS_LC = new Set(PATH_ARGS.map((k) => k.toLowerCase()));
const pathKeys = (args) => Object.keys(args).filter((k) => PATH_ARGS_LC.has(k.toLowerCase()) || core?.isPathKey?.(k));
// A path segment as the guard compares it: folded to lower case on every platform; on Windows also without trailing dots
// and spaces (NTFS drops them: ".git." is ".git") and without anything from ":" on (an NTFS stream: ".git::$INDEX_ALLOCATION").
export function normSegment(seg, platform = process.platform) {
  let s = seg.toLowerCase();
  if (platform === 'win32') s = s.replace(/:.*$/, '').replace(/[. ]+$/, '');
  return s;
}

// #4730: the roots of the workspace repo's registered linked worktrees (a builder works in one per card). Read from the
// files git keeps, never by running git: <common dir>/worktrees/<name>/gitdir names the worktree's .git file, and that file
// must point back at the same entry, so a stale or one-sided registration opens nothing. The main checkout is not added.
// A workspace that is not a repo's top folder, or anything unreadable, adds no root.
function worktreeRoots(root) {
  const text = (f) => readFileSync(f, 'utf8').trim();
  const gitDirOf = (dotGit) => {
    const m = /^gitdir: (.+)$/.exec(text(dotGit));
    return m ? resolve(dirname(dotGit), m[1]) : null;
  };
  const same = (a, b) => a !== null && b !== null && relative(a, b) === '';
  try {
    const dotGit = join(root, '.git');
    let common = dotGit;
    if (!statSync(dotGit).isDirectory()) { // the workspace is itself a linked worktree
      const own = gitDirOf(dotGit);
      common = resolve(own, text(join(own, 'commondir')));
    }
    const entries = join(common, 'worktrees');
    return readdirSync(entries).flatMap((name) => {
      try {
        const entry = join(entries, name);
        const link = resolve(entry, text(join(entry, 'gitdir')));
        const back = gitDirOf(link);
        if (basename(link) !== '.git' || !same(back && real(back), real(entry))) return [];
        const wt = real(dirname(link));
        return wt === null ? [] : [wt];
      } catch { return []; }
    });
  } catch { return []; }
}
// abs below root, as a relative path; null when it is the root itself or outside it
function below(root, abs) {
  const rel = relative(root, abs);
  return rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? null : rel;
}

// null when the access may go ahead, else the reason. Resolved against the seat's cwd; only PATH_ARGS names are read.
// mode 'edit': denied inside .git, .agents, .gemini and kit/guard. mode 'read': .git stays readable, the rest follows the edit rule.
export function checkPath(call, input, mode = 'edit', platform = process.platform, home = homedir()) {
  const verb = mode === 'read' ? 'reading' : 'editing';
  const denySegs = mode === 'read' ? WRITE_DENY_SEGMENTS.filter((s) => s !== '.git') : WRITE_DENY_SEGMENTS;
  const args = isObject(call.args) ? call.args : {};
  const given = pathKeys(args);
  if (given.length === 0) return `the ${mode}'s target path is missing (read: ${PATH_ARGS.join(', ')})`;
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : null;
  const ws = Array.isArray(input.workspacePaths) && typeof input.workspacePaths[0] === 'string' && input.workspacePaths[0] ? input.workspacePaths[0] : null;
  const root0 = ws ?? cwd;
  if (!root0) return `the hook input names no cwd or workspace to confine ${mode}s to`;
  const root = real(resolve(root0));
  if (root === null) return SHORT;
  const base = resolve(cwd ?? root0);
  const linked = worktreeRoots(root);
  const roots = [root, ...linked];
  // #4743: the deny segments are read below a root, so they never see a linked root that itself sits inside one
  // (~/.gemini/x, <repo>/.git/x). Such a root grants nothing; below another root's grant it still judges (kit/guard).
  const grants = [root, ...linked.filter((r) => !r.split(sep).some((s) => WRITE_DENY_SEGMENTS.includes(normSegment(s, platform))))];
  for (const k of given) {
    const v = args[k];
    if (typeof v !== 'string' || !v.trim()) return `the ${mode}'s target path (${k}) is not a non-empty string`;
    const abs = real(isAbsolute(v) ? resolve(v) : resolve(base, v));
    if (abs === null) return `${SHORT} (${k})`;
    // #5011: a file inside agy's own task-log folder, read only (the folder itself, and any write there, stay judged below)
    if (mode === 'read' && home) {
      // the folder must be what it is named: a junction at brain/ (or above it) would carry the allowance to its target
      const home0 = real(resolve(home));
      const named = home0 === null ? null : resolve(home0, ...TASK_LOG_DIR), logs = named === null ? null : real(named);
      if (logs !== null && sameFolder(logs, named, platform) && below(logs, abs) !== null) continue;
    }
    if (!grants.some((r) => below(r, abs) !== null)) return `${verb} outside the workspace and its git worktrees (${k})`;
    const rels = roots.map((r) => below(r, abs)).filter((r) => r !== null);
    // every root that holds the path judges it: a worktree nested in the workspace keeps its own kit/guard denied
    for (const rel of rels) {
      const segs = rel.split(sep).filter(Boolean).map((s) => normSegment(s, platform));
      if (segs.some((s) => denySegs.includes(s))) return `${verb} inside ${denySegs.join(', ')} is not allowed (${k})`;
      for (const pre of WRITE_DENY_PREFIXES) if (pre.every((s, i) => segs[i] === s)) return `${verb} inside ${pre.join('/')} is not allowed (${k})`;
    }
  }
  return null;
}
const sameFolder = (a, b, platform) => (platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
export const checkEditPath = (call, input, platform = process.platform) => checkPath(call, input, 'edit', platform);

// null, or the reason a read or edit names a secret file. Runs after checkPath, which has confirmed a string path and a cwd.
function secretTarget(call, input, mode) {
  if (typeof core.secretPath !== 'function') return 'the guard core has no secretPath check';
  const args = isObject(call.args) ? call.args : {};
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : null;
  const ws = Array.isArray(input.workspacePaths) && typeof input.workspacePaths[0] === 'string' ? input.workspacePaths[0] : null;
  const base = resolve(cwd ?? ws ?? '.');
  for (const k of pathKeys(args)) {
    const v = args[k];
    if (typeof v !== 'string') continue;
    const r = real(isAbsolute(v) ? resolve(v) : resolve(base, v));
    if (core.secretPath(v) || (r !== null && core.secretPath(r))) {
      return `${mode === 'read' ? 'reading' : 'editing'} a secret file (${k}): what a seat reads goes to the model provider (#4347), so no seat opens .env, a private key or a credentials file. Use the file where it lives and name where a value lives instead; .env.example shows the keys. A value you need: cb ask`;
    }
  }
  return null;
}

// #4652: an edit's targets in every spelling core judges (as given, resolved against the cwd, through real paths), so
// core's fence and secret rule run on agy's edits as on Codex's and OpenCode's. Before, evaluate got no paths and only
// this shim's own segments were denied: a repo's .claude/settings.json, opencode.json or .codex config stayed writable.
const FS = { resolve, dirname, basename, join, realpathSync };
export function editPaths(call, input) {
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd
    : Array.isArray(input.workspacePaths) && typeof input.workspacePaths[0] === 'string' ? input.workspacePaths[0] : '.';
  // #4663 (PR 109 review M1): the top-level path arguments only, the ones checkPath reads. agy has no patch tool, so a
  // patch header or a path key inside an edit's content is text, never a target (core.editTargets would read both).
  // A rename or move tool is denied today (unlisted); its keys (new_path, old_path ...) are read already (pathKeys)
  const args = isObject(call.args) ? call.args : {};
  const targets = pathKeys(args).map((k) => args[k]).filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim());
  return [...new Set(targets.flatMap((t) => core.editPathForms(t, cwd, FS)))];
}

// #4669: an older core.mjs beside this shim (a hand copy, or mid-update) has no scriptReader: judge without the script read
const readerFor = (cwd) => (typeof core?.scriptReader === 'function' ? core.scriptReader(cwd, { readFileSync, statSync, resolve, openSync, readSync, closeSync }) : null);

// One hook run: raw stdin and an env (CB_ROLE, CB_AGENT, CB_PROTECTED_BRANCHES, CB_ALLOW_ASK) in, the hook's JSON object out.
// platform: agy runs run_command in PowerShell on Windows, so the guard is told which language the line is in (#4837: a backslash
// before $( is no escape there)
export function runAgyShim(raw, env = process.env, platform = process.platform) {
  try {
    if (!core) return deny(`Blocked: guard failed to load core (${detail(loadErr)})`);
    const p = parseAgyInput(raw);
    if (!p.ok) return deny(`Blocked: ${p.reason}`);
    const role = String(env.CB_ROLE ?? '').trim();
    if (!role && !String(env.CB_AGENT ?? '').trim()) {
      return deny('Blocked: this pane is not a board seat (neither CB_ROLE nor CB_AGENT is set), and the board guard is deployed per seat: start the session with cb squad up, or run agy without this hook file');
    }
    if (!role) return deny('Blocked: CB_ROLE is not set in this board seat (CB_AGENT is), so no role rule could apply: start the session with cb squad up, which sets both');
    if (p.tool === 'read') { // a listed read tool: core has no rule for it, so path confinement and secretPath are the check
      const why = checkPath(p.call, p.input, 'read', process.platform, String(env.USERPROFILE || env.HOME || '') || homedir()) ?? secretTarget(p.call, p.input, 'read');
      return why ? deny(`Blocked: ${why}`) : { decision: 'allow' };
    }
    const protectedBranches = String(env.CB_PROTECTED_BRANCHES ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    // #4669: a shell script the command runs is read from the hook's cwd and judged too; ssh to this machine's own name counts
    const callCwd = p.tool === 'shell' ? p.call.args?.Cwd : undefined;
    const cwd = typeof callCwd === 'string' && callCwd ? callCwd
      : isObject(p.input) && typeof p.input.cwd === 'string' && p.input.cwd ? p.input.cwd : process.cwd();
    const v = core.evaluate({ tool: p.tool, command: p.command, freshShell: false, shell: platform === 'win32' ? 'powershell' : 'bash', role, caps: env.CB_CAPS, protectedBranches, allowAsk: env.CB_ALLOW_ASK === '1', cwd,
      paths: p.tool === 'edit' ? editPaths(p.call, p.input) : undefined, readScript: readerFor(cwd), hosts: core.localHosts(hostname(), networkInterfaces()), deployHost: env.VPS });
    if (v?.allow === true) {
      if (p.tool === 'edit') {
        const why = checkEditPath(p.call, p.input) ?? secretTarget(p.call, p.input, 'edit');
        if (why) return deny(`Blocked: ${why}`);
      }
      return { decision: 'allow' };
    }
    const prefix = v?.kind === 'dangerous' ? 'Blocked dangerous command: ' : v?.kind === 'role' ? `Blocked by role (${role}): ` : 'Blocked: ';
    return deny(prefix + (typeof v?.reason === 'string' && v.reason ? v.reason : 'the guard gave no decision'));
  } catch (e) {
    return deny(`Blocked: guard error (${detail(e)})`);
  }
}

// realpath: a symlinked or junction install must still run as the hook (import.meta.url is the real path).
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
  process.stdout.write(JSON.stringify(runAgyShim(readFileSync(0, 'utf8'), process.env)));
} else if (isMain()) {
  let out;
  try {
    const raw = readFileSync(0, 'utf8');
    out = typeof core?.runGuarded === 'function' ? await core.runGuarded(fileURLToPath(import.meta.url), raw, deny) : runAgyShim(raw, process.env);
  } catch (e) {
    out = deny(`Blocked: guard could not read hook input (${detail(e)})`);
  }
  process.stdout.write(JSON.stringify(out), () => process.exit(0));
}
