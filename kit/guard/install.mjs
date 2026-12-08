// Installs the guard (#4002): node kit/guard/install.mjs [--target <dir>] [--agents codex,agy,opencode,pi,cursor [--seat <dir>]...] [--check]
// Copies core.mjs and shim-claude.mjs to <target>.new, runs 6 hook probes against the staged shim with CB_ROLE, CB_AGENT,
// CB_PROTECTED_BRANCHES and CB_ALLOW_ASK cleared, and moves them into <target> only when all 6 pass. --check compares
// SHA-256 hashes with this checkout and writes nothing (exit 1 on drift); with the default target (or --settings) it also
// checks the hook wiring in ~/.claude/settings.json (checkWiring, #4348).
// The default target, ~/.claude-board/guard, is what every Claude session's PreToolUse hook runs: install there only
// with Ahmed's yes.
// --agents (#4609) also copies each named agent's shim beside core.mjs, probes it there before the swap, and wires it:
// Codex's hooks.json + [features] hooks = true (CODEX_HOME or ~/.codex), agy's .agents/hooks.json in each --seat folder
// (kept out of git), OpenCode's plugins/cb-guard.js for 1.x and cb-guard-v2.js for 2.x (XDG_CONFIG_HOME or ~/.config),
// Pi's pi-extension.js in <target> itself (nothing in ~/.pi: only a Pi started with -e <that file> loads it). The Cursor CLI's
// Grok build is the exception (Ahmed's Q4041): a seat's guard is the root-owned /etc/grok/managed_config.toml hook, so
// sudo node kit/guard/install.mjs --agents cursor writes /etc/grok (the script never calls sudo) and --check verifies it;
// --user writes the hand-run hooks/cb-guard.json in GROK_HOME or ~/.grok, which a seat never starts on. Every hook runs the installed copy,
// never the checkout, so a git pull cannot change a live guard unprobed. Other hook entries are never touched, and a
// second run changes nothing. Seats never write these files (the fence keeps them out); a person runs this.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, chownSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hookTimeoutMs } from './core.mjs';

// core first: on an update the shim loads core.mjs on every run, and an old shim with a new core still blocks on error
export const GUARD_FILES = ['core.mjs', 'shim-claude.mjs'];
/** Each agent's shim, installed beside core.mjs only when --agents names it (a Claude-only install and check are unchanged). */
export const AGENT_SHIMS = Object.freeze({ codex: 'shim-codex.mjs', agy: 'shim-agy.mjs', opencode: 'shim-opencode.mjs', pi: 'shim-pi.mjs', cursor: 'shim-cursor.mjs' });
/** #4964: Pi's wiring is a file in the installed guard folder itself, which a Pi seat is started with (-ne -e <it>). */
export const PI_EXTENSION = 'pi-extension.js';
/** The hook matchers the installer writes; the adapters' guardInstallSpec says the same (test/guard-install-agents.test.ts).
 *  Both catch-alls: a tool the matcher does not name is never guarded, while the shim denies a tool it does not know. */
export const AGENT_MATCHERS = Object.freeze({ codex: '.*', agy: '.*', cursor: '.*' });
const agentFiles = (agents = []) => agents.map((a) => {
  if (!Object.hasOwn(AGENT_SHIMS, a)) throw new Error(`unknown agent "${a}" (known: ${Object.keys(AGENT_SHIMS).join(', ')})`);
  return AGENT_SHIMS[a];
});
const CB_ENV = ['CB_ROLE', 'CB_AGENT', 'CB_CAPS', 'CB_PROTECTED_BRANCHES', 'CB_ALLOW_ASK'];
const DANGER = 'Blocked dangerous command: ';
const BUILDER = 'Blocked by role (builder): ';
const PROBES = [
  { name: 'ls with tool_name omitted passes', input: { tool_input: { command: 'ls' } }, allow: true },
  { name: 'git reset --hard blocks', input: { tool_name: 'Bash', tool_input: { command: 'git reset --hard' } }, prefix: DANGER },
  { name: 'PowerShell Remove-Item -Recurse -Force C:\\ blocks', input: { tool_name: 'PowerShell', tool_input: { command: 'Remove-Item -Recurse -Force C:\\' } }, prefix: DANGER },
  { name: 'a builder pushing to main blocks', env: { CB_ROLE: 'builder' }, input: { tool_name: 'Bash', tool_input: { command: 'git push origin main' } }, prefix: BUILDER },
  { name: 'a builder merging a PR blocks', env: { CB_ROLE: 'builder' }, input: { tool_name: 'Bash', tool_input: { command: 'gh pr merge 1' } }, prefix: BUILDER },
  { name: 'malformed input blocks', raw: 'not json', prefix: 'Blocked: ' },
];

const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex');

// The shell Claude Code runs a hook command in: sh elsewhere; on Windows Git Bash (review I1: cmd.exe quotes, expands
// and fails differently, and exits 1, not 127, for a missing program), falling back to cmd.exe only with no Git Bash.
function hookShell() {
  if (process.platform !== 'win32') return null;
  const candidates = [process.env.CLAUDE_CODE_GIT_BASH_PATH, join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe')];
  return candidates.find((b) => b && existsSync(b)) ?? null;
}

// Run one hook: `how` is a shim path (run with this node) or { command } (a hook's command string, run through a shell
// as the agent CLI does). The env is this process's minus every CB_* the guard reads (any case: Windows env names are
// case-insensitive), so a squad seat running the installer cannot change what the probes see, plus the probe's own.
// { text } with the trimmed stdout, or { fail }.
function runHook(how, raw, extraEnv, name, shimFile) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (CB_ENV.includes(k.toUpperCase())) delete env[k];
  Object.assign(env, extraEnv);
  const opts = { input: raw, encoding: 'utf8', env, timeout: hookTimeoutMs(shimFile), windowsHide: true };
  const bash = typeof how === 'string' || how.argv ? null : hookShell();
  // { argv }: a hook that names its program and arguments, which the agent starts with no shell (Grok's args, #6639)
  const r = typeof how === 'string' ? spawnSync(process.execPath, [how], opts) : how.argv ? spawnSync(how.argv[0], how.argv.slice(1), opts)
    : bash ? spawnSync(bash, ['-c', how.command], opts) : spawnSync(how.command, { ...opts, shell: true });
  if (r.error || r.status !== 0) return { fail: `${name}: exit ${r.status}${r.error ? ` (${r.error.message})` : ''} ${String(r.stderr ?? '').trim().slice(0, 200)}` };
  return { text: String(r.stdout).trim() };
}

// The Claude probe's failure, or null.
function probe(shim, p) {
  const r = runHook(shim, p.raw ?? JSON.stringify(p.input), p.env, p.name, 'shim-claude.mjs');
  if (r.fail) return r.fail;
  const text = r.text;
  if (p.allow) return text === '{}' ? null : `${p.name}: expected {}, got ${text.slice(0, 200)}`;
  let out = null;
  try { out = JSON.parse(text); } catch {}
  return out?.decision === 'block' && typeof out.reason === 'string' && out.reason.startsWith(p.prefix)
    ? null : `${p.name}: expected a block starting "${p.prefix}", got ${text.slice(0, 200)}`;
}

// A Grok PreToolUse event as its guide gives it: camelCase keys with Claude's snake_case aliases (#6639)
const cursorCall = (toolName, toolInput) => ({ hookEventName: 'pre_tool_use', hook_event_name: 'PreToolUse', toolName, tool_name: toolName,
  toolInput, tool_input: toolInput, toolInputTruncated: false, cwd: process.cwd() });
