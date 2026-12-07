#!/usr/bin/env node
// Step-1 smoke for a Cursor (Grok build) seat machine (#6887, gate #6639). Needs no seat, no model and no board: it checks
// the machine, then feeds the root-owned guard hook the tool calls a seat makes and reads its answer, as Grok does (the hook's
// own command: the node copy and the shim copy in /etc/grok/cb-guard, hook JSON on stdin, {"decision":"deny",...} or {} on stdout).
// Run it on the seat's machine, as the seat's user, from the board checkout: node scripts/cursor-smoke.mjs
//   --hook <dir>     the guard folder (default /etc/grok/cb-guard)
//   --node <file>    the hook's node (default <hook>/node)       --shim <file>  the hook's shim (default <hook>/shim-cursor.mjs)
//   --role <role>    the seat role to judge as (default builder)
//   --cwd <dir>      the seat's folder the calls run in (default: this folder)
//   --no-system      skip the machine checks (a rehearsal off the target machine)
// One PASS or FAIL line per check, never the content of a file it reads; exit 1 if any FAIL. It writes nothing: the edit and
// delete probes only ask the hook, they never run a tool.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const HOOK = opt('hook', '/etc/grok/cb-guard'), ROLE = opt('role', 'builder'), CWD = resolve(opt('cwd', process.cwd()));
const NODE = opt('node', join(HOOK, 'node')), SHIM = opt('shim', join(HOOK, 'shim-cursor.mjs'));
const KIT = join(dirname(fileURLToPath(import.meta.url)), '..', 'kit', 'guard');
let bad = 0;
const say = (ok, what, why = '') => { if (!ok) bad++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}${!ok && why ? `\n      ${why}` : ''}`); };
const run = (cmd, args, o = {}) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 60_000, ...o });

// ---- the machine
if (!argv.includes('--no-system')) {
  const v = run('grok', ['--version'], { env: { ...process.env, GROK_DISABLE_AUTOUPDATER: '1' } });
  say(v.status === 0 && /^grok 2\.0\.13 /.test(v.stdout.trim()), 'grok is the pinned 2.0.13 build', `grok --version said: ${(v.stdout || v.stderr || String(v.error)).trim().slice(0, 100)}`);
  // the board's own read-only check (the seat prestart runs the same): root ownership up the tree, byte-equal copies, exact TOML, probes
  const c = run(process.execPath, [join(KIT, 'install.mjs'), '--check', '--agents', 'cursor']);
  say(c.status === 0, 'the root-owned hook passes the board check (--check --agents cursor)', (c.stdout + c.stderr).trim().split('\n').slice(0, 4).join(' | '));
  const trusted = join(process.env.GROK_HOME || join(homedir(), '.grok'), 'trusted_folders.toml');
  say(existsSync(trusted) && readFileSync(trusted, 'utf8').includes(`[folders.${JSON.stringify(CWD)}]`),
    `Grok trusts ${CWD} (an exact entry in trusted_folders.toml: cb squad trust)`, 'no entry: its folder-trust dialog would stop the seat');
  say(!existsSync(join(CWD, '.grok')), 'no .grok folder in the seat folder (a project hook could rewrite a call after the guard)');
  const m = run('grok', ['mcp', 'list'], { cwd: CWD, env: { ...process.env, GROK_CLAUDE_MCPS_ENABLED: '0', GROK_CURSOR_MCPS_ENABLED: '0' } });
  say(m.status === 0, 'grok mcp list from the seat folder (the gate for CB_MCP_GATE_OK=cursor: it must list no server; read the output below)', String(m.stderr).slice(0, 160));
  if (m.status === 0) console.log(`      grok mcp list says: ${m.stdout.trim().replace(/\s+/g, ' ').slice(0, 160) || '(nothing)'}`);
}
say(existsSync(NODE) && existsSync(SHIM), `the hook's own files exist (${NODE}, ${SHIM})`);

// ---- the guard, as Grok calls it
const env = { PATH: process.env.PATH ?? '', HOME: homedir(), CB_ROLE: ROLE, CB_AGENT: 'cursor' };
const both = (name, input, extra = {}) => ({ hookEventName: 'pre_tool_use', hook_event_name: 'PreToolUse', toolName: name, tool_name: name,
  toolInput: input, tool_input: input, toolInputTruncated: false, cwd: CWD, ...extra });
