// OpenCode guard shim (#4002 phase 3). A plugin in ~/.config/opencode/plugins/ (1.x: tool.execute.before; 2.x:
// execute.before, #4817) runs this with
// {"tool":"<opencode tool id>","args":{...},"sessionID":"..."} on stdin, and CB_ROLE, CB_PROTECTED_BRANCHES and CB_ALLOW_ASK
// in the env. It prints {} (allow) or {"decision":"block","reason":"..."}, exit 0; the plugin throws Error(reason) on a block
// and must itself throw when this process fails or prints anything else. Same fail-closed rules as shim-claude.mjs: empty or
// unreadable input, an unknown tool or CB_ROLE, a missing or broken core.mjs, or any error blocks. The plugin must forward
// only bash, powershell, the edit family, the read family (read, grep, glob, list) and question: every other tool name is
// blocked here, never allowed by default. CB_AGENT without CB_ROLE blocks too (#4002): cb squad up always sets both.
import { closeSync, openSync, readFileSync, readdirSync, readSync, realpathSync, statSync, writeSync } from 'node:fs';
import { hostname, networkInterfaces } from 'node:os';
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
const SHELL_TOOLS = new Set(['bash', 'powershell', 'shell']); // shell: OpenCode 2.x's name (#4817)
const EDIT_TOOLS = new Set(['edit', 'write', 'patch', 'apply_patch', 'multiedit']);
// native reads (#4002 install gate): a path naming a secret file blocks for a role seat, as a shell read does
const READ_TOOLS = new Set(['read', 'grep', 'glob', 'list']);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const detail = (e) => String(e?.message ?? e).replace(/\s+/g, ' ').slice(0, 200);
const unreadable = (why) => ({ ok: false, reason: `guard could not read hook input (${why})` });
const block = (reason) => ({ decision: 'block', reason });

// The input as { ok: true, tool, command? } or { ok: false, reason }.
export function parseOpencodeInput(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return unreadable('empty stdin');
  let p;
  try {
    p = JSON.parse(raw);
  } catch (e) {
    return unreadable(`invalid JSON: ${detail(e)}`);
  }
  if (!isObject(p)) return unreadable(`the input is ${p === null ? 'null' : Array.isArray(p) ? 'an array' : `a ${typeof p}`}, not an object`);
  const name = typeof p.tool === 'string' ? p.tool.toLowerCase() : p.tool;
  if (SHELL_TOOLS.has(name)) {
    if (!isObject(p.args)) return unreadable(`args is ${p.args === undefined ? 'missing' : 'not an object'}`);
    if (typeof p.args.command !== 'string') return unreadable(`args.command is ${p.args.command === undefined ? 'missing' : 'not a string'}`);
    const { workdir } = p.args;
    return { ok: true, tool: 'shell', command: p.args.command, ...(name === 'powershell' ? { shell: 'powershell' } : {}), ...(workdir === undefined || workdir === null || workdir === '' ? {} : { workdir }) };
  }
  if (EDIT_TOOLS.has(name)) return { ok: true, tool: 'edit', args: p.args };
  if (READ_TOOLS.has(name)) return { ok: true, tool: 'read', args: p.args, name };
  if (name === 'question') return { ok: true, tool: 'ask' };
  return { ok: false, unknown: typeof name === 'string' && name !== '', reason: `unrecognized tool ${String(JSON.stringify(p.tool)).slice(0, 80)}: this guard reads bash, powershell, edit, write, patch, apply_patch, multiedit, read, grep, glob, list and question` };
}

// #4669: an older core.mjs beside this shim (a hand copy, or mid-update) has no scriptReader: judge without the script read
const readerFor = (cwd, seatRepo) => (typeof core?.scriptReader === 'function' ? core.scriptReader(cwd, { readFileSync, statSync, resolve, openSync, readSync, closeSync, readdirSync, dirname, join, relative, basename, isAbsolute, realpathSync }, seatRepo) : null);