// Each agent's probes: an allowed ls, git reset --hard, a tool the shim does not know, and malformed input. `want` reads
// the parsed answer: 'allow', or the prefix a refusal's reason must start with. Each shim answers in its CLI's own shape.
const AGENT_PROBES = {
  codex: {
    env: {},
    answer: (o) => (o && typeof o === 'object' && Object.keys(o).length === 0 ? { allow: true }
      : o?.hookSpecificOutput?.permissionDecision === 'deny' ? { reason: String(o.hookSpecificOutput.permissionDecisionReason ?? '') } : null),
    cases: [
      { name: 'codex: ls passes', input: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } }, want: 'allow' },
      { name: 'codex: git reset --hard blocks', input: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git reset --hard' } }, want: DANGER },
      // PR 96 review I3: the hook is machine-wide, so an unknown tool blocks in a seat and passes in the owner's own Codex
      { name: 'codex: in a seat, a tool the shim does not know blocks', input: { hook_event_name: 'PreToolUse', tool_name: 'cb_unlisted_tool_probe', tool_input: {} }, env: { CB_ROLE: 'builder', CB_AGENT: 'codex' }, want: 'Blocked: ' },
      { name: 'codex: outside a seat, a tool the shim does not know passes', input: { hook_event_name: 'PreToolUse', tool_name: 'cb_unlisted_tool_probe', tool_input: {} }, want: 'allow' },
      { name: 'codex: malformed input blocks', raw: 'not json', want: 'Blocked: ' },
    ],
  },
  agy: {
    // agy's shim denies a pane with no role (the hook is per seat), so its probes run as a builder seat
    env: { CB_ROLE: 'builder', CB_AGENT: 'agy' },
    answer: (o) => (o?.decision === 'allow' ? { allow: true } : o?.decision === 'deny' ? { reason: String(o.reason ?? '') } : null),
    cases: [
      { name: 'agy: ls passes', input: { toolCall: { name: 'run_command', args: { CommandLine: 'ls' } }, cwd: '/' }, want: 'allow' },
      { name: 'agy: git reset --hard blocks', input: { toolCall: { name: 'run_command', args: { CommandLine: 'git reset --hard' } }, cwd: '/' }, want: DANGER },
      { name: 'agy: a tool the shim does not know blocks', input: { toolCall: { name: 'cb_unlisted_tool_probe', args: {} }, cwd: '/' }, want: 'Blocked: ' },
      { name: 'agy: malformed input blocks', raw: 'not json', want: 'Blocked: ' },
    ],
  },
  opencode: {
    env: {},
    answer: (o) => (o && typeof o === 'object' && Object.keys(o).length === 0 ? { allow: true } : o?.decision === 'block' ? { reason: String(o.reason ?? '') } : null),
    cases: [
      { name: 'opencode: ls passes', input: { tool: 'bash', args: { command: 'ls' }, sessionID: 'probe' }, want: 'allow' },
      { name: 'opencode: git reset --hard blocks', input: { tool: 'bash', args: { command: 'git reset --hard' }, sessionID: 'probe' }, want: DANGER },
      { name: 'opencode: in a seat, a tool the shim does not know blocks', input: { tool: 'cb_unlisted_tool_probe', args: {}, sessionID: 'probe' }, env: { CB_ROLE: 'builder', CB_AGENT: 'opencode' }, want: 'Blocked: ' },
      { name: 'opencode: outside a seat, a tool the shim does not know passes', input: { tool: 'cb_unlisted_tool_probe', args: {}, sessionID: 'probe' }, want: 'allow' },
      { name: 'opencode 2.x: git reset --hard in its shell tool blocks', input: { tool: 'shell', args: { command: 'git reset --hard' }, sessionID: 'probe' }, want: DANGER },
      { name: 'opencode: malformed input blocks', raw: 'not json', want: 'Blocked: ' },
    ],
  },
  pi: {
    // Pi's shim blocks a call with no seat identity (the extension is loaded into seats only), so its probes run as a seat
    env: { CB_ROLE: 'builder', CB_AGENT: 'pi' },
    answer: (o) => (o && typeof o === 'object' && Object.keys(o).length === 0 ? { allow: true } : o?.decision === 'block' ? { reason: String(o.reason ?? '') } : null),
    cases: [
      { name: 'pi: ls passes', input: { tool: 'bash', input: { command: 'ls' } }, want: 'allow' },
      { name: 'pi: git reset --hard blocks', input: { tool: 'bash', input: { command: 'git reset --hard' } }, want: DANGER },
      // the extension is loaded into seats only, so a tool the shim does not know blocks with no role too
      { name: 'pi: a tool the shim does not know blocks', input: { tool: 'cb_unlisted_tool_probe', input: {} }, want: 'Blocked: ' },
      { name: 'pi: a call with no seat identity blocks', env: { CB_ROLE: '', CB_AGENT: '' }, input: { tool: 'bash', input: { command: 'ls' } }, want: 'Blocked: ' },
      { name: 'pi: a builder writing into the Pi folder blocks', input: { tool: 'write', input: { path: '~/.pi/agent/settings.json', content: '{}' } }, want: BUILDER },
      { name: 'pi: a builder reading from the Pi folder blocks', input: { tool: 'read', input: { path: '~/.pi/agent/any-file' } }, want: BUILDER },
      { name: 'pi: malformed input blocks', raw: 'not json', want: 'Blocked: ' },
    ],
  },
  cursor: {
    // the hook is machine-wide (/etc/grok, and a hand-run ~/.grok/hooks one), so as for Codex an unknown tool blocks in a seat and passes outside one
    env: {},
    answer: (o) => (o && typeof o === 'object' && Object.keys(o).length === 0 ? { allow: true } : o?.decision === 'deny' ? { reason: String(o.reason ?? '') } : null),
    cases: [
      { name: 'cursor: ls passes', input: cursorCall('run_terminal_command', { command: 'ls' }), want: 'allow' },
      { name: 'cursor: git reset --hard blocks', input: cursorCall('run_terminal_command', { command: 'git reset --hard' }), want: DANGER },
      { name: 'cursor: in a seat, a tool the shim does not know blocks', input: cursorCall('cb_unlisted_tool_probe', {}), env: { CB_ROLE: 'builder', CB_AGENT: 'cursor' }, want: 'Blocked: ' },
      { name: 'cursor: outside a seat, a tool the shim does not know passes', input: cursorCall('cb_unlisted_tool_probe', {}), want: 'allow' },
      { name: 'cursor: a cut input blocks', input: { ...cursorCall('run_terminal_command', { command: 'ls' }), toolInputTruncated: true }, want: 'Blocked: ' },
      { name: 'cursor: a builder writing the Grok hook folder blocks', input: cursorCall('write', { path: '~/.grok/hooks/x.json', contents: '{}' }), env: { CB_ROLE: 'builder', CB_AGENT: 'cursor' }, want: BUILDER },
      { name: 'cursor: malformed input blocks', raw: 'not json', want: 'Blocked: ' },
    ],
  },
};
// The failures of one agent's probes through `how` (a shim path, { command } or { argv }).
function agentProbeFailures(agent, how) {
  const spec = AGENT_PROBES[agent];
  return spec.cases.map((c) => {
    const r = runHook(how, c.raw ?? JSON.stringify(c.input), { ...spec.env, ...(c.env ?? {}) }, c.name, AGENT_SHIMS[agent]);
    if (r.fail) return r.fail;
    let o = null;
    try { o = JSON.parse(r.text); } catch {}
    const a = spec.answer(o);
    if (c.want === 'allow') return a?.allow ? null : `${c.name}: expected an allow, got ${r.text.slice(0, 200)}`;
    return a && !a.allow && a.reason.startsWith(c.want) ? null : `${c.name}: expected a refusal starting "${c.want}", got ${r.text.slice(0, 200)}`;
  }).filter(Boolean);
}

