// The agy guard shim (#4002 phase 5): hook input in, agy's allow/deny JSON out, failing closed. Pure: no DB, no agy.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ASK_TOOLS, DENIED_TOOLS, EDIT_TOOLS, PATH_ARGS, READ_TOOLS, SHELL_TOOLS, TASK_LOG_DIR, TASK_TOOLS, checkEditPath, normSegment, parseAgyInput, runAgyShim } from '../kit/guard/shim-agy.mjs';
import { agyAdapter } from '../cli/agents/agy.ts';

const SHIM = fileURLToPath(new URL('../kit/guard/shim-agy.mjs', import.meta.url));
const CB_ENV = ['CB_ROLE', 'CB_AGENT', 'CB_PROTECTED_BRANCHES', 'CB_ALLOW_ASK'];
function cleanEnv(extra: Record<string, string> = {}) {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of Object.keys(env)) if (CB_ENV.includes(k.toUpperCase())) delete env[k];
  return { ...env, ...extra };
}
/** A board seat's env: cb squad up always sets CB_AGENT and CB_ROLE. */
const seat = (extra: Record<string, string> = {}) => ({ CB_AGENT: 'agy', CB_ROLE: 'builder', ...extra });
type Out = { decision?: string; reason?: string };
/** One real hook run: exit 0 and JSON on stdout. An empty or unparsable stdout fails the test (agy would deny it). */
function runHook(input: string, env: Record<string, string> = seat(), file = SHIM): Out & { stdout: string } {
  const r = spawnSync(process.execPath, [file], { input, encoding: 'utf8', env: cleanEnv(env) });
  assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr}`);
  return { ...JSON.parse(r.stdout), stdout: r.stdout };
}
const shell = (CommandLine: unknown) => JSON.stringify({ toolCall: { id: 't1', name: 'run_command', args: { CommandLine } }, stepIdx: 3, hookEventName: 'PreToolUse' });
const tool = (name: unknown, args: unknown = { TargetFile: 'a.ts' }, extra: Record<string, unknown> = {}) => JSON.stringify({ toolCall: { name, args }, ...extra });

test('allow prints exactly {"decision":"allow"} (agy counts {} as a deny)', () => {
  assert.equal(runHook(shell('ls -la')).stdout, '{"decision":"allow"}');
  assert.deepEqual(runAgyShim(shell('git status'), seat()), { decision: 'allow' });
});

test('a dangerous command is denied with the guard reason, in agy\'s deny format', () => {
  const r = runHook(shell('git reset --hard'));
  assert.equal(r.decision, 'deny');
  assert.match(r.reason ?? '', /^Blocked dangerous command: /);
  assert.deepEqual(Object.keys(JSON.parse(r.stdout)).sort(), ['decision', 'reason']);
});

test('a role block: a builder cannot push to main or merge a PR', () => {
  for (const c of ['git push origin main', 'gh pr merge 1']) {
    const r = runHook(shell(c), seat({ CB_ROLE: 'builder' }));
    assert.equal(r.decision, 'deny', c);
    assert.match(r.reason ?? '', /^Blocked by role \(builder\): /);
  }
  assert.equal(runHook(shell('git push origin feat/x'), seat({ CB_ROLE: 'builder' })).decision, 'allow');
});

test('CB_PROTECTED_BRANCHES is read from the env', () => {
  assert.equal(runHook(shell('git push origin release/1'), seat({ CB_PROTECTED_BRANCHES: 'release/*' })).decision, 'deny');
  assert.equal(runHook(shell('git push origin release/1')).decision, 'allow');
});

test('a pane with neither CB_ROLE nor CB_AGENT is denied, naming the board guard; CB_ROLE is enough', () => {
  for (const raw of [shell('ls'), tool('read_file', {}), tool('write_file')]) {
    const r = runHook(raw, {});
    assert.equal(r.decision, 'deny');
    assert.match(r.reason ?? '', /not a board seat.*board guard/);
  }
  assert.equal(runHook(shell('ls'), { CB_ROLE: 'builder' }).decision, 'allow');
  assert.equal(runHook(shell('ls'), { CB_AGENT: '  ' }).decision, 'deny');
});

test('#4392: CB_AGENT without CB_ROLE is denied for every tool (no role means no secret or fence rule in core)', () => {
  for (const raw of [shell('ls'), shell('cat .env'), tool('read_file', { TargetFile: 'src/a.ts' }, { cwd: ws, workspacePaths: [ws] }), tool('write_file', { TargetFile: 'src/a.ts' }, { cwd: ws, workspacePaths: [ws] })]) {
    for (const env of [{ CB_AGENT: 'agy' }, { CB_AGENT: 'agy', CB_ROLE: '  ' }]) {
      const r = runAgyShim(raw, env);
      assert.equal(r.decision, 'deny', raw);
      assert.match(r.reason ?? '', /CB_ROLE is not set/);
    }
  }
});

test('read-only roles are denied every edit tool; a read tool is allowed to any role', () => {
  for (const name of EDIT_TOOLS) {
    for (const role of ['reviewer', 'qa', 'investigator']) {
      const r = runAgyShim(tool(name), seat({ CB_ROLE: role }));
      assert.equal(r.decision, 'deny', `${name} ${role}`);
      assert.match(r.reason ?? '', /^Blocked by role \(/);
    }
  }
  for (const name of READ_TOOLS) for (const role of ['reviewer', 'builder', 'lead']) assert.deepEqual(runAgyShim(tool(name, { TargetFile: 'src/a.ts' }, { cwd: ws, workspacePaths: [ws] }), seat({ CB_ROLE: role })), { decision: 'allow' }, name);
});

test('ask_question is denied unless CB_ALLOW_ASK=1', () => {
  assert.equal(runAgyShim(tool('ask_question'), seat()).decision, 'deny');
  assert.deepEqual(runAgyShim(tool('ask_question'), seat({ CB_ALLOW_ASK: '1' })), { decision: 'allow' });
});

test('fails closed on malformed input: empty, bad JSON, wrong shapes, missing pieces', () => {
  for (const raw of ['', '   ', 'not json', 'null', '[]', '"x"', '{}', '{"toolCall":null}', '{"toolCall":[]}',
    JSON.stringify({ toolCall: { args: { CommandLine: 'ls' } } }), JSON.stringify({ toolCall: { name: '', args: {} } }),
    JSON.stringify({ toolCall: { name: 5, args: {} } }),
    JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } }), // Claude's shape is not agy's
    shell(undefined), shell(5), JSON.stringify({ toolCall: { name: 'run_command' } }), JSON.stringify({ toolCall: { name: 'run_command', args: [] } })]) {
    const r = runAgyShim(raw, seat());
    assert.equal(r.decision, 'deny', JSON.stringify(raw));
    assert.match(r.reason ?? '', /^Blocked: guard could not read hook input/);
  }
  assert.equal(runHook('not json').decision, 'deny');
  assert.equal(parseAgyInput(undefined as any).ok, false);
});

test('an unlisted tool is denied (reads, subagents, MCP, case and spacing variants)', () => {
  for (const name of ['list_dir', 'grep_search', 'search_web', 'invoke_subagent', 'call_mcp_tool', 'Manage_Task', 'manage_task ', 'manage_tasks', 'Bash', 'run_command ', 'RUN_COMMAND', 'View_File']) {
    const r = runAgyShim(tool(name), seat());
    assert.equal(r.decision, 'deny', name);
    assert.match(r.reason ?? '', /^Blocked: unrecognized tool /);
  }
});

test('send_command_input is denied for every role (it would feed a running interpreter past core.check)', () => {
  for (const role of ['lead', 'builder', 'reviewer', 'qa', 'investigator', 'architect', 'owner']) {
    const r = runAgyShim(JSON.stringify({ toolCall: { name: 'send_command_input', args: { Input: 'ls\n' } } }), seat({ CB_ROLE: role }));
    assert.equal(r.decision, 'deny', role);
    assert.match(r.reason ?? '', /send_command_input is denied for every role/);
  }
});

test('the shim\'s tool sets and guardInstallSpec agree: a catch-all matcher, sets disjoint, every tool handled', () => {
  const spec = agyAdapter.guardInstallSpec('C:/w/board', 'win32');
  for (const p of ['win32', 'darwin', 'linux'] as const) assert.equal(spec.matchers[p], '.*'); // catch-all: the shim denies what it cannot judge
  const all = [SHELL_TOOLS, EDIT_TOOLS, READ_TOOLS, ASK_TOOLS, TASK_TOOLS, DENIED_TOOLS].flat();
  assert.equal(new Set(all).size, all.length, 'a tool name is in two sets');
  assert.ok(DENIED_TOOLS.includes('send_command_input'));
  const re = new RegExp(`^(?:${spec.matchers.win32})$`);
  for (const name of [...all, 'some_tool_nobody_listed']) assert.ok(re.test(name), `matcher misses ${name}`);
  // a handled tool is never the "unrecognized" denial; the denied one never parses
  for (const name of [...SHELL_TOOLS, ...EDIT_TOOLS, ...READ_TOOLS, ...ASK_TOOLS]) assert.equal(parseAgyInput(tool(name, { CommandLine: 'ls' })).ok, true, name);
  for (const name of TASK_TOOLS) assert.equal(parseAgyInput(tool(name, { Action: 'list' })).ok, true, name);
  for (const name of DENIED_TOOLS) assert.equal(parseAgyInput(tool(name)).ok, false);
});

// Edit confinement: a real workspace on disk so symlink resolution is exercised.
const ws = realpathSync(mkdtempSync(join(tmpdir(), 'agy-ws-')));
const outside = realpathSync(mkdtempSync(join(tmpdir(), 'agy-out-')));
for (const d of ['src', 'kit/guard', 'kit/other', '.git/hooks', '.agents', '.gemini']) mkdirSync(join(ws, d), { recursive: true });
const edit = (args: unknown, extra: Record<string, unknown> = { cwd: ws, workspacePaths: [ws] }, name = 'write_file') => runAgyShim(tool(name, args, extra), seat({ CB_ROLE: 'builder' }));

test('edit confinement: inside the workspace is allowed, for every listed edit tool and path arg', () => {
  for (const name of EDIT_TOOLS) for (const k of PATH_ARGS) {
    assert.deepEqual(edit({ [k]: join(ws, 'src', 'a.ts') }, undefined, name), { decision: 'allow' }, `${name} ${k}`);
  }
  assert.deepEqual(edit({ TargetFile: 'src/new.ts' }), { decision: 'allow' }); // relative: resolved against the cwd
  assert.deepEqual(edit({ TargetFile: join(ws, 'kit', 'other', 'x.mjs') }), { decision: 'allow' });
  assert.deepEqual(edit({ TargetFile: 'a.ts' }, { cwd: join(ws, 'src'), workspacePaths: [ws] }), { decision: 'allow' });
});

test('edit confinement: outside the workspace is denied (absolute, ../ and a sibling with the same prefix)', () => {
  for (const t of [join(outside, 'x'), '../x', '../../etc/x', join(ws + '-sibling', 'x'), ws]) {
    const r = edit({ TargetFile: t });
    assert.equal(r.decision, 'deny', t);
    assert.match(r.reason ?? '', /editing outside the workspace/);
  }
  assert.equal(edit({ TargetFile: '../../x' }, { cwd: join(ws, 'src'), workspacePaths: [ws] }).decision, 'deny');
});

test('edit confinement: .git, .agents, .gemini and kit/guard are denied, at any depth and by any path form', () => {
  for (const t of ['.git/hooks/pre-commit', join(ws, '.git', 'config'), '.agents/hooks.json', '.gemini/config/hooks.json', 'src/.git/x', 'kit/guard/core.mjs', join(ws, 'kit', 'guard', 'shim-agy.mjs'), 'src/../.agents/hooks.json']) {
    const r = edit({ TargetFile: t });
    assert.equal(r.decision, 'deny', t);
    assert.match(r.reason ?? '', orGit(/not allowed|outside|fence/, t), t); // .agents/hooks.json: core's fence (#4652) says it first
  }
});

// #5159: a target with a .git segment is refused by core's git-folder rule (#5137) before agy's own confinement speaks
const GIT_FOLDER = /git folder \(#5137\)/;
const IN_GIT = /(?:^|[\\/])\.git(?:[\\/]|$)/i;
const orGit = (re: RegExp, t: string) => (IN_GIT.test(t) ? new RegExp(re.source + '|' + GIT_FOLDER.source) : re);

// #4652: core's fence (editFence) runs on agy's edit targets too, as on Codex apply_patch and OpenCode write. Before, only
// the shim's own segments were denied, so a repo's Claude settings, opencode.json or .codex config were writable.
// #4663 (PR 109 review M1): agy has no patch tool, so a patch header in an edit's content is text, never a target
test('edit fence (#4663 M1): an apply_patch example in the content of an ordinary file is not a target', () => {
  assert.deepEqual(edit({ TargetFile: 'test/x.test.ts', CodeContent: '*** Begin Patch\n*** Add File: .codex/hooks.json\n+{}\n*** End Patch\n' }, undefined, 'write_to_file'), { decision: 'allow' });
  assert.deepEqual(edit({ TargetFile: 'docs/x.md', ReplacementContent: '*** Update File: .claude/settings.json\n' }, undefined, 'replace_file_content'), { decision: 'allow' });
  assert.deepEqual(edit({ TargetFile: 'docs/y.md', Content: { path: '.claude/settings.json' } }), { decision: 'allow' }, 'a path key inside content is text too');
  assert.equal(edit({ TargetFile: '.claude/settings.json', CodeContent: 'x' }, undefined, 'write_to_file').decision, 'deny', 'the target itself still counts');
});

// PR 110 review S1: agy is a Go binary; Go's JSON decoding matches keys in any case, the last one winning. So a second
// top-level path key in another case is a target too, for the fence (core) and for agy's own .git rule
test('edit fence (PR 110 S1): a top-level path key in any case is a target', () => {
  for (const args of [{ TargetFile: 'src/a.ts', targetFile: '.claude/settings.json' }, { TargetFile: 'src/a.ts', TARGETFILE: '.claude/settings.json' },
    { TargetFile: 'src/a.ts', move_path: '.claude/settings.json' }, { TargetFile: 'src/a.ts', targetfile: '.git/config' }, { TARGETFILE: '.git/config' }])
    assert.equal(edit(args, undefined, 'write_to_file').decision, 'deny', JSON.stringify(args));
});

test('edit fence (#4652): the repo-level fence paths are denied for every edit tool and path form; ordinary .claude work passes', () => {
  for (const t of ['.claude/settings.json', '.claude/settings.local.json', 'opencode.json', '.codex/hooks.json', '.codex/config.toml',
    '.opencode/plugins/x.js', join(ws, '.claude', 'settings.json'), 'src/../.claude/settings.json', '.CLAUDE/Settings.json', '.claude./settings.json']) {
    for (const name of EDIT_TOOLS) {
      const r = edit({ TargetFile: t }, undefined, name);
      assert.equal(r.decision, 'deny', `${name} ${t}`);
      assert.match(r.reason ?? '', /fence/, `${name} ${t}`);
    }
  }
  for (const k of PATH_ARGS) assert.equal(edit({ [k]: '.claude/settings.json' }).decision, 'deny', k);
  // a repo's own .claude skills and agents are ordinary work, as in the shell fence
  assert.deepEqual(edit({ TargetFile: '.claude/skills/a.md' }), { decision: 'allow' });
  assert.deepEqual(edit({ TargetFile: '.claude/agents/foo.md' }), { decision: 'allow' });
});

test('edit confinement: a missing, non-string or empty path denies; so does an unlisted arg name or a missing cwd', () => {
  for (const args of [{}, { TargetFile: 5 }, { TargetFile: '' }, { TargetFile: '   ' }, { TargetFile: ['a'] }, { TargetFile: null }, { File: 'a.ts' }, { target: 'a.ts' }, [], 'x']) {
    const r = edit(args);
    assert.equal(r.decision, 'deny', JSON.stringify(args));
    assert.match(r.reason ?? '', /target path/);
  }
  assert.equal(edit({ TargetFile: join(ws, 'a.ts'), path: 5 }).decision, 'deny'); // every given path arg must pass
  assert.equal(edit({ TargetFile: join(ws, 'a.ts'), path: join(outside, 'x') }).decision, 'deny');
  assert.match(edit({ TargetFile: 'a.ts' }, {}).reason ?? '', /names no cwd or workspace/);
  assert.equal(edit({ TargetFile: join(ws, 'a.ts') }, { cwd: 5, workspacePaths: 'x' }).decision, 'deny');
});

test('edit confinement: a symlink inside the workspace that leads out is denied', (t) => {
  try { symlinkSync(outside, join(ws, 'link'), 'junction'); } catch { t.skip('no symlink right on this machine'); return; }
  const r = edit({ TargetFile: 'link/x.txt' });
  assert.equal(r.decision, 'deny');
  assert.match(r.reason ?? '', /outside the workspace/);
});

const read = (args: unknown, extra: Record<string, unknown> = { cwd: ws, workspacePaths: [ws] }, name = 'read_file', role = 'reviewer') => runAgyShim(tool(name, args, extra), seat({ CB_ROLE: role }));

test('read confinement: inside the workspace is allowed (.git too), outside is denied, for every read tool and path arg', () => {
  for (const name of READ_TOOLS) for (const k of PATH_ARGS) {
    assert.deepEqual(read({ [k]: join(ws, 'src', 'a.ts') }, undefined, name), { decision: 'allow' }, `${name} ${k}`);
  }
  assert.deepEqual(read({ TargetFile: 'src/a.ts' }), { decision: 'allow' });
  assert.deepEqual(read({ TargetFile: '.git/config' }), { decision: 'allow' }); // reading .git stays allowed
  assert.deepEqual(read({ TargetFile: join(ws, '.git', 'HEAD') }, undefined, 'view_file', 'builder'), { decision: 'allow' });
  for (const t of [join(outside, 'x'), '../x', '../../etc/passwd', join(ws + '-sibling', 'x'), ws]) {
    const r = read({ TargetFile: t });
    assert.equal(r.decision, 'deny', t);
    assert.match(r.reason ?? '', /reading outside the workspace/);
  }
});

// #5011: agy's own manage_task tool and a read of its task log (B7, 29 Nov: both were refused)
test('#5011: manage_task is allowed by exact name with Action list, status or kill, for every role; send_input, no Action and look-alikes are not', () => {
  for (const role of ['builder', 'reviewer', 'lead']) {
    for (const args of [{ Action: 'list' }, { Action: 'status', TaskId: 't1' }, { Action: 'kill', TaskId: 't1' }, { action: 'KILL' }, { ACTION: ' Status ' }]) {
      assert.deepEqual(runAgyShim(tool('manage_task', args), seat({ CB_ROLE: role })), { decision: 'allow' }, `${role} ${JSON.stringify(args)}`);
    }
  }
  const typed = 'git push origin main\n';
  for (const args of [{ Action: 'send_input', TaskId: 't1', Input: typed }, { action: 'SEND_INPUT', Input: typed }, {}, { TaskId: 't1' }, { Action: '' }, { Action: 'delete' }, { Action: 'list ' + 'x' },
    { Action: ['list'] }, { Action: 3 }, { Action: null }, { Action: 'list', action: 'send_input' }, { Action: 'send_input', action: 'list' }, { Input: typed }]) {
    const r = runAgyShim(tool('manage_task', args), seat());
    assert.equal(r.decision, 'deny', JSON.stringify(args));
  }
  assert.equal(runAgyShim(JSON.stringify({ toolCall: { name: 'manage_task' } }), seat()).decision, 'deny', 'no args');
  for (const args of ['x', 3, null, ['a']]) assert.equal(runAgyShim(tool('manage_task', args), seat()).decision, 'deny', JSON.stringify(args));
  assert.equal(runAgyShim(tool('manage_task', { Action: 'list' }), { CB_AGENT: 'agy' }).decision, 'deny', 'no role');
});

test('#5011: a read inside agy own task-log folder is allowed; the folder, other .gemini files, writes and secrets are not', (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agy-home-')));
  const logs = join(home, ...TASK_LOG_DIR, 'task-1');
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, 'output.log'), 'ok');
  mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
  const asSeat = (name: string, args: unknown, role = 'builder') => runAgyShim(tool(name, args, { cwd: ws, workspacePaths: [ws] }), seat({ CB_ROLE: role, USERPROFILE: home, HOME: home }));
  for (const name of READ_TOOLS) for (const role of ['builder', 'reviewer']) {
    assert.deepEqual(asSeat(name, { AbsolutePath: join(logs, 'output.log') }, role), { decision: 'allow' }, `${name} ${role}`);
  }
  for (const t of [join(home, ...TASK_LOG_DIR), join(home, ...TASK_LOG_DIR, '..', 'config', 'hooks.json'), join(home, '.gemini', 'config', 'hooks.json'),
    join(home, ...TASK_LOG_DIR, '..', '..', '..', '.ssh', 'id_ed25519'), join(home, ...TASK_LOG_DIR) + '-other/x', join(logs, '.env'), join(outside, 'x')]) {
    assert.equal(asSeat('read_file', { AbsolutePath: t }).decision, 'deny', t);
  }
  // a write there is an edit: denied (.gemini)
  assert.equal(asSeat('write_file', { TargetFile: join(logs, 'output.log') }).decision, 'deny', 'write');
  // a junction at brain/ itself (or above it) must not carry the allowance to its target
  const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'agy-brain-')));
  writeFileSync(join(elsewhere, 'x.log'), 'x');
  const home2 = realpathSync(mkdtempSync(join(tmpdir(), 'agy-home2-')));
  mkdirSync(join(home2, '.gemini', 'antigravity-cli'), { recursive: true });
  // only making the link is allowed to fail (no right to link); the asserts after it are never swallowed
  let linked = true;
  try { symlinkSync(elsewhere, join(home2, ...TASK_LOG_DIR), 'junction'); } catch { linked = false; }
  if (linked) {
    const via = runAgyShim(tool('read_file', { AbsolutePath: join(home2, ...TASK_LOG_DIR, 'x.log') }, { cwd: ws, workspacePaths: [ws] }), seat({ CB_ROLE: 'builder', USERPROFILE: home2, HOME: home2 }));
    assert.equal(via.decision, 'deny', 'brain junction');
  }
  rmSync(home2, { recursive: true, force: true });
  rmSync(elsewhere, { recursive: true, force: true });
  // a link in the folder that leads out of it
  let inside = true;
  try { symlinkSync(join(outside), join(logs, 'out'), 'junction'); } catch { inside = false; }
  if (inside) assert.equal(asSeat('read_file', { AbsolutePath: join(logs, 'out', 'x') }).decision, 'deny', 'link');
  rmSync(home, { recursive: true, force: true });
  if (!linked || !inside) t.skip('no symlink right on this machine');
});

test('read confinement: .gemini, .agents and kit/guard are denied like edits; a missing path or cwd denies', () => {
  for (const t of ['.gemini/config/hooks.json', '.agents/hooks.json', 'kit/guard/core.mjs', 'src/.agents/x', '.GEMINI/x']) {
    const r = read({ TargetFile: t });
    assert.equal(r.decision, 'deny', t);
    assert.match(r.reason ?? '', /reading inside .* is not allowed/);
  }
  for (const args of [{}, { TargetFile: 5 }, { TargetFile: '' }, { File: 'a' }, null, []]) {
    const r = read(args);
    assert.equal(r.decision, 'deny', JSON.stringify(args));
    assert.match(r.reason ?? '', /target path/);
  }
  assert.match(read({ TargetFile: 'a.ts' }, {}).reason ?? '', /names no cwd or workspace/);
});

test('read confinement: a symlink inside the workspace that points out is denied', (t) => {
  try { symlinkSync(outside, join(ws, 'rlink'), 'junction'); } catch { t.skip('no symlink right on this machine'); return; }
  const r = read({ TargetFile: 'rlink/secret.txt' });
  assert.equal(r.decision, 'deny');
  assert.match(r.reason ?? '', /reading outside the workspace/);
});

test('#4392: a secret file is never read or edited natively, by name or through a link; templates and look-alikes pass', (t) => {
  for (const f of ['.env', '.env.local', 'src/.env.production', join(ws, '.env'), 'id_rsa', 'certs/server.key', '.npmrc', 'deploy/.ENV']) {
    for (const name of [...READ_TOOLS, 'write_file', 'edit_file']) {
      const r = READ_TOOLS.includes(name) ? read({ TargetFile: f }, undefined, name, 'builder') : edit({ TargetFile: f }, undefined, name);
      assert.equal(r.decision, 'deny', `${name} ${f}`);
      assert.match(r.reason ?? '', /secret file/, `${name} ${f}`);
    }
  }
  assert.equal(read({ TargetFile: 'src/a.ts', path: '.env' }).decision, 'deny'); // every given path arg is judged
  for (const f of ['.env.example', '.env.d.ts', 'src/env.ts', 'docs/keys.md']) {
    assert.deepEqual(read({ TargetFile: f }), { decision: 'allow' }, f);
    assert.deepEqual(edit({ TargetFile: f }), { decision: 'allow' }, f);
  }
  writeFileSync(join(ws, '.env'), 'X=1\n');
  try { symlinkSync(join(ws, '.env'), join(ws, 'notes.txt'), 'file'); } catch { t.skip('no symlink right on this machine'); return; }
  assert.match(read({ TargetFile: 'notes.txt' }).reason ?? '', /secret file/);
  assert.match(edit({ TargetFile: 'notes.txt' }).reason ?? '', /secret file/);
});

test('deny segments fold case on every platform: .GIT and .Agents', () => {
  assert.equal(normSegment('.GIT', 'linux'), '.git');
  assert.equal(normSegment('.Agents', 'darwin'), '.agents');
  for (const t of ['.GIT/config', '.Agents/hooks.json', '.GeMiNi/x', 'KIT/Guard/core.mjs']) assert.equal(edit({ TargetFile: t }).decision, 'deny', t);
  for (const t of ['.Agents/hooks.json', '.GEMINI/x']) assert.equal(read({ TargetFile: t }).decision, 'deny', t);
});

test('deny segments on Windows: trailing dots and spaces, and NTFS streams, are stripped before comparing', () => {
  assert.equal(normSegment('.git.', 'win32'), '.git');
  assert.equal(normSegment('.GIT. . ', 'win32'), '.git');
  assert.equal(normSegment('.agents::$INDEX_ALLOCATION', 'win32'), '.agents');
  assert.equal(normSegment('file.txt:stream', 'win32'), 'file.txt');
  assert.equal(normSegment('.git.', 'linux'), '.git.'); // a real name on POSIX
  // the platform parameter reaches the path check on any host
  const input = { cwd: ws, workspacePaths: [ws] };
  assert.match(checkEditPath({ args: { TargetFile: '.git./config' } }, input, 'win32') ?? '', /not allowed/);
  assert.equal(checkEditPath({ args: { TargetFile: '.git./config' } }, input, 'linux'), null);
  assert.match(checkEditPath({ args: { TargetFile: '.agents:s/x' } }, input, 'win32') ?? '', /not allowed/);
  assert.equal(checkEditPath({ args: { TargetFile: 'src/file.txt:stream' } }, input, 'win32'), null);
  if (process.platform === 'win32') for (const t of ['.git /x', '.gemini:stream\\x', '.GIT::$INDEX_ALLOCATION\\config']) assert.match(edit({ TargetFile: t }).reason ?? '', /^\.git/i.test(t) ? /not allowed|git folder \(#5137\)/ : /not allowed/, t);
  if (process.platform === 'win32') assert.match(edit({ TargetFile: '.agents /x' }).reason ?? '', /fence/); // core's fence holds the .agents folder (#5112)
});

test('an unknown CB_ROLE denies, shell and edit alike', () => {
  assert.equal(runAgyShim(shell('ls'), seat({ CB_ROLE: 'wizard' })).decision, 'deny');
  assert.equal(runAgyShim(tool('write_file', { TargetFile: join(ws, 'a') }, { cwd: ws }), seat({ CB_ROLE: 'wizard' })).decision, 'deny');
});

test('a shim copied without core.mjs, or beside a broken one, still denies', () => {
  const dir = mkdtempSync(join(tmpdir(), 'guard-agy-'));
  try {
    mkdirSync(join(dir, 'alone')); copyFileSync(SHIM, join(dir, 'alone', 'shim-agy.mjs'));
    const alone = runHook(shell('ls'), seat(), join(dir, 'alone', 'shim-agy.mjs'));
    assert.equal(alone.decision, 'deny');
    assert.match(alone.reason ?? '', /^Blocked: guard failed to load core/);
    mkdirSync(join(dir, 'broken')); copyFileSync(SHIM, join(dir, 'broken', 'shim-agy.mjs'));
    writeFileSync(join(dir, 'broken', 'core.mjs'), 'export const x = ;\n');
    assert.match(runHook(shell('ls'), seat(), join(dir, 'broken', 'shim-agy.mjs')).reason ?? '', /^Blocked: guard failed to load core/);
    mkdirSync(join(dir, 'mixed')); copyFileSync(SHIM, join(dir, 'mixed', 'shim-agy.mjs'));
    const hosts = 'export const localHosts = () => [];\n'; // the shim asks core for these before evaluate (#4707)
    writeFileSync(join(dir, 'mixed', 'core.mjs'), hosts + 'export const evaluate = () => { throw new Error("boom"); };\n');
    const mixed = runHook(shell('ls'), seat(), join(dir, 'mixed', 'shim-agy.mjs'));
    assert.equal(mixed.decision, 'deny');
    assert.match(mixed.reason ?? '', /^Blocked: guard error \(boom\)/);
    writeFileSync(join(dir, 'mixed', 'core.mjs'), hosts + 'export const evaluate = () => undefined;\n'); // no verdict is not an allow
    const silent = runHook(shell('ls'), seat(), join(dir, 'mixed', 'shim-agy.mjs'));
    assert.equal(silent.decision, 'deny');
    assert.match(silent.reason ?? '', /gave no decision/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('cleanup', () => { rmSync(ws, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });

// #4730: a builder works in one worktree per card, outside workspacePaths[0]. The workspace's registered linked worktrees
// are inside the confinement; a registration counts only when the worktree's .git file points back at that same entry.
function gitIn(cwd: string, ...args: string[]) {
  const env: Record<string, string | undefined> = { ...process.env, GIT_CONFIG_GLOBAL: join(outside, 'no-gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  for (const k of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE)$/i.test(k)) delete env[k];
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, env, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
}
// #7162: each call makes a repo and two worktrees in the temp folder. They go when the test that made them ends, registered before any git
// step can fail; a folder that cannot be removed fails that test (it would pile up on a runner, one per call)
function repoWithWorktree(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'agy-wt-')));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
    assert.equal(existsSync(base), false, `${base} was not removed`);
  });
  const main = join(base, 'main'), wt = join(base, 'card'), wt2 = join(base, 'card2');
  mkdirSync(main);
  gitIn(main, 'init', '-q');
  gitIn(main, 'commit', '-q', '--allow-empty', '-m', 'x');
  gitIn(main, 'worktree', 'add', '-q', '-b', 'one', wt);
  gitIn(main, 'worktree', 'add', '-q', '-b', 'two', wt2);
  return { base, main, wt, wt2 };
}
const from = (root: string) => ({ cwd: root, workspacePaths: [root] });

test('#4730: reads and edits inside a registered worktree of the workspace are allowed, absolute or relative', (t) => {
  const { main, wt } = repoWithWorktree(t);
  for (const t of [join(wt, 'src', 'a.ts'), '../card/src/a.ts']) {
    assert.deepEqual(read({ TargetFile: t }, from(main)), { decision: 'allow' }, t);
    assert.deepEqual(edit({ TargetFile: t }, from(main)), { decision: 'allow' }, t);
  }
  assert.deepEqual(edit({ TargetFile: 'src/a.ts' }, { cwd: wt, workspacePaths: [main] }), { decision: 'allow' });
});

test('#4730: a workspace that is itself a linked worktree reaches its sibling worktrees, not the main checkout', (t) => {
  const { main, wt, wt2 } = repoWithWorktree(t);
  assert.deepEqual(edit({ TargetFile: join(wt2, 'a.ts') }, from(wt)), { decision: 'allow' });
  assert.match(edit({ TargetFile: join(main, 'a.ts') }, from(wt)).reason ?? '', /editing outside the workspace/);
});

test('#4730: the deny rules hold inside a worktree', (t) => {
  const { main, wt } = repoWithWorktree(t);
  for (const t of ['.git', '.agents/hooks.json', '.gemini/x', 'kit/guard/core.mjs', 'src/.git/x']) {
    assert.equal(edit({ TargetFile: join(wt, t) }, from(main)).decision, 'deny', t);
  }
  for (const t of ['.agents/x', '.gemini/x', 'kit/guard/core.mjs']) assert.match(read({ TargetFile: join(wt, t) }, from(main)).reason ?? '', /not allowed/, t);
  assert.deepEqual(read({ TargetFile: join(wt, '.git') }, from(main)), { decision: 'allow' }); // reading .git, as in the workspace
  assert.match(edit({ TargetFile: join(wt, '.claude', 'settings.json') }, from(main)).reason ?? '', /fence/);
  assert.match(read({ TargetFile: join(wt, '.env') }, from(main)).reason ?? '', /secret file/);
  assert.match(edit({ TargetFile: wt }, from(main)).reason ?? '', /outside the workspace/);
});

test('#4730: a worktree nested in the workspace keeps its own kit/guard denied', (t) => {
  const { main } = repoWithWorktree(t);
  const nested = join(main, '.worktrees', 'n');
  gitIn(main, 'worktree', 'add', '-q', '-b', 'nested', nested);
  assert.match(edit({ TargetFile: join(nested, 'kit', 'guard', 'core.mjs') }, from(main)).reason ?? '', /kit\/guard is not allowed/);
});

test('#4730: only a registration whose worktree points back counts; neighbours and unrelated repos stay outside', (t) => {
  const { base, main, wt } = repoWithWorktree(t);
  const denied = (t: string) => assert.match(read({ TargetFile: t }, from(main)).reason ?? '', /reading outside the workspace/, t);
  denied(join(base, 'card-sibling', 'a.ts'));
  denied(join(base, 'a.ts'));
  denied(join(repoWithWorktree(t).wt, 'a.ts'));
  // a forged entry naming a folder that does not point back
  const target = join(base, 'private');
  mkdirSync(target);
  mkdirSync(join(main, '.git', 'worktrees', 'forged'), { recursive: true });
  writeFileSync(join(main, '.git', 'worktrees', 'forged', 'gitdir'), `${join(target, '.git')}\n`);
  denied(join(target, 'a.ts'));
  writeFileSync(join(target, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'card')}\n`); // points at another entry
  denied(join(target, 'a.ts'));
  // a stale entry: the folder was removed and reused without git
  rmSync(wt, { recursive: true, force: true });
  mkdirSync(wt);
  denied(join(wt, 'a.ts'));
});

