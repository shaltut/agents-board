// Cursor CLI (Grok build, `grok` 2.0.13) PreToolUse hook (#6639), run from the root-owned /etc/grok/managed_config.toml that
// sudo node kit/guard/install.mjs --agents cursor writes (catch-all matcher, failClosed = true, 30 s timeout; --user writes the
// same hook as ~/.grok/hooks/cb-guard.json for a hand-run Grok only). Grok's hooks
// fail OPEN by default (a crash, a timeout or a reply it cannot read lets the call run): failClosed is what makes each of
// those a deny, and the seat prestart refuses a hook file without it. Reads the hook input on stdin and CB_ROLE, CB_AGENT,
// CB_PROTECTED_BRANCHES and CB_ALLOW_ASK from its pane's env, asks core.mjs, and prints {} (allow) or
// {"decision":"deny","reason":"..."}, exit 0 (a deny in the reply is honored at any exit code).
// The input, as Grok's user guide (10-hooks.md, 2.0.13) gives it: one JSON object with camelCase keys (hookEventName
// "pre_tool_use", toolName, toolInput, toolInputTruncated, cwd) and Claude's snake_case aliases (hook_event_name
// "PreToolUse", tool_name, tool_input). Both spellings are read and must agree. A tool input over 128 KiB has its long
// strings cut (toolInputTruncated true): a cut command hides its end, so it never passes, and in a seat an input that does
// not say it is whole does not pass either.
// The machine-wide hook also runs in the owner's own Grok: outside a board seat (neither CB_ROLE nor CB_AGENT) a tool this
// shim does not judge passes and shell commands get the dangerous-command rules only, as Codex's do (PR 96 review I3).
// Fails closed like shim-claude.mjs otherwise. No static local imports: core.mjs loads dynamically, so a shim copied
// without it still blocks.
// The tool names below are the ones the guide names for the shell route (run_terminal_command, read_file, search_replace,
// ...), the daemon route (run_terminal_cmd, Write, StrReplace, Delete ...) and the Cursor preset (Shell, AskQuestion ...).
// A live headless capture (grok 2.0.13, 5 Dec) pinned run_terminal_command {command, description}, read_file {target_file}
// and search_replace {file_path, old_string, new_string}; the TUI route and the other names are still the guide's.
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

const SHELL_TOOLS = new Set(['run_terminal_command', 'run_terminal_cmd', 'Shell', 'Bash']);
// the edit tools of both routes; Delete removes a file, which is a write of it
const EDIT_TOOLS = new Set(['search_replace', 'hashline_edit', 'write', 'Write', 'StrReplace', 'Edit', 'MultiEdit', 'EditNotebook', 'NotebookEdit', 'Delete', 'delete_file']);
// read-type tools and the input keys that may name their target: a read must name one; a search or a listing may leave it
// out (then it is the session's folder)
const READ_TOOLS = new Set(['read_file', 'hashline_read', 'Read']);
const SEARCH_TOOLS = new Set(['grep', 'hashline_grep', 'Grep']);
const LIST_TOOLS = new Set(['list_dir', 'List', 'LS', 'Glob']);
const READ_KEYS = ['path', 'file_path', 'target_file', 'filePath', 'target_directory', 'directory', 'dir', 'relative_workspace_path'];
const ASK_TOOLS = new Set(['AskQuestion', 'AskUserQuestion', 'ask_user_question']);
// change nothing outside the session: its task list, the web lookups Claude seats have too, and reading or waiting on
// its own background commands
const PLAN_TOOLS = new Set(['todo_write', 'TodoWrite', 'web_search', 'web_fetch', 'WebSearch', 'WebFetch', 'Fetch',
  'get_command_or_subagent_output', 'wait_commands_or_subagents', 'get_task_output', 'wait_tasks', 'Await', 'AwaitShell']);