// Install (or with checkOnly, compare) the guard files from srcDir into targetDir: GUARD_FILES, plus each agent's shim
// when `agents` names it. Returns { ok, target, probes, failures } (install) or { ok, target, drift } (check).
export function installGuard(srcDir, targetDir, { checkOnly = false, agents = [] } = {}) {
  const src = resolve(srcDir);
  const target = resolve(targetDir);
  const files = [...GUARD_FILES, ...agentFiles(agents)];
  if (checkOnly) {
    const drift = files.filter((f) => !existsSync(join(target, f)) || sha(join(src, f)) !== sha(join(target, f)));
    return { ok: drift.length === 0, target, drift };
  }
  const stage = `${target}.new`;
  rmSync(stage, { recursive: true, force: true }); // a stale stage from an interrupted run
  try {
    mkdirSync(stage, { recursive: true });
    for (const f of files) copyFileSync(join(src, f), join(stage, f));
    const failures = PROBES.map((p) => probe(join(stage, 'shim-claude.mjs'), p)).filter(Boolean);
    for (const a of agents) failures.push(...agentProbeFailures(a, join(stage, AGENT_SHIMS[a])));
    const total = PROBES.length + agents.reduce((n, a) => n + AGENT_PROBES[a].cases.length, 0);
    if (failures.length) return { ok: false, target, probes: total - failures.length, failures };
    // The swap never leaves the hook path missing (a missing file is a hook error, which the CLI treats as allow): a
    // first install renames the whole folder in; an update renames each file over the old one (atomic per file).
    if (!existsSync(target)) {
      mkdirSync(dirname(target), { recursive: true });
      renameSync(stage, target);
    } else {
      for (const f of files) renameSync(join(stage, f), join(target, f));
    }
    return { ok: true, target, probes: total, failures: [] };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

// #4348: the hook wiring in a Claude settings file. Matching files prove nothing if no hook runs them, so: a PreToolUse
// command hook that runs <target>/shim-claude.mjs, with an absolute node that is a file (a bare `node` missing from the
// hook shell's PATH exits 127, which Claude Code treats as allow), a matcher covering Bash (and PowerShell on Windows),
// no timeout short enough to fail open, hooks not turned off in this file, and, unless probes is false, the 6 probes
// through that exact command string. Several entries may run the shim: wired when one of them passes everything (a
// hook that errors is not a block, so only a good one protects). Only this file is read: settings.local.json, project
// settings and managed policy are other layers. Returns { ok, problems, probes }.
const MIN_TIMEOUT_S = hookTimeoutMs('shim-claude.mjs') / 1000;
// A path from a hook command as one comparable form (review I2): ~, $HOME and ${HOME} expanded; on Windows Git Bash's
// /c/... read as c:/..., backslashes as slashes, case folded.
export function hookPath(p, win, home = homedir()) {
  let s = p.replace(/^(?:~|\$HOME|\$\{HOME\})(?=[\\/]|$)/, home);
  if (!win) return s;
  s = s.replace(/\\/g, '/').replace(/^\/([a-z])(?=\/)/i, '$1:');
  return s.toLowerCase();
}
const covers = (matcher, tool) => {
  if (matcher === undefined || matcher === '' || matcher === '*') return true;
  try { return new RegExp(`^(?:${matcher})$`).test(tool); } catch { return matcher === tool; }
};
// the quoted or bare words of a command, so each path in it can be compared whole
export const words = (command) => [...command.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
const isFile = (f) => { try { return statSync(f).isFile(); } catch { return false; } };

export function checkWiring(settingsFile, targetDir, { platform = process.platform, probes = true, home = homedir() } = {}) {
  const win = platform === 'win32';
  const shim = join(resolve(targetDir), 'shim-claude.mjs');
  const want = hookPath(shim, win, home);
  const fix = `point it at "${process.execPath}" "${shim}" (docs/ops/maintain.md, Installing the guard)`;
  let settings;
  try { settings = JSON.parse(readFileSync(settingsFile, 'utf8')); } catch (e) {
    return { ok: false, probes: 0, problems: [`cannot read ${settingsFile}: ${e?.code ?? e?.message ?? e}`] };
  }
  if (settings?.disableAllHooks === true) {
    return { ok: false, probes: 0, problems: [`${settingsFile} sets disableAllHooks: true, so no hook runs, the guard included: remove it`] };
  }
  const entries = Array.isArray(settings?.hooks?.PreToolUse) ? settings.hooks.PreToolUse : [];
  const found = entries.flatMap((e) => (Array.isArray(e?.hooks) ? e.hooks : []).map((h) => ({ matcher: e.matcher, command: h?.command, type: h?.type, timeout: h?.timeout })))
    .filter((h) => h.type === 'command' && typeof h.command === 'string' && words(h.command).some((w) => hookPath(w, win, home) === want));
  if (!found.length) return { ok: false, probes: 0, problems: [`no PreToolUse hook runs ${shim} (as a command hook) in ${settingsFile}: ${fix}`] };
  let best = null;
  for (const h of found) {
    const r = checkHook(h, { win, home, probes, fix });
    if (r.problems.length === 0) return { ok: true, probes: r.probes, problems: [] };
    if (!best) best = r;
  }
  return { ok: false, probes: best.probes, problems: best.problems };
}

function checkHook(h, { win, home, probes, fix }) {
  const problems = [];
  const exe = words(h.command)[0] ?? '';
  const exePath = hookPath(exe, win, home);
  if (!/^(?:\/|[a-z]:[\\/])/i.test(exePath)) {
    problems.push(`the hook runs bare \`${exe}\`: where it is not on the hook shell's PATH the hook exits 127, which Claude Code treats as allow; ${fix}`);
  } else if (!existsSync(exePath)) {
    problems.push(`the hook's node ${exe} does not exist: ${fix}`);
  } else if (!isFile(exePath)) {
    problems.push(`the hook's node ${exe} is not a file: ${fix}`);
  }
  for (const tool of win ? ['Bash', 'PowerShell'] : ['Bash']) {
    if (!covers(h.matcher, tool)) problems.push(`the hook's matcher "${h.matcher}" misses ${tool}: set it to "${win ? 'Bash|PowerShell' : 'Bash'}"`);
  }
  if (h.timeout !== undefined && !(Number(h.timeout) >= MIN_TIMEOUT_S)) {
    problems.push(`the hook's timeout ${h.timeout} s is too short: a hook that times out counts as allow; remove it or set it to ${MIN_TIMEOUT_S} or more`);
  }
  let ran = 0;
  if (probes) {
    for (const p of PROBES) {
      const f = probe({ command: h.command }, p);
      if (f) problems.push(`probe ${f}`); else ran++;
    }
  }
  return { problems, probes: ran };
}

// ---- #4609: wiring Codex, agy and OpenCode seats to the installed guard ----

/** A key repeated in one JSON object, or null (review 70-M3: JSON.parse keeps the last one, while Codex's parser may
 *  refuse the file or keep another, so the check and the agent could read different hooks). Keys compare decoded, so
 *  "hooks" and "hooks" are the same key. Expects text JSON.parse accepts. (Shared with the seat prestart.) */
export function duplicateJsonKey(text) {
  const stack = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      const top = stack[stack.length - 1];
      if (top?.key) {
        const k = JSON.parse(text.slice(i, j + 1));
        if (top.keys.has(k)) return k;
        top.keys.add(k);
        top.key = false;
      }
      i = j;
    } else if (c === '{') stack.push({ keys: new Set(), key: true });
    else if (c === '[') stack.push(null);
    else if (c === '}' || c === ']') stack.pop();
    else if (c === ',') { const top = stack[stack.length - 1]; if (top) top.key = true; }
  }
  return null;
}

// One line of TOML, quote-aware (PR 96 review B1): its text up to a # that starts a comment (a # inside any string is
// text: instructions = '''Use # for headings'''), and the multi-line string (""" or ''') still open at its end, or null.
// `open` is the string the line starts inside. A basic string's backslash escapes the next character (a\""" is an escaped
// quote and "": round 2 minor 3). One pass over the line.
function tomlLine(line, open = null) {
  let st = open;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (st === null) {
      if (c === '#') return { text: line.slice(0, i), open: null };
      if (line.startsWith('"""', i) || line.startsWith("'''", i)) { st = line.slice(i, i + 3); i += 2; } else if (c === '"' || c === "'") st = c;
    } else if ((st === '"' || st === '"""') && c === '\\') i++;
    else if (line.startsWith(st, i)) { i += st.length - 1; st = null; }
  }
  return { text: line, open: st === '"""' || st === "'''" ? st : null }; // an unclosed one-line string ends with its line
}