export function runOpencodeShim(raw, env = process.env) {
  try {
    if (!core) return block(`Blocked: guard failed to load core (${detail(loadErr)})`);
    const p = parseOpencodeInput(raw);
    const role = String(env.CB_ROLE ?? '').trim();
    // CB_AGENT without CB_ROLE blocks (a broken seat launch, #4002); an edit carries its targets for the fence and secret rule
    const agent = String(env.CB_AGENT ?? '').trim() || null;
    // PR 96 review I3 and its r2 ruling: the plugin is machine-wide, so outside a board seat (neither CB_ROLE nor CB_AGENT)
    // OpenCode gets exactly what Claude gets there: its other tools (webfetch, task, todowrite, skill, lsp, MCP) pass,
    // shell commands get the dangerous-command rules only, and a question follows CB_ALLOW_ASK as AskUserQuestion does
    const seat = !!(role || agent);
    if (!p.ok) return !seat && p.unknown ? {} : block(`Blocked: ${p.reason}`);
    const protectedBranches = String(env.CB_PROTECTED_BRANCHES ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const paths = p.tool === 'edit' || p.tool === 'read' ? core.editTargets(p.args ?? null) : undefined;
    // a file glob names files too: grep's include and glob's pattern (grep's own pattern is the text searched for)
    const glob = p.tool === 'read' && isObject(p.args) ? (p.name === 'grep' ? p.args.include : p.name === 'glob' ? p.args.pattern : undefined) : undefined;
    if (typeof glob === 'string' && glob.trim()) paths.push(glob.trim());
    // review 68-I2: each target also resolved against the cwd and through the real path of its nearest existing folder
    const forms = paths && [...new Set(paths.flatMap((t) => core.editPathForms(t, process.cwd(), FS)))];
    // #4817: a shell call's workdir is where OpenCode runs the command: judged as a cd to it first, so a relative write
    // there is not missed. A name that cannot go in quotes stops a seat's call
    let command = p.command, cwd = process.cwd();
    if (p.workdir !== undefined) {
      if (typeof p.workdir === 'string' && !/["$`\r\n]/.test(p.workdir)) {
        command = `cd "${p.workdir.replace(/\\/g, '/')}"\n${command}`;
        cwd = resolve(cwd, p.workdir);
      } else if (seat) return block('Blocked: the shell workdir cannot be read safely (not text, or it holds a quote, $, backtick or line break): leave workdir out and cd in the command');
    }
    // #4669: a shell script the command runs is read from the folder it runs in and judged too; ssh to this machine's own name counts
    // shell (#4914): only a tool named powershell says which shell it is (OpenCode's bash and shell run the user's)
    const dialect = typeof p.shell === 'string' ? p.shell : undefined;
    // #5012: OpenCode's grep reads the files under its path (the cwd without one); read, glob and list name one or show names
    const searched = p.name === 'grep' ? core.editPathForms(String((isObject(p.args) && p.args.path) || '.'), cwd, FS) : undefined;
    // psTool (#6375): only OpenCode's tool named powershell is PowerShell itself
    const v = core.evaluate({ tool: p.tool, command, shell: dialect, psTool: dialect === 'powershell', freshShell: false, role: role || null, caps: env.CB_CAPS, protectedBranches, allowAsk: env.CB_ALLOW_ASK === '1', agent, paths: forms, cwd, searched,
      readScript: readerFor(cwd, env.CB_SEAT_REPO), hosts: core.localHosts(hostname(), networkInterfaces()), deployHost: env.VPS });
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
  process.stdout.write(JSON.stringify(runOpencodeShim(readFileSync(0, 'utf8'), process.env)));
} else if (isMain()) {
  let out;
  try {
    const raw = readFileSync(0, 'utf8');
    out = typeof core?.runGuarded === 'function' ? await core.runGuarded(fileURLToPath(import.meta.url), raw, block) : runOpencodeShim(raw, process.env);
  } catch (e) {
    out = block(`Blocked: guard could not read hook input (${detail(e)})`);
  }
  process.stdout.write(JSON.stringify(out), () => process.exit(0));
}