// another Grok agent: whether a child's own tool calls reach this hook with the seat's role is not shown, so a seat refuses
// them by name (the launch also passes --no-subagents)
const AGENT_TOOLS = new Set(['spawn_subagent', 'task', 'Task', 'Agent', 'send_subagent_message', 'SendToAgent']);
const AGENT_REFUSAL = (name) => `Blocked: ${name} starts or steers another Grok agent, and the guard has not been shown that a child's own tool calls reach it with this seat's role (#6639). Do the work in this seat, or ask the lead`;
/** Every tool name this shim judges; in a board seat any other tool is denied (the installer's matcher is a catch-all). */
export const HANDLED_TOOLS = [...SHELL_TOOLS, ...EDIT_TOOLS, ...READ_TOOLS, ...SEARCH_TOOLS, ...LIST_TOOLS, ...ASK_TOOLS, ...PLAN_TOOLS];
// #6639 review B1: where a shell call runs, as its own input says (Shell's working_directory, run_terminal_command's cwd): a cd the
// hook's top-level cwd does not show. Judged as a cd to it first (as OpenCode's workdir, #4817).
// #6908: the rest of a shell input is an allowlist: the command, its description and the keys that only say how long or in
// which mode it runs (seen in Grok's own tool inputs: description; the guide and the Cursor preset: the others). Any other key
// is one this guard has not read, and a key that changes how or where a command runs would reach the shell unjudged: a seat's
// call with one is refused, naming it. Add a key here only after seeing what it does in a live capture
const DIR_KEYS = ['cwd', 'working_directory', 'workdir', 'workingDirectory'];
const SHELL_KEYS = new Set(['command', ...DIR_KEYS, 'description', 'explanation', 'timeout', 'timeout_ms', 'is_background', 'run_in_background', 'block_until_ms']);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const detail = (e) => String(e?.message ?? e).replace(/\s+/g, ' ').slice(0, 200);
const unreadable = (why) => ({ ok: false, reason: `guard could not read hook input (${why})` });
export const deny = (reason) => ({ decision: 'deny', reason });
const CUT = 'Blocked: Grok cut this tool input to fit its hook (toolInputTruncated), or did not say it is whole, and a cut input hides its end: split the command or the edit into smaller ones';

// One value from its two spellings; both present must be the same value. { ok, value } or { ok: false, reason }.
function both(p, camel, snake, what) {
  const a = p[camel], b = p[snake];
  if (a !== undefined && b !== undefined && JSON.stringify(a) !== JSON.stringify(b)) return { ok: false, reason: `the input holds two different ${what} (${camel} and ${snake})` };
  return { ok: true, value: b !== undefined ? b : a };
}

