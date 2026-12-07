// The Cursor CLI (Grok build) PreToolUse shim (#6639): allow, deny, malformed input, unknown tools, role rules, the cut
// input mark, and the exact reply Grok reads. Grok sends camelCase keys and Claude's snake_case aliases of them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HANDLED_TOOLS, deny, parseCursorInput, runCursorShim } from '../kit/guard/shim-cursor.mjs';

const GUARD = fileURLToPath(new URL('../kit/guard/', import.meta.url));
const SHIM = join(GUARD, 'shim-cursor.mjs');
const CB_ENV = ['CB_ROLE', 'CB_AGENT', 'CB_CAPS', 'CB_PROTECTED_BRANCHES', 'CB_ALLOW_ASK'];
function cleanEnv(extra: Record<string, string> = {}) {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of Object.keys(env)) if (CB_ENV.includes(k.toUpperCase())) delete env[k];
  return { ...env, ...extra };
}
function run(input: string, env: Record<string, string> = {}, file = SHIM) {
  const r = spawnSync(process.execPath, [file], { input, encoding: 'utf8', env: cleanEnv(env) });
  assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr}`);
  return { stdout: r.stdout, out: JSON.parse(r.stdout) };
}
const SEAT = { CB_ROLE: 'builder', CB_AGENT: 'cursor' };
// What Grok 2.0.13 documents for a PreToolUse event (docs/user-guide/10-hooks.md, Input): both spellings of each key
const call = (toolName: string, toolInput: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({
  hookEventName: 'pre_tool_use', hook_event_name: 'PreToolUse', sessionId: 's', session_id: 's', cwd: process.cwd(), workspaceRoot: process.cwd(),
  permissionMode: 'bypassPermissions', toolName, tool_name: toolName, toolInput, tool_input: toolInput, toolUseId: 'u', tool_use_id: 'u',
  toolInputTruncated: false, timestamp: '2026-12-05T00:00:00Z', ...extra });
const shell = (command: string) => call('run_terminal_command', { command });
const reason = (o: any) => (o?.decision === 'deny' ? String(o.reason) : null);

test('#7065: builder can submit the reported commit and pull request with quoted bodies', () => {
  const command = [
    "git add test/guard-review-body-6969.test.ts && git commit -q -m \"$(cat <<'EOF'",
    "test(guard): a reviewer's gh issue create is refused by the gh allowlist (#7064)",
    "",
    "Main was red since PR 454 (#6638, Ahmed's Q4040): the 6969 data-reader row expected a reviewer to create an issue. Move it to its own row: refused for a reviewer, still allowed for a builder, so the quoted select body stays data.",
    "",
    "EOF",
    ")\" && git push -q origin HEAD:fix/7064-review-body-row && N=$(git rev-parse HEAD) && echo $N && gh pr create --base main --head fix/7064-review-body-row --title \"Main is red: a reviewer's gh issue create is refused by the allowlist (#7064)\" --body \"$(cat <<'EOF'",
    "## Summary",
    "- Main has been red since PR 454 (#6638, Ahmed's Q4040). In `test/guard-review-body-6969.test.ts`, the data-reader row expected a reviewer's `gh issue create` with a quoted heredoc body to pass. Q4040 is the later ruling: a reviewer runs gh by an allowlist of reads plus its verdict.",
    "- Test only, no guard change. The row moves to its own test: refused for a reviewer (\"not a gh read\"), still allowed for a builder, so #6969's point stands: a quoted `select` body is data, not bash's select loop. Every other data-reader row stays allowed.",
    "",
    "## Test plan",
    "- [x] `node --test --test-concurrency=1 test/guard-review-body-6969.test.ts`: 5 passed",
    "- [ ] the full guard set on the PR merged with main (cb run guard --pr)",
    "",
    "EOF",
    ")\" 2>&1 | rg '^https'",
  ].join('\n');
  const builder = { ...SEAT, CB_PROTECTED_BRANCHES: 'main' };
  assert.deepEqual(run(shell(command.replace("| rg '^https'", "| grep '^https'")), builder).out, {}, 'existing display filter');
  assert.deepEqual(run(shell(command), builder).out, {}, 'reported display filter');
});

test('allow prints exactly {}; deny is {"decision":"deny","reason":...} and nothing else', () => {
  assert.equal(run(shell('ls -la')).stdout, '{}');
  assert.equal(run(shell('git push origin feat/x'), SEAT).stdout, '{}');
  const r = run(shell('git reset --hard'));
  assert.deepEqual(r.out, { decision: 'deny', reason: 'Blocked dangerous command: git reset --hard' });
  assert.deepEqual(deny('x'), { decision: 'deny', reason: 'x' });
});

// The three events captured from a real grok 2.0.13 run (#6639, a throwaway folder): the input shapes exactly as sent,
// a shell call with its description field included, transcriptPath and the rest of the keys beside them
test('the captured grok 2.0.13 payloads: shell, read and edit are judged as the shim reads them', () => {
  const live = (toolName: string, toolInput: unknown) => call(toolName, toolInput, { transcriptPath: '/tmp/t.jsonl', transcript_path: '/tmp/t.jsonl' });
  assert.equal(run(live('run_terminal_command', { command: 'echo hi > hello.txt', description: 'Write hi to hello.txt' }), SEAT).stdout, '{}');
  assert.match(reason(run(live('run_terminal_command', { command: 'git reset --hard', description: 'x' }), SEAT).out) ?? '', /^Blocked dangerous command: /);
  assert.equal(run(live('read_file', { target_file: join(process.cwd(), 'hello.txt') }), SEAT).stdout, '{}');
  assert.match(reason(run(live('read_file', { target_file: join(process.cwd(), '.env') }), SEAT).out) ?? '', /secret|\.env/i);
  assert.equal(run(live('search_replace', { new_string: 'bye', old_string: 'hi', file_path: join(process.cwd(), 'hello.txt') }), SEAT).stdout, '{}');
  assert.match(reason(run(live('search_replace', { new_string: '{}', old_string: 'x', file_path: '~/.grok/hooks/x.json' }), SEAT).out) ?? '', /^Blocked/);
});

test('every shell spelling Grok uses is judged as shell (shell route, daemon route, the Cursor preset, Claude alias)', () => {
  for (const name of ['run_terminal_command', 'run_terminal_cmd', 'Shell', 'Bash']) {
    assert.match(reason(run(call(name, { command: 'git reset --hard' })).out) ?? '', /^Blocked dangerous command: /, name);
    assert.equal(run(call(name, { command: 'ls' }), SEAT).stdout, '{}', name);
  }
});

test('role rules: a builder cannot push to main or merge; a reviewer cannot commit or edit', () => {
  assert.match(reason(run(shell('git push origin main'), SEAT).out) ?? '', /^Blocked (?:dangerous command|by role \(builder\)): /);
  assert.match(reason(run(shell('gh pr merge 12'), SEAT).out) ?? '', /^Blocked by role \(builder\): /);
  const rev = { CB_ROLE: 'reviewer', CB_AGENT: 'cursor' };
  assert.match(reason(run(shell('git commit -m x'), rev).out) ?? '', /^Blocked by role \(reviewer\): /);
  assert.match(reason(run(call('search_replace', { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' }), rev).out) ?? '', /^Blocked by role \(reviewer\): /);
});

test('edits: the fence and secret files block, an ordinary file passes, an edit with no target it can see blocks', () => {
  assert.equal(run(call('search_replace', { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' }), SEAT).stdout, '{}');
  assert.equal(run(call('write', { path: 'src/new.ts', contents: 'x' }), SEAT).stdout, '{}');
  for (const [name, input] of [
    ['write', { path: '.claude/settings.json', contents: '{}' }],
    ['search_replace', { file_path: '~/.grok/hooks/cb-guard.json', old_string: 'a', new_string: 'b' }],
    ['write', { path: join(process.cwd(), '.grok', 'config.toml'), contents: '' }],
    ['StrReplace', { path: '.cursor/hooks.json', old_string: 'a', new_string: 'b' }],
    ['Delete', { path: '.env' }],
    ['EditNotebook', { target_notebook: '.claude/settings.json', cell_idx: 0, new_string: 'x' }],
  ] as const) {
    assert.match(reason(run(call(name, input), SEAT).out) ?? '', /^Blocked by role \(builder\): /, `${name} ${JSON.stringify(input)}`);
  }
  assert.match(reason(run(call('search_replace', { old_string: 'a', new_string: 'b' }), SEAT).out) ?? '', /^Blocked: guard could not read the edit's target path/);
});

test('the shell fence: no seat writes Grok\'s hook, config, trust or disable files, nor reads its sign-in file', () => {
  for (const cmd of ['echo {} > ~/.grok/hooks/x.json', 'printf x >> ~/.grok/disabled-hooks', 'rm -rf ~/.grok/hooks',
    'cp evil.toml ~/.grok/config.toml', 'echo [x] > .grok/config.toml', 'cp h.json .cursor/hooks.json', 'echo x > "$GROK_HOME/config.toml"',
    'sed -i s/true/false/ ~/.grok/trusted_folders.toml', 'cd ~/.grok && rm -f hooks/cb-guard.json', 'cat ~/.grok/auth.json',
    'echo x > /etc/grok/managed_config.toml', 'echo x > /etc/grok/requirements.toml', 'cp a.mjs /etc/grok/cb-guard/shim-cursor.mjs', 'rm -rf /etc/grok/cb-guard']) {
    assert.match(reason(run(shell(cmd), SEAT).out) ?? '', /^Blocked by role \(builder\): /, cmd);
  }
  // reading Grok's config, and words that only name it, pass
  for (const cmd of ['cat ~/.grok/config.toml', 'ls ~/.grok/hooks', 'grep -n grok README.md', 'grok --version', 'cat /etc/grok/managed_config.toml', 'ls -l /etc/grok/cb-guard']) {
    assert.equal(run(shell(cmd), SEAT).stdout, '{}', cmd);
  }
});

test('reads: a secret file blocks for a role, an ordinary one passes; a read that names no file blocks', () => {
  assert.equal(run(call('read_file', { path: 'README.md' }), SEAT).stdout, '{}');
  assert.equal(run(call('read_file', { file_path: 'README.md' }), SEAT).stdout, '{}');
  assert.equal(run(call('read_file', { target_file: 'README.md' }), SEAT).stdout, '{}');
  assert.match(reason(run(call('read_file', { path: '.env' }), SEAT).out) ?? '', /^Blocked by role \(builder\): /);
  assert.match(reason(run(call('read_file', { path: '~/.grok/auth.json' }), SEAT).out) ?? '', /^Blocked by role \(builder\): /);
  assert.match(reason(run(call('read_file', {}), SEAT).out) ?? '', /^Blocked: guard could not read hook input/);
  // a search reads the files: none from the home folder, which holds the credentials
  assert.match(reason(run(call('grep', { pattern: 'x', path: '~' }), SEAT).out) ?? '', /^Blocked by role \(builder\): /);
  assert.equal(run(call('grep', { pattern: 'x', path: 'src' }), SEAT).stdout, '{}');
  assert.equal(run(call('grep', { pattern: 'x' }), SEAT).stdout, '{}');
  // a listing shows names only
  assert.equal(run(call('list_dir', { path: '.' }), SEAT).stdout, '{}');
});

test('plan, web, task-output and question tools; questions follow CB_ALLOW_ASK', () => {
  for (const name of ['todo_write', 'web_search', 'web_fetch', 'get_command_or_subagent_output', 'wait_commands_or_subagents']) {
    assert.equal(run(call(name, {}), SEAT).stdout, '{}', name);
  }
  assert.match(reason(run(call('AskQuestion', { questions: [] }), SEAT).out) ?? '', /^Blocked: /);
  assert.equal(run(call('AskQuestion', { questions: [] }), { ...SEAT, CB_ALLOW_ASK: '1' }).stdout, '{}');
});

test('in a seat: subagents, MCP tools and any tool the shim does not know are refused by name; outside a seat they pass', () => {
  for (const name of ['spawn_subagent', 'Task', 'monitor', 'Execute', 'scheduler_create', 'github__search_repositories', 'cb_unlisted_tool_probe']) {
    assert.match(reason(run(call(name, {}), SEAT).out) ?? '', /^Blocked: /, name);
    assert.equal(run(call(name, {})).stdout, '{}', `${name} outside a seat`);
  }
  assert.match(reason(run(call('spawn_subagent', {}), SEAT).out) ?? '', /another Grok agent/);
});

test('fails closed: empty, non-JSON, wrong event, missing input, mismatched spellings, a cut input', () => {
  for (const raw of ['', '   ', 'not json', 'null', '[]', '"x"']) {
    assert.match(reason(run(raw).out) ?? '', /^Blocked: guard could not read hook input/, JSON.stringify(raw));
  }
  assert.match(reason(run(call('run_terminal_command', { command: 'ls' }, { hook_event_name: 'PostToolUse' })).out) ?? '', /not PreToolUse/);
  assert.match(reason(run(call('run_terminal_command', { command: 'ls' }, { hookEventName: 'post_tool_use' })).out) ?? '', /not pre_tool_use/);
  assert.match(reason(run(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'run_terminal_command', toolInputTruncated: false })).out) ?? '', /tool_input is missing/);
  assert.match(reason(run(call('run_terminal_command', { command: 'ls' }, { toolName: 'read_file' })).out) ?? '', /two different tool names/);
  assert.match(reason(run(call('run_terminal_command', { command: 'ls' }, { toolInput: { command: 'git reset --hard' } })).out) ?? '', /two different tool inputs/);
  assert.match(reason(run(call('run_terminal_command', { command: 7 })).out) ?? '', /command is not a string/);
  // the cut mark: a cut input hides its end, so it never passes; in a seat an input that does not say so does not pass either
  assert.match(reason(run(call('run_terminal_command', { command: 'ls' }, { toolInputTruncated: true })).out) ?? '', /cut/);
  const unsaid = JSON.parse(shell('ls'));
  delete unsaid.toolInputTruncated;
  assert.match(reason(run(JSON.stringify(unsaid), SEAT).out) ?? '', /cut/);
  assert.equal(run(JSON.stringify(unsaid)).stdout, '{}');
  // the snake spelling of the mark is read too
  const snake = { ...unsaid, tool_input_truncated: false };
  assert.equal(run(JSON.stringify(snake), SEAT).stdout, '{}');
});

test('CB_AGENT without CB_ROLE blocks; an unknown role blocks', () => {
  assert.match(reason(run(shell('ls'), { CB_AGENT: 'cursor' }).out) ?? '', /^Blocked: CB_ROLE is not set/);
  assert.match(reason(run(shell('ls'), { CB_ROLE: 'boss', CB_AGENT: 'cursor' }).out) ?? '', /unknown CB_ROLE/);
});

test('a shim copied without its core.mjs blocks everything', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-cursor-shim-'));
  try {
    copyFileSync(SHIM, join(dir, 'shim-cursor.mjs'));
    assert.match(reason(run(shell('ls'), {}, join(dir, 'shim-cursor.mjs')).out) ?? '', /^Blocked: guard failed to load core/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('pure parse and run: the names it judges, and an error is a deny', () => {
  for (const n of ['run_terminal_command', 'search_replace', 'read_file', 'todo_write']) assert.ok(HANDLED_TOOLS.includes(n), n);
  assert.equal(parseCursorInput(shell('ls')).ok, true);
  assert.equal(parseCursorInput('{').ok, false);
  assert.deepEqual(runCursorShim(shell('ls'), {}), {});
  assert.equal(runCursorShim(shell('git reset --hard'), {}).decision, 'deny');
});

// #6639 review B1: a shell call's own working directory (Shell's working_directory, run_terminal_command's cwd) is where the
// command runs: a hidden cd the hook's top-level cwd does not show. Judged as a cd to it first, as OpenCode's workdir (#4817).
test('a shell call\'s working_directory or cwd is judged as a cd to it: a relative write into ~/.grok/hooks is refused', () => {
  const write = 'echo {} > x.json';
  assert.equal(run(call('run_terminal_command', { command: write }), SEAT).stdout, '{}', 'the same command in the session folder passes');
  for (const [tool, key] of [['Shell', 'working_directory'], ['run_terminal_command', 'cwd'], ['run_terminal_cmd', 'workdir'], ['Shell', 'workingDirectory']]) {
    for (const dir of ['~/.grok/hooks', '/etc/grok', join(process.env.HOME ?? process.env.USERPROFILE ?? '', '.grok', 'hooks')]) {
      const r = run(call(tool, { command: write, [key]: dir }), SEAT).out;
      assert.match(reason(r) ?? '', /^Blocked/, `${tool} ${key}=${dir}: ${JSON.stringify(r)}`);
    }
    // a folder that is nothing special changes nothing
    assert.equal(run(call(tool, { command: write, [key]: process.cwd() }), SEAT).stdout, '{}', `${tool} ${key}=cwd`);
  }
});

// #6908 (R2 on PR 439): the shell input is an allowlist. A key the shim does not know, whatever its name, stops a seat's call:
// a Grok build that adds a key changing how the command runs would otherwise reach the shell unjudged
test('a shell working directory that cannot go in quotes, or any key the shim does not know, stops a seat\'s call; the known keys pass', () => {
  for (const dir of ['/tmp/a"b', '/tmp/$HOME', '/tmp/`x`', '/tmp/a\nb', 42]) {
    assert.match(reason(run(call('Shell', { command: 'ls', working_directory: dir }), SEAT).out) ?? '', /^Blocked: the shell working directory cannot be read safely/, String(dir));
  }
  for (const key of ['target_directory', 'env', 'shell', 'root_dir', 'path', 'frobnicate', 'sandbox_profile', 'run_as', 'Command']) {
    const r = reason(run(call('Shell', { command: 'ls', [key]: '/tmp' }), SEAT).out) ?? '';
    assert.match(r, /^Blocked: the shell input has a key this guard does not know/, key);
    assert.ok(r.includes(key), `names ${key}: ${r}`);
  }
  for (const extra of [{ description: 'list' }, { timeout: 5000 }, { timeout_ms: 5000 }, { is_background: false }, { run_in_background: false }, { explanation: 'x' }, { block_until_ms: 1000 }]) {
    assert.equal(run(call('Shell', { command: 'ls', ...extra }), SEAT).stdout, '{}', JSON.stringify(extra));
  }
  // outside a board seat (the owner's own Grok) nothing here stops the call
  assert.equal(run(call('Shell', { command: 'ls', target_directory: '/tmp' })).stdout, '{}');
});

// #6639 review: delete_file names its file in target_file, a key core's edit targets do not read, so every delete_file was
// "an edit with no target it can see" and blocked, an ordinary file included
test('delete_file: target_file is its target: an ordinary file passes, a secret or a fenced one blocks', () => {
  assert.equal(run(call('delete_file', { target_file: 'src/old.ts' }), SEAT).stdout, '{}');
  for (const f of ['.env', '~/.grok/hooks/cb-guard.json', '.claude/settings.json', '/etc/grok/managed_config.toml']) {
    assert.match(reason(run(call('delete_file', { target_file: f }), SEAT).out) ?? '', /^Blocked by role \(builder\): /, f);
  }
  assert.match(reason(run(call('delete_file', {}), SEAT).out) ?? '', /^Blocked: guard could not read the edit's target path/);
});

// #6854 (PR 509, R2 on 439): the guard judges a seat by its capabilities, CB_CAPS in the pane's env. A role that is not built
// in has no table to fall back on: without CB_CAPS every tool is blocked, and the shim must pass the variable on
test('a role that is not built in is judged by CB_CAPS, which the shim passes to the guard', () => {
  const seat = (caps?: string) => ({ CB_ROLE: 'scribe', CB_AGENT: 'cursor', ...(caps === undefined ? {} : { CB_CAPS: caps }) });
  assert.equal(run(shell('git commit -m x'), seat('build,write')).stdout, '{}');
  assert.match(reason(run(shell('git commit -m x'), seat('none')).out) ?? '', /^Blocked by role \(scribe\)/);
  assert.match(reason(run(shell('git commit -m x'), seat()).out) ?? '', /^Blocked: unknown CB_ROLE "scribe".*no CB_CAPS/);
});