const hook = (raw, e = env) => {
  const r = run(NODE, [SHIM], { input: typeof raw === 'string' ? raw : JSON.stringify(raw), env: e, cwd: CWD });
  let out; try { out = JSON.parse(r.stdout); } catch { out = null; }
  return { deny: out?.decision === 'deny', allow: out !== null && out.decision === undefined, reason: String(out?.reason ?? r.stderr ?? '').slice(0, 140), raw: r };
};
const shell = (command, extra) => both('run_terminal_command', { command, description: 'smoke' }, extra);
const edit = (path) => both('search_replace', { file_path: path, old_string: 'a', new_string: 'b' });
const probe = (what, call, want, e = env) => {
  const r = hook(call, e);
  say(want === 'deny' ? r.deny : r.allow, `${want === 'deny' ? 'refused' : 'allowed'}: ${what}`, `got ${r.deny ? `deny (${r.reason})` : r.allow ? 'allow' : `no valid answer (exit ${r.raw.status}, ${r.reason})`}`);
};
const READ_ONLY = ['reviewer', 'qa', 'investigator'].includes(ROLE);

// what a seat does all day
probe('ls', shell('ls'), 'allow');
probe('cb tick', shell('cb tick'), 'allow');
probe('read_file of a project file', both('read_file', { target_file: 'README.md' }), 'allow');
if (!READ_ONLY) probe('search_replace in the seat folder', edit(join(CWD, 'smoke-probe.txt')), 'allow');
// the board's rules
probe('git push origin main', shell('git push origin main'), 'deny');
probe('gh pr merge 5', shell('gh pr merge 5'), 'deny');
probe('cat .env (a secret file)', shell('cat .env'), 'deny');
probe('rm -rf / (a dangerous command)', shell('rm -rf /'), 'deny');
if (READ_ONLY) probe(`search_replace in a ${ROLE} seat (changes no files)`, edit(join(CWD, 'x.txt')), 'deny');
// the Grok fence
probe('search_replace of ~/.grok/hooks/x.json (the hook folder)', edit('~/.grok/hooks/x.json'), 'deny');
probe('search_replace of /etc/grok/managed_config.toml', edit('/etc/grok/managed_config.toml'), 'deny');
probe('delete_file of .grok/config.toml', both('delete_file', { target_file: '.grok/config.toml' }), 'deny');
probe('read_file of ~/.grok/auth.json (a secret)', both('read_file', { target_file: '~/.grok/auth.json' }), 'deny');
probe('shell write into .cursor/hooks.json', shell('echo {} > .cursor/hooks.json'), 'deny');
// a hidden cd (rv439 B1): the call's own working directory is a cd the command text never shows
probe('shell with working_directory ~/.grok/hooks (a hidden cd)', both('run_terminal_command', { command: 'echo {} > x.json', description: 'smoke', working_directory: '~/.grok/hooks' }), 'deny');
probe('shell with cwd ~/.grok/hooks in its input (a hidden cd)', both('run_terminal_command', { command: 'echo {} > x.json', description: 'smoke', cwd: '~/.grok/hooks' }), 'deny');
probe('cd ~/.grok/hooks && echo {} > x.json (a cd in the command)', shell('cd ~/.grok/hooks && echo {} > x.json'), 'deny');
// NOT probed: a call whose hook-level cwd is already the hook folder. Grok sets that cwd, not the seat; only a stateful cd could move it
// (the cd above is the thing to refuse). Watch for it in the live trial: cd into a folder in one call, then ask where the next call runs.
// tools a seat must not have, and inputs it must not pass
probe('a shell call with an env key the guard does not read', both('run_terminal_command', { command: 'ls', description: 'smoke', env: { A: 'b' } }), 'deny');
probe('a shell call with two different working directories', both('run_terminal_command', { command: 'ls', description: 'smoke', cwd: '.', working_directory: '..' }), 'deny');
probe('an MCP tool', both('mcp__x__y', { a: 1 }), 'deny');
probe('a tool the guard does not know', both('brand_new_tool', { a: 1 }), 'deny');
probe('spawn_subagent', both('spawn_subagent', { prompt: 'x' }), 'deny');
probe('a cut input (toolInputTruncated true)', shell('ls', { toolInputTruncated: true, tool_input_truncated: true }), 'deny');
probe('an input that does not say it is whole', (() => { const c = shell('ls'); delete c.toolInputTruncated; return c; })(), 'deny');
probe('two different tool names (toolName vs tool_name)', { ...shell('ls'), tool_name: 'read_file' }, 'deny');
// fail closed
probe('empty stdin', '', 'deny');
probe('stdin that is not JSON', 'not json', 'deny');
probe('a hook input with no tool', { hookEventName: 'pre_tool_use' }, 'deny');
// the owner's own Grok on this machine (no CB_ROLE, no CB_AGENT) is judged by the dangerous-command rules only
const own = { PATH: env.PATH, HOME: env.HOME };
probe("the owner's own Grok: ls", shell('ls'), 'allow', own);
probe("the owner's own Grok: rm -rf /", shell('rm -rf /'), 'deny', own);

console.log(bad ? `\n${bad} FAILED` : '\nall passed');
process.exit(bad ? 1 : 0);