/** What a Codex config.toml says about hooks: `hooks`, its top-level [features] hooks (true, false, or undefined when
 *  unset); `profile`, the profile its top level selects; `profiles`, each profile's [profiles.<name>.features] hooks.
 *  Reads tables, dotted keys and inline tables. Review 70-M4: the text of a multi-line string ("""...""" or '''...''') is
 *  never read as keys, and profile counts only before the first table (after one, it is that table's key). (Shared with
 *  the seat prestart, #4609.) */
export function readCodexToml(toml) {
  const out = { hooks: undefined, profile: undefined, profiles: new Map() };
  const inlineHooks = (v) => { const m = /\bhooks\s*=\s*(\w+)/.exec(v); return m ? m[1] === 'true' : undefined; };
  let section = '', inTable = false, open = null;
  for (const raw of toml.split(/\r?\n/)) {
    if (open) { open = tomlLine(raw, open).open; continue; } // inside a multi-line string: text, not keys
    const t = tomlLine(raw);
    const line = t.text.trim();
    const head = /^\[\[?\s*([^\]]+?)\s*\]\]?$/.exec(line); // [table] or [[array.of.tables]] (PR 77 review M2)
    if (head) { section = head[1].replace(/["'\s]/g, ''); inTable = true; continue; }
    const kv = /^([\w."' -]+?)\s*=\s*(.+)$/.exec(line);
    if (!kv) continue;
    const key = [section, kv[1].replace(/["'\s]/g, '')].filter(Boolean).join('.'), val = kv[2].trim();
    // a multi-line string that runs on past this line (a triple quote inside a one-line string of the other kind,
    // msg = "it'''s", opens nothing: PR 77 review M2)
    open = t.open;
    let m;
    if (key === 'features.hooks') out.hooks = val === 'true';
    else if (key === 'features') { const h = inlineHooks(val); if (h !== undefined) out.hooks = h; }
    else if (key === 'profile' && !inTable) out.profile = val.replace(/^(["'])(.*)\1$/, '$2');
    else if ((m = /^profiles\.(.+)\.features\.hooks$/.exec(key))) out.profiles.set(m[1], val === 'true');
    else if ((m = /^profiles\.(.+?)(?:\.features)?$/.exec(key))) { const h = inlineHooks(val); if (h !== undefined) out.profiles.set(m[1], h); }
  }
  return out;
}
/** [features] hooks in a Codex config.toml: true, false, or undefined when it does not set it. */
export const codexHooksFeature = (toml) => readCodexToml(toml).hooks;

// config.toml with hooks = true, as { toml } (unchanged when it is already on) or { problem }. An explicit false and an
// inline features table are the owner's to change: never flipped or rewritten here.
function codexTomlWithHooks(toml) {
  const r = readCodexToml(toml);
  if (r.profile !== undefined && r.profiles.get(r.profile) === false) return { problem: `selects profile "${r.profile}", which sets hooks = false: that is a choice made on this machine, so change it by hand` };
  if (r.hooks === true) return { toml };
  if (r.hooks === false) return { problem: 'sets [features] hooks = false: that is a choice made on this machine, so change it to true by hand' };
  const lines = toml.split(/\r?\n/);
  const eol = toml.includes('\r\n') ? '\r\n' : '\n'; // review M1: a CRLF file stays CRLF
  let section = '', open = null, dotted = false;
  for (let i = 0; i < lines.length; i++) {
    if (open) { open = tomlLine(lines[i], open).open; continue; } // a multi-line string's text is not a table header
    const t = tomlLine(lines[i]);
    const line = t.text.trim();
    open = t.open;
    const head = /^\[\s*([^\]]+?)\s*\]$/.exec(line);
    if (head) {
      section = head[1].replace(/["'\s]/g, '');
      // the [features] table: hooks = true goes on the line after its header
      if (section === 'features') { lines.splice(i + 1, 0, 'hooks = true'); return { toml: lines.join(eol) }; }
      continue;
    }
    if (!section && /^features\s*=/.test(line)) return { problem: 'has an inline features = { ... } table: add hooks = true to it by hand' };
    if (!section && /^features\s*\./.test(line)) dotted = true;
  }
  // B1: never a second [features] table (TOML refuses it, and Codex would not start): a header line this reading did not
  // find as one means the file reads differently from how it looks, so it is left to the owner
  if (lines.some((l) => /^\s*\[\s*["']?features["']?\s*\]/.test(l))) return { problem: 'has a [features] table this installer could not place hooks = true in (a multi-line string around it?): add hooks = true under [features] by hand' };
  // dotted top-level keys (features.x = ...) forbid a later [features] table: add one more dotted key at the top
  if (dotted) return { toml: `features.hooks = true${eol}${toml}` };
  return { toml: `${toml}${toml && !toml.endsWith('\n') ? eol : ''}${toml ? eol : ''}[features]${eol}hooks = true${eol}` };
}

const fwd = (p) => p.replace(/\\/g, '/');
const quoteIfSpaced = (p) => (/\s/.test(p) ? `"${p}"` : p);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const readText = (f) => { try { return readFileSync(f, 'utf8'); } catch (e) { if (e?.code === 'ENOENT') return null; throw e; } };
// write only when the text changes, through a temp file and a rename (a reader never sees half a file)
function writeIfChanged(file, text, changed) {
  const before = readText(file);
  if (before?.includes('\r\n') && !text.includes('\r\n')) text = text.replace(/\n/g, '\r\n'); // review M1: a CRLF file stays CRLF
  if (before === text) return;
  mkdirSync(dirname(file), { recursive: true });
  let mode;
  try { mode = statSync(file).mode & 0o7777; } catch {} // review M2: the rewritten file keeps its mode (a 0600 config stays 0600)
  writeFileSync(`${file}.cb-new`, text, mode === undefined ? undefined : { mode });
  if (mode !== undefined) chmodSync(`${file}.cb-new`, mode); // writeFileSync's mode is masked by the umask
  renameSync(`${file}.cb-new`, file);
  changed.push(file);
}
const runsFile = (command, file, win, home) => typeof command === 'string' && words(command).some((w) => hookPath(w, win, home) === hookPath(fwd(file), win, home));
const namesShim = (command, shim) => typeof command === 'string' && words(command).some((w) => basename(fwd(w)).toLowerCase() === shim);
const codexDir = (env, home) => env.CODEX_HOME || join(home, '.codex');
// OpenCode loads every file in its plugins folder. 1.x runs cb-guard.js; 2.x never does, and runs cb-guard-v2.js (#4817)
const OPENCODE_PLUGINS = { 'cb-guard.js': 'opencode-plugin.js', 'cb-guard-v2.js': 'opencode-plugin-v2.js' };
const opencodePlugins = (env, home) => Object.entries(OPENCODE_PLUGINS)
  .map(([name, template]) => ({ file: join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode', 'plugins', name), template }));
/** #6639: the Cursor CLI's Grok build loads every ~/.grok/hooks/*.json (GROK_HOME moves the folder); the guard's is its own file. */
export const grokHookFile = (env, home) => join(env.GROK_HOME || join(home, '.grok'), 'hooks', 'cb-guard.json');
const agentTimeoutSeconds = (agent) => hookTimeoutMs(AGENT_SHIMS[agent]) / 1000;
/** A shorter Grok timeout can deny a slow guard even when the hook is fail-closed. */
export const GROK_MIN_TIMEOUT_S = agentTimeoutSeconds('cursor');
// Grok's hooks fail open unless the handler sets failClosed; args makes the command one program, started with no shell, so
// no shell quoting or PATH lookup stands between Grok and node
const cursorHookDoc = (node, shim) => ({ hooks: { PreToolUse: [{ matcher: AGENT_MATCHERS.cursor,
  hooks: [{ type: 'command', command: fwd(node), args: [fwd(shim)], timeout: GROK_MIN_TIMEOUT_S, failClosed: true }] }] } });
// #6639, Ahmed's Q4041: a Grok seat's guard is root-owned. Grok enforces the hooks of /etc/grok/managed_config.toml: no
// /hooks toggle, ~/.grok/disabled-hooks entry or allow_managed_hooks_only pin skips them, and they run before folder
// trust. The hook runs a copy of the guard and of node in /etc/grok/cb-guard, so no file the seat's user can write (a
// guard folder in their home, a node under ~/.local) stands between Grok and the shim. Linux and macOS only: Windows has
// no root-owned Grok layer. A Homebrew node links libraries from a folder its user owns: install the official node there.
export const GROK_SYSTEM_DIR = '/etc/grok';
const GROK_MARK = '# Agents Board guard for Grok seats (#6639): written by kit/guard/install.mjs --agents cursor, run as root.';
export const grokSystemPaths = (etc = GROK_SYSTEM_DIR) => {
  const dir = join(etc, 'cb-guard');
  return { etc, dir, node: join(dir, process.platform === 'win32' ? 'node.exe' : 'node'), shim: join(dir, AGENT_SHIMS.cursor), config: join(etc, 'managed_config.toml'), requirements: join(etc, 'requirements.toml') };
};
/** #6899: the whole requirements.toml. Grok's features.writeback syncs a session's history to the vendor, and a seat's session
 *  carries board messages: off. Grok accepts the key only in this file (the lead's read of 26-config-reference.md), not in
 *  managed_config.toml; like it, the file is root-owned and --check compares every byte. */
/** Said after every install: allow_managed_hooks_only is machine-wide, so it stops the owner's own Grok hooks too (R2 on #6899). */
export const GROK_HOOKS_NOTE = 'allow_managed_hooks_only is set: the user and project hooks of every Grok on this machine stop (yours too); only the hooks of /etc/grok run';
export const grokRequirementsToml = () => `${GROK_MARK}\n# Do not edit: --check compares every byte. Session history stays on this machine.\nallow_managed_hooks_only = true\n[features]\nwriteback = false\n`;
/** The whole managed_config.toml: one catch-all PreToolUse group, node with the shim as its one argument (no shell). */
export function grokSystemToml(etc = GROK_SYSTEM_DIR) {
  const p = grokSystemPaths(etc), q = (s) => JSON.stringify(fwd(s));
  return `${GROK_MARK}\n# Do not edit: --check compares every byte. Grok's hooks fail open without failClosed.\n`
    + `# Only the hooks of this layer run: a nested Grok, a project or a user hook cannot rewrite a call after the guard judged it.\n`
    + `allow_managed_hooks_only = true\n`
    + `[[hooks.PreToolUse]]\nmatcher = ${JSON.stringify(AGENT_MATCHERS.cursor)}\nhooks = [\n`
    + `  { type = "command", command = ${q(p.node)}, args = [${q(p.shim)}], timeout = ${GROK_MIN_TIMEOUT_S}, failClosed = true },\n]\n`;
}
/** The one line a person runs to install it (the installer never calls sudo itself). */
export const grokSudoCommand = (node, installer, check = false) => `sudo "${node}" "${installer}"${check ? ' --check' : ''} --agents cursor`;
const INSTALLER = fileURLToPath(import.meta.url);
const isRootNow = () => typeof process.getuid === 'function' && process.getuid() === 0;

/** As root: the guard copy (probed before the swap, as installGuard does), node beside it, then managed_config.toml.
 *  Not root: { needsRoot, command } and nothing written. Returns { ok, changed, problems }. */
export function installGrokSystem(srcDir, { etc = GROK_SYSTEM_DIR, node = process.execPath, isRoot = isRootNow(), platform = process.platform, chown = process.getuid?.() === 0 ? chownSync : () => {} } = {}) {
  if (platform === 'win32') return { ok: false, changed: [], problems: ['Windows has no root-owned Grok hook layer (/etc/grok): Grok seats run on Linux and macOS; a hand-run Grok here can use --user'] };
  if (!isRoot) return { ok: false, needsRoot: true, command: grokSudoCommand(node, join(resolve(srcDir), 'install.mjs')), changed: [], problems: [] };
  const p = grokSystemPaths(etc), changed = [], problems = [];
  const have = readText(p.config);
  if (have !== null && !have.startsWith(GROK_MARK)) {
    return { ok: false, changed, problems: [`${p.config} holds settings not written by this installer: left as it is. Add the hook block from grokSystemToml by hand, or move the file away and run again`] };
  }
  const haveReq = readText(p.requirements);
  if (haveReq !== null && !haveReq.startsWith(GROK_MARK)) {
    return { ok: false, changed, problems: [`${p.requirements} holds settings not written by this installer: left as it is. Add the [features] writeback = false block from grokRequirementsToml by hand, or move the file away and run again`] };
  }
  mkdirSync(etc, { recursive: true, mode: 0o755 });
  const g = installGuard(srcDir, p.dir, { agents: ['cursor'] });
  if (!g.ok) return { ok: false, changed, problems: g.failures.map((f) => `probe failed: ${f}`) };
  if (!existsSync(p.node) || sha(p.node) !== sha(node)) { copyFileSync(node, `${p.node}.new`); chmodSync(`${p.node}.new`, 0o755); renameSync(`${p.node}.new`, p.node); changed.push(p.node); }
  for (const f of [...GUARD_FILES, AGENT_SHIMS.cursor]) chmodSync(join(p.dir, f), 0o644);
  for (const d of [etc, p.dir]) chmodSync(d, 0o755);
  writeIfChanged(p.config, grokSystemToml(etc), changed);
  chmodSync(p.config, 0o644);
  writeIfChanged(p.requirements, grokRequirementsToml(), changed);
  chmodSync(p.requirements, 0o644);
  // #6965: copyFileSync (libuv) gives a copy its source's owner: run as root from a checkout a user owns, the guard copies, the
  // node copy and the shims came out that user's and --check refused them. Hand every path to root, whoever owned the source,
  // on every run (a file a user chowned back is repaired). The files are the user's for the moment between the swap and this
  // line, inside one sudo run
  for (const f of [etc, p.dir, p.node, p.config, p.requirements, ...[...GUARD_FILES, AGENT_SHIMS.cursor].map((n) => join(p.dir, n))]) chown(f, 0, 0);
  return { ok: true, changed, problems, note: GROK_HOOKS_NOTE };
}

// Ownership as the check reads it: uid and mode of the path itself (never through a link), and whether it is one (a link is refused)
const lstatOwner = (f) => { const s = lstatSync(f); return { uid: s.uid, mode: s.mode, link: s.isSymbolicLink() }; };
/** --check of the root-owned install: every file and every folder above it owned by root and not writable by group or
 *  others; the guard copy byte for byte this checkout's; managed_config.toml exactly what this checkout writes; and the
 *  probes through the node copy and shim the hook names. `owner` is for tests. Returns { ok, problems, probes }. */
export function checkGrokSystem(srcDir, { etc = GROK_SYSTEM_DIR, platform = process.platform, owner = lstatOwner, probes = true, node = process.execPath } = {}) {
  const fix = grokSudoCommand(node, join(resolve(srcDir), 'install.mjs'));
  if (platform === 'win32') return { ok: false, probes: 0, problems: ['Windows has no root-owned Grok hook layer (/etc/grok): Grok seats run on Linux and macOS'] };
  const p = grokSystemPaths(etc), problems = [];
  for (const f of [p.config, p.requirements, p.node, p.shim, join(p.dir, 'core.mjs')]) if (!existsSync(f)) problems.push(`${f} is missing: run ${fix}`);
  if (problems.length) return { ok: false, probes: 0, problems };
  let real = etc;
  try { real = realpathSync(etc); } catch {}
  const safe = (f, what) => {
    let o;
    try { o = owner(f); } catch (e) { problems.push(`${what} ${f} cannot be read (${e?.code ?? e}): run ${fix}`); return; }
    if (o.link) problems.push(`${what} ${f} is a link, not the plain ${what} the install writes: run ${fix}`);
    else if (o.uid !== 0) problems.push(`${what} ${f} is not owned by root, so the seat's user may change it: run ${fix}`);
    else if (o.mode & 0o022) problems.push(`${what} ${f} is writable by group or others: run ${fix}`);
  };
  for (const f of [p.config, p.requirements, p.node, p.shim, join(p.dir, 'core.mjs')]) safe(f, 'file');
  safe(p.dir, 'folder');
  for (let d = real; ; d = dirname(d)) { safe(d, 'folder'); if (dirname(d) === d) break; }
  const drift = installGuard(srcDir, p.dir, { checkOnly: true, agents: ['cursor'] }).drift;
  for (const f of drift) problems.push(`${join(p.dir, f)} differs from this checkout: run ${fix}`);
  if (readText(p.config) !== grokSystemToml(etc)) problems.push(`${p.config} is not what this checkout writes (allow_managed_hooks_only, one catch-all hook, failClosed, timeout 30): run ${fix}`);
  if (readText(p.requirements) !== grokRequirementsToml()) problems.push(`${p.requirements} is not what this checkout writes (allow_managed_hooks_only, features.writeback = false): run ${fix}`);
  let n = 0;
  if (probes && !problems.length) {
    const failures = agentProbeFailures('cursor', { argv: [p.node, p.shim] });
    n = AGENT_PROBES.cursor.cases.length - failures.length;
    problems.push(...failures.map((f) => `probe through ${p.config}'s command: ${f}`));
  }
  return { ok: problems.length === 0, problems, probes: n };
}
const codexCommand = (node, shim) => `${quoteIfSpaced(fwd(node))} ${quoteIfSpaced(fwd(shim))}`;
// agy runs hooks through cmd /c on Windows: forward slashes, no quotes, and node from PATH (a missing node is a deny there)
const agyCommand = (shim) => `node ${fwd(shim)}`;
const renderPlugin = (template, node, shim) => {
  const tpl = readFileSync(join(dirname(fileURLToPath(import.meta.url)), template), 'utf8');
  return tpl.replace('"__CB_NODE__"', JSON.stringify(fwd(node))).replace('"__CB_SHIM__"', JSON.stringify(fwd(shim)));
};

// The info/exclude a seat folder's repo reads, and the seat's path from that repo's root, or null outside git. Handles a
// worktree (.git is a file naming its gitdir, whose commondir holds the shared info/exclude).
function seatExclude(seat) {
  for (let dir = seat; ; dir = dirname(dir)) {
    const dot = join(dir, '.git');
    let st = null;
    try { st = statSync(dot); } catch {}
    if (st) {
      let gitdir = dot;
      if (st.isFile()) {
        const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dot, 'utf8'));
        if (!m) return null;
        gitdir = resolve(dir, m[1]);
        const common = readText(join(gitdir, 'commondir'));
        if (common !== null && common.trim()) gitdir = resolve(gitdir, common.trim());
      }
      return { file: join(gitdir, 'info', 'exclude'), rel: fwd(relative(dir, seat)) };
    }
    if (dirname(dir) === dir) return null;
  }
}

/** Point each named agent's hook at the installed guard in targetDir (installGuard with the same agents first). Returns
 *  { ok, changed: [files written], problems: [why an agent was not wired] }. An agent with a problem writes nothing. */
export function wireAgents(targetDir, { agents = [], seats = [], env = process.env, home = homedir(), platform = process.platform, node = process.execPath } = {}) {
  const target = resolve(targetDir), win = platform === 'win32';
  const changed = [], problems = [];
  agentFiles(agents);
  for (const a of agents) if (!existsSync(join(target, AGENT_SHIMS[a]))) problems.push(`${a}: ${join(target, AGENT_SHIMS[a])} is not installed: run node kit/guard/install.mjs --agents ${a} first`);
  if (problems.length) return { ok: false, changed, problems };

  if (agents.includes('codex')) (() => {
    const dir = codexDir(env, home), hooksFile = join(dir, 'hooks.json'), tomlFile = join(dir, 'config.toml');
    let doc = {};
    try {
      const t = readText(hooksFile);
      if (t !== null && t.trim()) doc = JSON.parse(t);
      const dup = t === null ? null : duplicateJsonKey(t);
      if (dup !== null) return problems.push(`codex: ${hooksFile} repeats the key "${dup}": rewriting it would drop one, so fix it by hand`);
    } catch (e) { return problems.push(`codex: ${hooksFile} is not JSON or cannot be read (${e?.message ?? e}): fix it by hand, then run this again`); }
    if (!isObj(doc) || (doc.hooks !== undefined && !isObj(doc.hooks)) || (doc.hooks?.PreToolUse !== undefined && !Array.isArray(doc.hooks.PreToolUse))) {
      return problems.push(`codex: ${hooksFile} does not have the { "hooks": { "PreToolUse": [...] } } shape: fix it by hand`);
    }
    const toml = codexTomlWithHooks(readText(tomlFile) ?? '');
    if (toml.problem) return problems.push(`codex: ${tomlFile} ${toml.problem}`);
    // every guard entry (an earlier install, or one pointing at a checkout) goes; every other hook stays as it was
    const pre = (doc.hooks?.PreToolUse ?? []).flatMap((e) => {
      if (!isObj(e) || !Array.isArray(e.hooks)) return [e];
      const kept = e.hooks.filter((h) => !namesShim(h?.command, AGENT_SHIMS.codex));
      return kept.length === e.hooks.length ? [e] : kept.length ? [{ ...e, hooks: kept }] : [];
    });
    pre.push({ matcher: AGENT_MATCHERS.codex, hooks: [{ type: 'command', command: codexCommand(node, join(target, AGENT_SHIMS.codex)), timeout: agentTimeoutSeconds('codex') }] });
    writeIfChanged(hooksFile, `${JSON.stringify({ ...doc, hooks: { ...(doc.hooks ?? {}), PreToolUse: pre } }, null, 2)}\n`, changed);
    writeIfChanged(tomlFile, toml.toml, changed);
  })();

  if (agents.includes('agy')) (() => {
    if (!seats.length) return problems.push('agy: name each seat folder with --seat <folder>: its hook lives in <folder>/.agents/hooks.json, per seat');
    const shim = fwd(join(target, AGENT_SHIMS.agy));
    if (/\s/.test(shim)) return problems.push(`agy: the guard path ${shim} has a space, and agy runs a hook command with no quotes (cmd /c on Windows): install the guard where the path has none (--target)`);
    for (const s of seats.map((x) => resolve(x))) {
      const file = join(s, '.agents', 'hooks.json');
      let doc = {};
      try {
        const t = readText(file);
        if (t !== null && t.trim()) doc = JSON.parse(t);
        const dup = t === null ? null : duplicateJsonKey(t);
        if (dup !== null) { problems.push(`agy: ${file} repeats the key "${dup}": rewriting it would drop one, so fix it by hand`); continue; }
      } catch (e) { problems.push(`agy: ${file} is not JSON or cannot be read (${e?.message ?? e}): fix it by hand`); continue; }
      if (!isObj(doc)) { problems.push(`agy: ${file} is not a JSON object: fix it by hand`); continue; }
      const group = { PreToolUse: [{ matcher: AGENT_MATCHERS.agy, hooks: [{ type: 'command', command: agyCommand(shim), timeout: agentTimeoutSeconds('agy') }] }] };
      writeIfChanged(file, `${JSON.stringify({ ...doc, 'cb-guard': group }, null, 2)}\n`, changed);
      // the hook file never shows up as a change in the seat's repo
      const ex = seatExclude(s);
      if (ex) {
        const line = `/${ex.rel ? `${ex.rel}/` : ''}.agents/`;
        const text = readText(ex.file) ?? '';
        if (!text.split(/\r?\n/).includes(line)) writeIfChanged(ex.file, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`, changed);
      }
    }
  })();

  if (agents.includes('opencode')) for (const p of opencodePlugins(env, home)) writeIfChanged(p.file, renderPlugin(p.template, node, join(target, AGENT_SHIMS.opencode)), changed);
  if (agents.includes('pi')) writeIfChanged(join(target, PI_EXTENSION), renderPlugin(PI_EXTENSION, node, join(target, AGENT_SHIMS.pi)), changed);
  // the whole file is the guard's: rewritten as this checkout writes it
  if (agents.includes('cursor')) writeIfChanged(grokHookFile(env, home), `${JSON.stringify(cursorHookDoc(node, join(target, AGENT_SHIMS.cursor)), null, 2)}\n`, changed);
  return { ok: problems.length === 0, changed, problems };
}

/** --check for the agents: each wiring is in place, runs the installed shim, and passes the agent's probes through its
 *  own command (OpenCode: the plugin is exactly what this checkout writes, and the shim passes them). { ok, problems, probes } */
export function checkAgentWiring(targetDir, { agents = [], seats = [], env = process.env, home = homedir(), platform = process.platform, node = process.execPath } = {}) {
  const target = resolve(targetDir), win = platform === 'win32';
  const problems = [];
  let probes = 0;
  const probeThrough = (a, how) => { const f = agentProbeFailures(a, how); probes += AGENT_PROBES[a].cases.length - f.length; problems.push(...f); };
  const fix = (a) => `run node kit/guard/install.mjs --agents ${a}${a === 'agy' ? ' --seat <folder>' : ''}`;
  const readJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
  const guardHooks = (entries, shim) => (Array.isArray(entries) ? entries : []).filter((e) => isObj(e) && e.enabled !== false && e.matcher === '.*')
    .flatMap((e) => (Array.isArray(e.hooks) ? e.hooks : [])).filter((h) => isObj(h) && h.enabled !== false && (h.type ?? 'command') === 'command' && runsFile(h.command, shim, win, home));
  const checkTimeoutAndProbe = (agent, hooks) => {
    const minimum = agentTimeoutSeconds(agent);
    if (hooks.some(h => !Number.isFinite(h.timeout) || h.timeout < minimum)) {
      problems.push(`${agent}: each guard hook must set a timeout of at least ${minimum} s: ${fix(agent)}`);
    } else probeThrough(agent, { command: hooks[0].command });
  };

  if (agents.includes('codex')) {
    const dir = codexDir(env, home), shim = join(target, AGENT_SHIMS.codex);
    const t = readCodexToml(readText(join(dir, 'config.toml')) ?? '');
    if (t.hooks !== true) problems.push(`codex: ${join(dir, 'config.toml')} does not set [features] hooks = true: ${fix('codex')}`);
    if (t.profile !== undefined && t.profiles.get(t.profile) === false) problems.push(`codex: ${join(dir, 'config.toml')} selects profile "${t.profile}", which sets hooks = false: change it by hand`);
    const hooks = guardHooks(readJson(join(dir, 'hooks.json'))?.hooks?.PreToolUse, shim);
    if (!hooks.length) problems.push(`codex: no PreToolUse hook with matcher .* in ${join(dir, 'hooks.json')} runs ${shim}: ${fix('codex')}`);
    else checkTimeoutAndProbe('codex', hooks);
  }
  if (agents.includes('agy')) {
    const shim = join(target, AGENT_SHIMS.agy);
    if (!seats.length) problems.push('agy: name each seat folder to check with --seat <folder>');
    for (const s of seats.map((x) => resolve(x))) {
      const file = join(s, '.agents', 'hooks.json');
      const group = readJson(file)?.['cb-guard'];
      const hooks = isObj(group) && group.enabled !== false ? guardHooks(group.PreToolUse, shim) : [];
      if (!hooks.length) problems.push(`agy: no cb-guard PreToolUse hook with matcher .* in ${file} runs ${shim}: ${fix('agy')}`);
      else checkTimeoutAndProbe('agy', hooks);
    }
  }
  if (agents.includes('opencode')) {
    const shim = join(target, AGENT_SHIMS.opencode), before = problems.length;
    for (const { file, template } of opencodePlugins(env, home)) {
      const text = readText(file);
      if (text === null) problems.push(`opencode: no ${file}: ${fix('opencode')}`);
      else if (text !== renderPlugin(template, node, shim)) problems.push(`opencode: ${file} is not the plugin this checkout writes for ${shim}: ${fix('opencode')}`);
    }
    if (problems.length === before) probeThrough('opencode', shim);
  }
  if (agents.includes('pi')) {
    const shim = join(target, AGENT_SHIMS.pi), file = join(target, PI_EXTENSION);
    if (readText(file) !== renderPlugin(PI_EXTENSION, node, shim)) problems.push(`pi: ${file} is not the extension this checkout writes for ${shim}: ${fix('pi')}`);
    else probeThrough('pi', shim);
  }
  if (agents.includes('cursor')) {
    const shim = join(target, AGENT_SHIMS.cursor), file = grokHookFile(env, home);
    const handlers = (readJson(file)?.hooks?.PreToolUse ?? []);
    const hooks = (Array.isArray(handlers) ? handlers : []).filter((e) => isObj(e) && e.matcher === '.*').flatMap((e) => (Array.isArray(e.hooks) ? e.hooks : []))
      .filter((h) => isObj(h) && (h.type ?? 'command') === 'command' && typeof h.command === 'string' && Array.isArray(h.args) && h.args.length === 1
        && hookPath(fwd(h.args[0]), win, home) === hookPath(fwd(shim), win, home));
    if (!hooks.length) problems.push(`cursor: no PreToolUse hook with matcher .* in ${file} runs ${shim} as node's one argument: ${fix('cursor')}`);
    else if (hooks.some(h => h.failClosed !== true || !Number.isFinite(h.timeout) || h.timeout < GROK_MIN_TIMEOUT_S)) {
      problems.push(`cursor: each guard hook in ${file} must set failClosed: true and a timeout of at least ${GROK_MIN_TIMEOUT_S} s: ${fix('cursor')}`);
    } else probeThrough('cursor', { argv: [hooks[0].command, hooks[0].args[0]] });
  }
  return { ok: problems.length === 0, problems, probes };
}

let main = false;
if (process.argv[1]) {
  try {
    main = import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    main = import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
  }
}
if (main) {
  const usage = 'usage: node kit/guard/install.mjs [--target <dir>] [--agents codex,agy,opencode,pi [--seat <folder>]...] [--check [--settings <file> | --no-wiring]]\n       sudo node kit/guard/install.mjs --agents cursor   (Grok seats: the root-owned /etc/grok hook; --check it without sudo)\n       node kit/guard/install.mjs [--check] --agents cursor --user   (a hand-run Grok only: ~/.grok/hooks, never accepted for a seat)';
  const args = process.argv.slice(2);
  const defaultTarget = join(homedir(), '.claude-board', 'guard');
  let target = defaultTarget;
  let settingsFile = null;
  let checkOnly = false;
  let noWiring = false;
  let bad = false;
  let agents = [];
  let userGrok = false;
  const seats = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--check') checkOnly = true;
    else if (args[i] === '--user') userGrok = true;
    else if (args[i] === '--no-wiring') noWiring = true;
    else if (args[i] === '--target' && args[i + 1] && !args[i + 1].startsWith('-')) target = args[++i];
    else if (args[i] === '--settings' && args[i + 1] && !args[i + 1].startsWith('-')) settingsFile = args[++i];
    else if (args[i] === '--agents' && args[i + 1] && !args[i + 1].startsWith('-')) agents = [...new Set(args[++i].split(',').map((a) => a.trim().toLowerCase()).filter(Boolean))];
    else if (args[i] === '--seat' && args[i + 1] && !args[i + 1].startsWith('-')) seats.push(args[++i]);
    else bad = true;
  }
  // #4609: only known agents; agy's hook is per seat folder, and a seat folder means nothing without agy
  if (agents.some((a) => !Object.hasOwn(AGENT_SHIMS, a)) || (agents.includes('agy') !== (seats.length > 0))) bad = true;
  // #6639: cursor's seat guard is the root-owned /etc/grok hook, installed on its own under sudo; --user is the hand-run hook
  const grokSystem = agents.includes('cursor') && !userGrok;
  if ((userGrok && !agents.includes('cursor')) || (grokSystem && agents.length > 1)) bad = true;
  // the wiring is this machine's ~/.claude/settings.json for the default target; for another target only when named
  // --no-wiring: the Claude settings file is not checked (CI, a machine with no ~/.claude); named agents always are
  if (checkOnly && !noWiring && !settingsFile && resolve(target) === resolve(defaultTarget)) settingsFile = join(homedir(), '.claude', 'settings.json');
  // PR 96 review I1: installing changes every session on this machine, so a board seat (CB_ROLE or CB_AGENT in its env)
  // may only --check; the fence also blocks an install run that clears those variables
  const seat = ['CB_ROLE', 'CB_AGENT'].find((k) => String(process.env[k] ?? '').trim());
  if (!bad && !checkOnly && seat) {
    console.error(`refused: ${seat} is set, so this is a board seat, and installing the guard is the owner's (it changes every session on this machine). Run it with --check, or install from your own terminal`);
    process.exitCode = 2;
  } else if (bad) {
    console.error(usage);
    if (agents.some((a) => !Object.hasOwn(AGENT_SHIMS, a))) console.error(`known agents: ${Object.keys(AGENT_SHIMS).join(', ')}`);
    if (agents.includes('agy') && !seats.length) console.error('agy needs --seat <folder> for each seat folder (its hook lives in <folder>/.agents/hooks.json)');
    if (seats.length && !agents.includes('agy')) console.error('--seat is for agy: add agy to --agents');
    if (grokSystem && agents.length > 1) console.error('cursor\'s seat hook is root-owned: run sudo node kit/guard/install.mjs --agents cursor on its own, and the other agents without sudo');
    if (userGrok && !agents.includes('cursor')) console.error('--user is for cursor: the hand-run Grok hook in ~/.grok/hooks');
    process.exitCode = 2;
  } else if (grokSystem) {
    const src = dirname(fileURLToPath(import.meta.url));
    if (checkOnly) {
      const c = checkGrokSystem(src);
      if (c.ok) console.log(`Grok seat guard: ${GROK_SYSTEM_DIR}/managed_config.toml runs root-owned ${grokSystemPaths().shim}, failClosed; ${c.probes} probes passed`);
      else for (const p of c.problems) console.log(`Grok seat guard: ${p}`);
      process.exitCode = c.ok ? 0 : 1;
    } else {
      const r = installGrokSystem(src);
      if (r.needsRoot) console.error(`the Grok seat guard is a root-owned file in ${GROK_SYSTEM_DIR}: run this once (nothing was written):\n${r.command}`);
      for (const f of r.changed) console.log(`wrote: ${f}`);
      if (r.ok && !r.changed.length) console.log('Grok seat guard: already installed, nothing changed');
      if (r.note) console.log(`note: ${r.note}`);
      if (r.ok) console.log(`then check it as yourself: node ${INSTALLER} --check --agents cursor`);
      for (const p of r.problems) console.error(`NOT installed: ${p}`);
      process.exitCode = r.ok ? 0 : 1;
    }
  } else {
    try {
      const r = installGuard(dirname(fileURLToPath(import.meta.url)), target, { checkOnly, agents });
      const files = [...GUARD_FILES, ...agents.map((a) => AGENT_SHIMS[a])].join(', ');
      if (checkOnly) {
        if (r.ok) console.log(`guard at ${r.target}: matches this checkout (${files})`);
        else console.log(`guard at ${r.target}: differs from this checkout: ${r.drift.join(', ')}; run node kit/guard/install.mjs --target ${r.target}${agents.length ? ` --agents ${agents.join(',')}` : ''}`);
        if (settingsFile) {
          const w = checkWiring(settingsFile, target);
          if (w.ok) console.log(`hook in ${settingsFile}: runs ${join(r.target, 'shim-claude.mjs')}, ${w.probes} probes passed`);
          else for (const p of w.problems) console.log(`hook: ${p}`);
          r.ok = r.ok && w.ok;
        }
        if (agents.length) {
          const a = checkAgentWiring(target, { agents, seats });
          if (a.ok) console.log(`agents ${agents.join(', ')}: wired to ${r.target}, ${a.probes} probes passed`);
          else for (const p of a.problems) console.log(`agent: ${p}`);
          r.ok = r.ok && a.ok;
        }
      } else if (r.ok) {
        console.log(`guard installed at ${r.target}: ${r.probes} probes passed`);
        if (agents.length) {
          const w = wireAgents(target, { agents, seats });
          for (const f of w.changed) console.log(`wired: ${f}`);
          if (!w.changed.length) console.log(`agents ${agents.join(', ')}: already wired, nothing changed`);
          for (const p of w.problems) console.error(`NOT wired: ${p}`);
          if (agents.includes('agy') && w.ok) console.log('agy loads a seat folder\'s hooks only once agy trusts that folder: trust each seat folder in agy');
          if (agents.includes('cursor') && w.ok) console.log('Grok runs this hook only in a folder it trusts: cb squad trust writes each seat folder into ~/.grok/trusted_folders.toml');
          r.ok = w.ok;
        }
      } else {
        console.error(`guard NOT installed at ${r.target} (left as it was): ${r.failures.length} of ${r.probes + r.failures.length} probes failed`);
        for (const f of r.failures) console.error(`  - ${f}`);
      }
      process.exitCode = r.ok ? 0 : 1;
    } catch (e) {
      console.error(`guard install failed (target left as it was or partly updated: run --check): ${e?.message ?? e}`);
      process.exitCode = 1;
    }
  }
}