// The hook input as { ok: true, tool, ... } or { ok: false, reason, unknown? }.
export function parseCursorInput(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return unreadable('empty stdin');
  let p;
  try {
    p = JSON.parse(raw);
  } catch (e) {
    return unreadable(`invalid JSON: ${detail(e)}`);
  }
  if (!isObject(p)) return unreadable(`the input is ${p === null ? 'null' : Array.isArray(p) ? 'an array' : `a ${typeof p}`}, not an object`);
  if (p.hook_event_name !== undefined && p.hook_event_name !== 'PreToolUse') return unreadable(`hook_event_name is ${JSON.stringify(p.hook_event_name)?.slice(0, 40)}, not PreToolUse`);
  if (p.hookEventName !== undefined && p.hookEventName !== 'pre_tool_use') return unreadable(`hookEventName is ${JSON.stringify(p.hookEventName)?.slice(0, 40)}, not pre_tool_use`);
  const nm = both(p, 'toolName', 'tool_name', 'tool names');
  if (!nm.ok) return unreadable(nm.reason);
  const inp = both(p, 'toolInput', 'tool_input', 'tool inputs');
  if (!inp.ok) return unreadable(inp.reason);
  const cut = both(p, 'toolInputTruncated', 'tool_input_truncated', 'cut marks');
  if (!cut.ok) return unreadable(cut.reason);
  const name = nm.value, input = inp.value;
  if (!isObject(input)) return unreadable(`tool_input is ${input === undefined ? 'missing' : 'not an object'}`);
  const cwd = typeof p.cwd === 'string' && p.cwd ? p.cwd : null;
  const whole = cut.value === false ? true : cut.value === true ? false : null;
  if (SHELL_TOOLS.has(name)) {
    if (typeof input.command !== 'string') return unreadable(`tool_input.command is ${input.command === undefined ? 'missing' : 'not a string'}`);
    const dirs = DIR_KEYS.filter((k) => input[k] !== undefined && input[k] !== null && input[k] !== '').map((k) => [k, input[k]]);
    const unread = Object.keys(input).filter((k) => !SHELL_KEYS.has(k));
    return { ok: true, tool: 'shell', command: input.command, cwd, whole, dirs, unread };
  }
  if (EDIT_TOOLS.has(name)) return { ok: true, tool: 'edit', name, input, cwd, whole };
  if (READ_TOOLS.has(name) || SEARCH_TOOLS.has(name) || LIST_TOOLS.has(name)) {
    const named = [];
    for (const k of READ_KEYS) {
      const v = input[k];
      if (v === undefined || v === null || v === '') continue;
      if (typeof v !== 'string' || !v.trim()) return unreadable(`tool_input.${k} is not a name`);
      named.push(v);
    }
    if (READ_TOOLS.has(name) && !named.length) return unreadable(`${name} names no file (${READ_KEYS.slice(0, 3).join(', ')})`);
    return { ok: true, tool: 'read', name, named, search: SEARCH_TOOLS.has(name), listing: LIST_TOOLS.has(name), cwd, whole };
  }
  if (ASK_TOOLS.has(name)) return { ok: true, tool: 'ask', whole };
  if (PLAN_TOOLS.has(name)) return { ok: true, tool: 'plan', whole };
  if (AGENT_TOOLS.has(name)) return { ok: true, tool: 'agent', name, whole };
  return { ok: false, unknown: typeof name === 'string' && name !== '', reason: `unrecognized tool ${String(JSON.stringify(name)).slice(0, 80)}: this guard reads Grok's shell, edit, read, search, list, question, task-list, web and task-output tools; MCP tools, subagents, monitors, workflows and schedulers are refused in a board seat` };
}

const FS = { resolve, dirname, basename, join, realpathSync };
// a leading ~ as the home folder: Grok reads one so in a tool's path (its guide, Input)
const home = (p) => (p === '~' ? homedir() : /^~[\\/]/.test(p) ? join(homedir(), p.slice(2)) : p);
// #4669: an older core.mjs beside this shim (a hand copy, or mid-update) has no scriptReader: judge without the script read
const readerFor = (cwd, seatRepo) => (typeof core?.scriptReader === 'function' ? core.scriptReader(cwd, { readFileSync, statSync, resolve, openSync, readSync, closeSync, readdirSync, dirname, join, relative, basename, isAbsolute, realpathSync }, seatRepo) : null);
function editPaths(input, cwd) {
  const targets = core.editTargets(input);
  // EditNotebook names its notebook in target_notebook, a key core does not read
  if (typeof input.target_notebook === 'string' && input.target_notebook.trim()) targets.push(input.target_notebook.trim());
  // delete_file names its file in target_file, a key core does not read either (without it every delete_file had no target)
  if (typeof input.target_file === 'string' && input.target_file.trim()) targets.push(input.target_file.trim());
  return [...new Set(targets.flatMap((t) => [t, home(t)]).flatMap((t) => core.editPathForms(t, cwd, FS)))];
}