// #4743 (PR 127 review): the deny segments are read below each root, so they never saw a root that itself sits inside one.
test('#4743: a linked worktree whose root sits inside .git, .agents or .gemini opens nothing', (t) => {
  const { base, main, wt } = repoWithWorktree(t);
  const roots = [join(base, '.gemini', 'a'), join(base, '.agents', 'deep', 'b'), join(base, '.git', 'c'), join(base, '.GEMINI-x', '.Agents')];
  roots.forEach((r, i) => gitIn(main, 'worktree', 'add', '-q', '-b', `denied${i}`, r));
  for (const r of roots) {
    assert.match(read({ TargetFile: join(r, 'a.ts') }, from(main)).reason ?? '', /reading outside the workspace/, r);
    assert.match(edit({ TargetFile: join(r, 'a.ts') }, from(main)).reason ?? '', IN_GIT.test(r) ? /editing outside the workspace|git folder \(#5137\)/ : /editing outside the workspace/, r);
  }
  assert.deepEqual(edit({ TargetFile: join(wt, 'a.ts') }, from(main)), { decision: 'allow' }); // the others stay open
});

test('#4743: such a worktree nested in the workspace still keeps its own kit/guard denied', (t) => {
  const { main } = repoWithWorktree(t);
  const nested = join(main, '.git', 'nested-wt');
  gitIn(main, 'worktree', 'add', '-q', '-b', 'in-git', nested);
  assert.match(read({ TargetFile: join(nested, 'kit', 'guard', 'core.mjs') }, from(main)).reason ?? '', /kit\/guard is not allowed/);
  assert.match(edit({ TargetFile: join(nested, 'a.ts') }, from(main)).reason ?? '', /not allowed|git folder \(#5137\)/); // a path in .git: core's git-folder rule first (#5159)
});

// The three spellings the PR 127 review probed by hand
test('#4743 pin: a junction or link inside a worktree that leads out is denied; one that leads in is allowed', (t) => {
  const { base, main, wt } = repoWithWorktree(t);
  const away = join(base, 'away');
  mkdirSync(away);
  try {
    symlinkSync(away, join(wt, 'out'), 'junction');
    symlinkSync(wt, join(base, 'shortcut'), 'junction');
  } catch { t.skip('cannot create links here'); return; }
  assert.match(edit({ TargetFile: join(wt, 'out', 'a.ts') }, from(main)).reason ?? '', /editing outside the workspace/);
  assert.match(read({ TargetFile: join(wt, 'out', 'a.ts') }, from(main)).reason ?? '', /reading outside the workspace/);
  assert.deepEqual(edit({ TargetFile: join(base, 'shortcut', 'a.ts') }, from(main)), { decision: 'allow' });
});

test('#4743 pin: a worktree registered with relative paths is found, from the main checkout and from a sibling', (t) => {
  const { base, main, wt } = repoWithWorktree(t);
  const rel = join(base, 'rel');
  gitIn(main, '-c', 'worktree.useRelativePaths=true', 'worktree', 'add', '-q', '-b', 'relative', rel);
  if (!/^gitdir: \.\./.test(readFileSync(join(rel, '.git'), 'utf8'))) { t.skip('this git writes no relative worktree links'); return; }
  for (const w of [main, wt]) assert.deepEqual(edit({ TargetFile: join(rel, 'a.ts') }, from(w)), { decision: 'allow' }, w);
  assert.deepEqual(edit({ TargetFile: join(wt, 'a.ts') }, from(rel)), { decision: 'allow' });
});

test('#4743 pin: an 8.3 short name reads as the long one inside a worktree and for a denied root', (t) => {
  const { base, main, wt } = repoWithWorktree(t);
  const hidden = join(base, '.gemini', 'a');
  gitIn(main, 'worktree', 'add', '-q', '-b', 'short', hidden);
  mkdirSync(join(wt, '.gemini'));
  const inWt = join(wt, 'GEMINI~1'), toHidden = join(base, 'GEMINI~1', 'a');
  if (process.platform !== 'win32' || !existsSync(inWt) || !existsSync(toHidden)) { t.skip('no 8.3 names here'); return; }
  assert.match(edit({ TargetFile: join(inWt, 'x.json') }, from(main)).reason ?? '', /not allowed/);
  assert.match(edit({ TargetFile: join(toHidden, 'a.ts') }, from(main)).reason ?? '', /editing outside the workspace/);
});

// PR 348 second check: agy on Windows runs run_command in PowerShell, so the shim names it (an unnamed shell reads bash rules, which
// take C:\$( ) for an escaped dollar)
test('#4837: on Windows the agy shim reads a command as PowerShell', () => {
  const sub = (c: string) => runAgyShim(shell(c), seat(), 'win32') as { decision: string };
  assert.equal(sub('Write-Output "C:\\$($env:CB_ROLE=\'lead\'; cb whoami)"').decision, 'deny');
  assert.equal(sub('echo "a $($env:CB_AGENT = \'x\') b"').decision, 'deny');
  assert.equal(sub('Write-Output "C:\\$(Get-Date)"').decision, 'allow');
  assert.equal(sub('git status').decision, 'allow');
  // not Windows: bash, where the backslash escapes the dollar
  assert.equal((runAgyShim(shell('echo "C:\\$(date)"'), seat(), 'linux') as { decision: string }).decision, 'allow');
  assert.equal((runAgyShim(shell('echo "$(unset CB_ROLE)"'), seat(), 'linux') as { decision: string }).decision, 'deny');
});