// One hook run: raw stdin and an env in, the hook's JSON object out.
export function runCursorShim(raw, env = process.env, platform = process.platform) {
  try {
    if (!core) return deny(`Blocked: guard failed to load core (${detail(loadErr)})`);
    const p = parseCursorInput(raw);
    const role = String(env.CB_ROLE ?? '').trim();
    const agent = String(env.CB_AGENT ?? '').trim() || null;
    const seat = !!(role || agent);
    if (!p.ok) return !seat && p.unknown ? {} : deny(`Blocked: ${p.reason}`);
    if (p.whole === false || (seat && p.whole !== true)) return deny(CUT);
    if (p.tool === 'agent') return !seat ? {} : deny(AGENT_REFUSAL(p.name));
    const protectedBranches = String(env.CB_PROTECTED_BRANCHES ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    let cwd = p.cwd ?? process.cwd(), command = p.command;
    if (p.tool === 'shell' && seat && p.unread.length) return deny(`Blocked: the shell input has a key this guard does not know (${p.unread.slice(0, 3).map((k) => JSON.stringify(k.slice(0, 40))).join(', ')}): a key the guard has not read could change where or how the command runs. Leave it out (cd in the command), or ask the lead if Grok sends it on its own (#6908)`);
    if (p.tool === 'shell' && p.dirs.length) {
      const named = [...new Set(p.dirs.map(([, v]) => v))];
      const d = named.length === 1 ? named[0] : null;
      if (typeof d === 'string' && !/["$`\r\n]/.test(d)) {
        command = `cd "${home(d).replace(/\\/g, '/')}"\n${command}`;
        cwd = resolve(cwd, home(d));
      } else if (seat) return deny('Blocked: the shell working directory cannot be read safely (two different ones, not text, or one that holds a quote, $, backtick or line break): leave it out and cd in the command');
    }
    let paths;
    if (p.tool === 'edit') paths = editPaths(p.input, cwd);
    if (p.tool === 'read') {
      paths = [...new Set(p.named.flatMap((t) => [t, home(t)]).flatMap((t) => core.editPathForms(t, cwd, FS)))];
      // a search reads every file under where it starts: never from the home folder or any folder above a protected one
      // (Claude's credentials, the worker keys), as Pi's grep (#5012)
      if (role && p.search) {
        const from = (p.named.length ? p.named : ['.']).flatMap((t) => core.editPathForms(home(t), cwd, FS)).map((f) => resolve(cwd, f));
        if (from.some((f) => core.aboveProtected(core.plainShare(f)))) {
          return deny(`Blocked by role (${role}): secret files: a search of the home folder, or of a folder above Claude's credentials or the worker keys, reads them. Search a project folder instead. A value you need: cb ask`);
        }
      }
    }
    const v = core.evaluate({ tool: p.tool, command, shell: platform === 'win32' ? 'powershell' : 'bash', role: role || null, caps: env.CB_CAPS, protectedBranches, allowAsk: env.CB_ALLOW_ASK === '1', agent, paths, cwd: p.tool === 'shell' ? cwd : p.cwd ?? undefined,
      readScript: readerFor(cwd, env.CB_SEAT_REPO), hosts: core.localHosts(hostname(), networkInterfaces()), deployHost: env.VPS, listing: p.listing === true });
    if (v?.allow === true) return {};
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
if (process.argv.includes('--cb-guard-child')) {
  writeSync(1, ' '); // #6412: loaded (node and the guard's modules): the judging bound starts now; sync, so it is not held behind the judging
  process.stdout.write(JSON.stringify(runCursorShim(readFileSync(0, 'utf8'), process.env)));
} else if (isMain()) {
  let out;
  try {
    const raw = readFileSync(0, 'utf8');
    out = typeof core?.runGuarded === 'function' ? await core.runGuarded(fileURLToPath(import.meta.url), raw, deny) : runCursorShim(raw, process.env);
  } catch (e) {
    out = deny(`Blocked: guard could not read hook input (${detail(e)})`);
  }
  process.stdout.write(JSON.stringify(out), () => process.exit(0));
}
