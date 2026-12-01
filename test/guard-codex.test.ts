// The Codex PreToolUse shim (#4002 phase 2): allow, block, malformed input, unknown tool, role blocks, exact output format.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HANDLED_TOOLS, deny, parseCodexInput, runCodexShim } from '../kit/guard/shim-codex.mjs';
import { ROLES } from '../kit/guard/core.mjs';

const GUARD = fileURLToPath(new URL('../kit/guard/', import.meta.url));
const SHIM = join(GUARD, 'shim-codex.mjs');
const CB_ENV = ['CB_ROLE', 'CB_AGENT', 'CB_PROTECTED_BRANCHES', 'CB_ALLOW_ASK'];
function cleanEnv(extra: Record<string, string> = {}) {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of Object.keys(env)) if (CB_ENV.includes(k.toUpperCase())) delete env[k];
  return { ...env, ...extra };
}
// One real hook run: exit 0, and stdout is the whole answer (an empty stdout would be an allow, so JSON.parse failing fails the test)
function run(input: string, env: Record<string, string> = {}, file = SHIM) {
  const r = spawnSync(process.execPath, [file], { input, encoding: 'utf8', env: cleanEnv(env) });
  assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr}`);
  return { stdout: r.stdout, out: JSON.parse(r.stdout) };
}
const call = (tool_name: string, tool_input: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ session_id: 's', turn_id: 't', hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: 'u', ...extra });
const bash = (command: string) => call('Bash', { command });
const denial = (reason: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });

test('allow prints exactly {} (Codex rejects an explicit permissionDecision:allow)', () => {
  assert.equal(run(bash('ls -la')).stdout, '{}');
  assert.equal(run(bash('git push origin feat/x'), { CB_ROLE: 'builder' }).stdout, '{}');
  assert.equal(run(call('apply_patch', { command: '*** Begin Patch\n*** Update File: src/a.ts\n*** End Patch' }), { CB_ROLE: 'builder' }).stdout, '{}');
  assert.equal(run(call('apply_patch', {})).stdout, '{}'); // no role: only the base rules
});

test('a dangerous command blocks with the exact Codex deny object', () => {
  const r = run(bash('git reset --hard'));
  assert.deepEqual(r.out, denial('Blocked dangerous command: git reset --hard'));
  assert.deepEqual(Object.keys(r.out), ['hookSpecificOutput']);
  assert.deepEqual(Object.keys(r.out.hookSpecificOutput), ['hookEventName', 'permissionDecision', 'permissionDecisionReason']);
  assert.equal(deny('x').hookSpecificOutput.permissionDecisionReason, 'x');
});

test('PowerShell tool name reads as shell too; a protected-branch push blocks from CB_PROTECTED_BRANCHES', () => {
  assert.equal(run(call('PowerShell', { command: 'Remove-Item -Recurse -Force C:\\' })).out.hookSpecificOutput.permissionDecision, 'deny');
  const r = run(bash('git push origin develop'), { CB_PROTECTED_BRANCHES: 'develop,release' });
  assert.equal(r.out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(r.out.hookSpecificOutput.permissionDecisionReason, /^Blocked dangerous command: /);
});

test('role blocks: a builder cannot push to main or merge; a reviewer cannot commit, push or patch', () => {
  const b = run(bash('git push origin main'), { CB_ROLE: 'builder' }).out.hookSpecificOutput;
  assert.equal(b.permissionDecision, 'deny');
  assert.match(b.permissionDecisionReason, /^Blocked (?:dangerous command|by role \(builder\)): /);
  assert.match(run(bash('gh pr merge 12'), { CB_ROLE: 'builder' }).out.hookSpecificOutput.permissionDecisionReason, /^Blocked by role \(builder\): /);
  // #4638: an alias, commit plumbing and a gh api merge are judged in the Codex seat the same way
  assert.match(run(bash('gh api -X PUT repos/o/r/pulls/5/merge'), { CB_ROLE: 'builder' }).out.hookSpecificOutput.permissionDecisionReason, /^Blocked by role \(builder\): /);
  assert.match(run(bash('S=push; git $S origin main'), { CB_ROLE: 'lead' }).out.hookSpecificOutput.permissionDecisionReason, /^Blocked by role \(lead\): /);
  for (const cmd of ['git commit -m x', 'git push origin feat/x', 'git -c alias.c=commit c -m x', 'git commit-tree HEAD^{tree} -m x',
    'git update-ref refs/heads/x HEAD', 'gh api -X PUT repos/o/r/pulls/5/merge',
    // #4661
    'git subtree push -P x origin feat/x', 'GIT_EXEC_PATH=/tmp/evil git status', 'gh merge 5']) {
    for (const role of ['reviewer', 'qa', 'investigator']) {
      assert.match(run(bash(cmd), { CB_ROLE: role }).out.hookSpecificOutput.permissionDecisionReason, new RegExp(`^Blocked by role \\(${role}\\): `), `${role} ${cmd}`);
    }
  }
  const edit = run(call('apply_patch', { command: '*** Begin Patch' }), { CB_ROLE: 'reviewer' }).out.hookSpecificOutput;
  assert.equal(edit.permissionDecision, 'deny');
  assert.match(edit.permissionDecisionReason, /^Blocked by role \(reviewer\): editing files/);
  assert.equal(run(bash('git log --oneline'), { CB_ROLE: 'reviewer' }).stdout, '{}');
});

test('in a seat, request_user_input is denied unless CB_ALLOW_ASK=1, with the cb ask pointer', () => {
  const r = run(call('request_user_input', { questions: [] }), { CB_ROLE: 'builder' }).out.hookSpecificOutput;
  assert.equal(r.permissionDecision, 'deny');
  assert.match(r.permissionDecisionReason, /cb ask/);
  assert.equal(run(call('request_user_input', { questions: [] }), { CB_ROLE: 'builder', CB_ALLOW_ASK: '1' }).stdout, '{}');
});

test('an unknown CB_ROLE blocks', () => {
  const r = run(bash('ls'), { CB_ROLE: 'wizard' }).out.hookSpecificOutput;
  assert.equal(r.permissionDecision, 'deny');
  assert.match(r.permissionDecisionReason, /unknown CB_ROLE/);
});

test('fail closed on unreadable input: every case is a deny object, exit 0', () => {
  for (const input of ['', '   ', 'not json', 'null', '[]', '5', '{}', '{"tool_name":"Bash"}', '{"tool_name":"Bash","tool_input":{}}',
    '{"tool_name":"Bash","tool_input":{"command":["ls"]}}', '{"tool_name":"Bash","tool_input":[]}', '{"tool_name":"Bash","tool_input":"ls"}']) {
    const r = run(input).out.hookSpecificOutput;
    assert.equal(r.permissionDecision, 'deny', JSON.stringify(input));
    assert.match(r.permissionDecisionReason, /^Blocked: guard could not read hook input/, JSON.stringify(input));
  }
});

test('in a seat, unknown tools block, including a missing tool_name and an MCP tool; the Claude-style omitted tool_name is not accepted', () => {
  for (const input of [call('', { command: 'ls' }), call('mcp__postman__run', { command: 'ls' }), call('bash', { command: 'ls' }), call('UnknownTool', {}),
    JSON.stringify({ tool_input: { command: 'ls' } }), JSON.stringify({ tool_name: null, tool_input: { command: 'ls' } }), JSON.stringify({ tool_name: 5, tool_input: { command: 'ls' } })]) {
    for (const env of [{ CB_ROLE: 'builder' }, { CB_ROLE: 'reviewer' }]) {
      const r = run(input, env).out.hookSpecificOutput;
      assert.equal(r.permissionDecision, 'deny', input);
      assert.match(r.permissionDecisionReason, /^Blocked: unrecognized tool/, input);
    }
  }
});

// PR 96 review r2 ruling on I3: outside a seat Codex gets exactly what Claude gets there: its other tools pass (Claude's
// never reach the guard), shell commands get the dangerous-command rules only, and a question follows CB_ALLOW_ASK
test('outside a seat (the hook is machine-wide) the owner\'s own Codex gets what Claude gets there (PR 96 review I3, r2 ruling)', () => {
  for (const [name, input] of [['update_plan', { plan: [] }], ['view_image', { path: 'a.png' }], ['spawn_agent', { message: 'x' }], ['mcp__postman__run', {}]] as [string, unknown][]) {
    assert.equal(run(call(name, input)).stdout, '{}', name);
    assert.equal(run(call(name, input), { CB_AGENT: 'codex' }).out.hookSpecificOutput?.permissionDecision, 'deny', `${name} in a seat launched without a role`);
  }
  assert.equal(run(bash('git reset --hard')).out.hookSpecificOutput?.permissionDecision, 'deny');
  // parity with Claude's shim, outside a seat: the same verdict for a question (with and without CB_ALLOW_ASK), a
  // dangerous command, a seat-only rule (writing the fence) and an ordinary command
  const claude = (tool_name: string, tool_input: unknown, env: Record<string, string> = {}) => !('decision' in run(JSON.stringify({ tool_name, tool_input }), env, join(GUARD, 'shim-claude.mjs')).out);
  const codex = (input: string, env: Record<string, string> = {}) => run(input, env).stdout === '{}';
  for (const env of [{}, { CB_ALLOW_ASK: '1' }]) {
    assert.equal(codex(call('request_user_input', { questions: [] }), env), claude('AskUserQuestion', { questions: [] }, env), `a question, ${JSON.stringify(env)}`);
    assert.equal(codex(call('request_user_input', { questions: [] }), env), 'CB_ALLOW_ASK' in env);
  }
  for (const command of ['git reset --hard', 'echo x > ~/.claude/settings.json', 'ls']) assert.equal(codex(bash(command)), claude('Bash', { command }), command);
  // unreadable input is never an unknown tool, seat or not
  for (const input of [call('', { command: 'ls' }), JSON.stringify({ tool_input: {} }), JSON.stringify({ tool_name: 5, tool_input: {} }), call('Bash', {}), 'nope']) {
    assert.equal(run(input).out.hookSpecificOutput?.permissionDecision, 'deny', input);
  }
});

test('a hook event other than PreToolUse blocks', () => {
  const r = run(call('Bash', { command: 'ls' }, { hook_event_name: 'PostToolUse' })).out.hookSpecificOutput;
  assert.match(r.permissionDecisionReason, /not PreToolUse/);
});

test('a shim copied without core.mjs still blocks (never fails open)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'shim-codex-'));
  try {
    copyFileSync(SHIM, join(dir, 'shim-codex.mjs'));
    const r = run(bash('ls'), {}, join(dir, 'shim-codex.mjs')).out.hookSpecificOutput;
    assert.equal(r.permissionDecision, 'deny');
    assert.match(r.permissionDecisionReason, /^Blocked: guard failed to load core/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the parser: shell, edit and ask map to core tools; the in-process run matches the process', () => {
  assert.deepEqual(parseCodexInput(bash('ls')), { ok: true, tool: 'shell', command: 'ls' });
  for (const t of ['apply_patch', 'Edit', 'Write']) assert.deepEqual(parseCodexInput(call(t, {})), { ok: true, tool: 'edit', input: {}, cwd: null });
  assert.deepEqual(parseCodexInput(call('request_user_input', {})), { ok: true, tool: 'ask' });
  assert.deepEqual(runCodexShim(bash('ls'), {}), {});
  assert.deepEqual(runCodexShim(bash('git reset --hard'), {}), denial('Blocked dangerous command: git reset --hard'));
  assert.deepEqual(runCodexShim(undefined as any, {}), denial('Blocked: guard could not read hook input (empty stdin)'));
});

// #4618: the shapes Codex 0.160 really sends, read from its source at tag rust-v0.160.0 (codex-rs/core/src/tools):
// - exec_command, its only shell tool on every platform (PowerShell on Windows included), reaches the hook as
//   tool_name "Bash" with tool_input { command: <the raw command string> } (exec_command.rs pre_tool_use_payload,
//   HookToolName::bash()); there is no tool named unified_exec (that is the feature) and none named PowerShell
// - write_stdin sends no PreToolUse at all (write_stdin.rs: it continues a command that already ran PreToolUse as Bash)
// - apply_patch reaches it as tool_name "apply_patch" with tool_input { command: <the patch text> }
// - every other function tool reaches it under its own name with its JSON arguments (registry.rs default payload); the
//   catch-all matcher (#4609) sends them all here, and each is denied: pinned by name, so allowing one is a deliberate change
const real = (tool_name: string, tool_input: unknown) =>
  call(tool_name, tool_input, { cwd: 'C:/w/scratch', model: 'gpt-5', permission_mode: 'bypassPermissions', transcript_path: null });

test('Codex 0.160 exec_command, as the hook sees it (Bash + raw command): judged like a shell command, PowerShell forms too', () => {
  assert.equal(run(real('Bash', { command: 'git status' }), { CB_ROLE: 'builder' }).stdout, '{}');
  assert.equal(run(real('Bash', { command: 'Get-ChildItem -Force' }), { CB_ROLE: 'builder' }).stdout, '{}');
  for (const [command, env, why] of [
    ['git reset --hard', {}, /^Blocked dangerous command: /],
    ['Remove-Item -Recurse -Force C:\\', {}, /^Blocked dangerous command: /],
    ['git push origin main', { CB_ROLE: 'builder' }, /^Blocked by role \(builder\): /],
    ['git commit -m x', { CB_ROLE: 'reviewer' }, /^Blocked by role \(reviewer\): /],
    ['Get-Content .env', { CB_ROLE: 'builder' }, /^Blocked/],
    ['Set-Content -Path C:\\Users\\me\\.codex\\hooks.json -Value x', { CB_ROLE: 'builder' }, /^Blocked/],
  ] as const) {
    const out = run(real('Bash', { command }), env as Record<string, string>).out;
    assert.equal(out.hookSpecificOutput?.permissionDecision, 'deny', command);
    assert.match(out.hookSpecificOutput.permissionDecisionReason, why, command);
  }
});

test('Codex 0.160 apply_patch, as the hook sees it ({ command: patch }): its file lines are the fence and secret targets', () => {
  const patch = (body: string) => real('apply_patch', { command: `*** Begin Patch\n${body}\n*** End Patch` });
  assert.equal(run(patch('*** Update File: src/a.ts\n@@\n-a\n+b'), { CB_ROLE: 'builder' }).stdout, '{}');
  for (const body of ['*** Add File: .env\n+X=1', '*** Update File: .codex/hooks.json\n@@\n-a\n+b', '*** Delete File: C:/Users/me/.claude-board/guard/core.mjs']) {
    assert.equal(run(patch(body), { CB_ROLE: 'builder' }).out.hookSpecificOutput?.permissionDecision, 'deny', body);
  }
});

// update_plan and view_image are judged since #4626 (see its tests below); the rest stay unknown
test('Codex 0.160\'s other tools reach the catch-all hook under their own names: each is denied, by name (#4618)', () => {
  const OTHERS: [string, unknown][] = [
    ['spawn_agent', { message: 'x' }],
    ['send_input', { id: 'a', message: 'x' }], ['wait_agent', { ids: ['a'] }], ['close_agent', { id: 'a' }], ['request_permissions', {}],
    ['list_mcp_resources', {}], ['read_mcp_resource', { server: 's', uri: 'u' }], ['tool_search', { query: 'x' }],
    ['exec_command', { cmd: 'git reset --hard' }], ['write_stdin', { session_id: 1, chars: 'git push origin main\n' }], ['unified_exec', { cmd: 'ls' }],
  ];
  for (const [name, input] of OTHERS) {
    const out = run(real(name, input), { CB_ROLE: 'builder' }).out;
    assert.equal(out.hookSpecificOutput?.permissionDecision, 'deny', name);
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /^Blocked: unrecognized tool/, name);
  }
});

// #4916: Codex's own clock tools (namespace clock; the hook joins namespace and name with nothing between them,
// flat_tool_name at rust-v0.172.0, and a seat's refusals named them so) read the time or wait. A name close to theirs is
// another tool
test('#4916: a seat may read the time and sleep; every name beside the two clock tools stays refused', () => {
  const seats = [{ CB_ROLE: 'builder' }, { CB_ROLE: 'reviewer', CB_AGENT: 'codex' }];
  for (const env of seats) {
    for (const [name, input] of [['clockcurr_time', {}], ['clocksleep', { duration_ms: 1000 }]] as [string, unknown][]) {
      assert.equal(run(real(name, input), env).stdout, '{}', name);
    }
  }
  for (const name of ['clock', 'clockset_alarm','clocksleeps', 'xclocksleep', 'clocksleep ', 'ClockSleep', 'clockcurr_time2', 'curr_time', 'sleep',
    'clock__sleep', 'clock__curr_time', 'clock.sleep', 'mcp__clock__sleep', 'mcp__x__clocksleep', 'webclocksleep']) {
    for (const env of seats) {
      const out = run(real(name, { duration_ms: 1 }), env).out;
      assert.equal(out.hookSpecificOutput?.permissionDecision, 'deny', name);
      assert.match(out.hookSpecificOutput.permissionDecisionReason, /^Blocked: unrecognized tool/, name);
    }
  }
  // a broken seat blocks them as it blocks everything: an unknown role, or a seat with no role
  for (const env of [{ CB_ROLE: 'clockmaker' }, { CB_AGENT: 'codex' }] as Record<string, string>[]) {
    assert.equal(run(real('clocksleep', { duration_ms: 1 }), env).out.hookSpecificOutput?.permissionDecision, 'deny', JSON.stringify(env));
  }
});

// #5128 (Ahmed, Q3358): Codex's web lookup is let through, as Claude seats' web tools are. It is namespace web, name run
// (codex-rs/ext/web-search at rust-v0.172.0), so the hook calls it webrun and passes its JSON arguments, {} for none;
// arguments that are not JSON arrive as a string. The tool sends them to the model provider's search service: no file,
// no shell
test('#5128: every seat role may look things up on the web; unreadable input and a broken seat stay refused', () => {
  const lookups = [
    {}, { search_query: [{ q: 'x' }], response_length: 'short' }, { open: [{ ref_id: 'https://example.com/' }] },
    { find: [{ ref_id: 'turn0search0', pattern: 'x' }] },
  ];
  assert.equal(run(real('webrun', lookups[1]), { CB_ROLE: 'builder' }).stdout, '{}');
  for (const role of ROLES) {
    for (const input of lookups) assert.deepEqual(runCodexShim(real('webrun', input), { CB_ROLE: role, CB_AGENT: 'codex' }), {}, `${role} ${JSON.stringify(input)}`);
  }
  for (const input of ['{"search_query":', ['x'], null, 1, undefined]) {
    const out: any = runCodexShim(real('webrun', input), { CB_ROLE: 'builder', CB_AGENT: 'codex' });
    assert.match(out.hookSpecificOutput?.permissionDecisionReason ?? '', /^Blocked: guard could not read hook input/, JSON.stringify(input) ?? 'missing');
  }
  for (const env of [{ CB_ROLE: 'webmaster' }, { CB_AGENT: 'codex' }] as Record<string, string>[]) {
    assert.equal((runCodexShim(real('webrun', {}), env) as any).hookSpecificOutput?.permissionDecision, 'deny', JSON.stringify(env));
  }
});

test('#5128: every name beside webrun stays refused', () => {
  for (const name of ['web', 'run', 'web_run', 'web.run', 'web__run', 'mcp__web', 'mcp__web__run', 'mcp__x__webrun', 'xwebrun', 'webrun ', ' webrun', 'Webrun', 'WebRun',
    'webrun2', 'webruns', 'websearch', 'web_search', 'webfetch', 'WebSearch', 'WebFetch']) {
    const out: any = runCodexShim(real(name, { search_query: [{ q: 'x' }] }), { CB_ROLE: 'builder', CB_AGENT: 'codex' });
    assert.match(out.hookSpecificOutput?.permissionDecisionReason ?? '', /^Blocked: unrecognized tool/, name);
  }
});

// #4626: Codex's write_stdin fires no hook (rust-v0.160.0 write_stdin.rs), so an allowed exec_command that opens an
// interactive session (a shell, REPL, database client or remote login) would run, unjudged, whatever write_stdin sends
// it next. Claude's Bash has no stdin, so a board seat gets the same: the session itself is refused. Codex passes the hook
// only { command } (not tty), so the rule is the same with or without a TTY.
const seat = (command: string, extra: Record<string, unknown> = {}) => run(call('Bash', { command }, extra), { CB_ROLE: 'builder', CB_AGENT: 'codex' }).out;
const SESSIONS = [
  'bash', 'bash -i', 'bash -s', 'sh -', 'zsh', 'bash --login', 'bash -l', 'fish', 'bash /dev/stdin', 'sudo -s', 'sudo -i', 'su', 'su - deploy', 'busybox sh',
  'pwsh', 'pwsh -NoExit -Command "Get-Date"', 'pwsh -Command -', 'powershell', 'powershell.exe -NoProfile', 'cmd', 'cmd.exe /k dir',
  'python', 'python3 -i x.py', 'python -', 'py', 'node', 'node -i', 'node -', 'irb', 'ghci', 'perl', 'ruby', 'php -a', 'lua', 'deno', 'deno repl', 'bun repl',
  'psql', 'psql -d app', 'mysql -u root', 'sqlite3 app.db', 'mongosh', 'redis-cli', 'sqlcmd -S .',
  'ssh host', 'ssh host bash', 'ssh -t host python3', 'telnet example.com 23', 'nc -l 9000', 'socat - TCP:x:1', 'tmux', 'screen', 'script', 'gdb ./a.out', 'expect',
  'docker exec -it web sh', 'docker run -it alpine', 'docker run -i alpine sh', 'podman attach c', 'docker compose exec web sh',
  'kubectl exec -it pod -- sh', 'kubectl exec --stdin pod -- sh', 'kubectl attach pod -i',
  'vim notes.md', 'less log.txt', 'man git', 'nano x', 'ed x',
  'grep foo | sh', 'grep -e x | sh', 'grep foo - | sh', 'tr a b | sh', 'head -n 5 | sh', 'sed s/a/b/ | bash', 'cut -f1 | sh',
  'cat | sh', 'cat | python', 'tee x | bash', 'head -c 9 | node', 'xargs git', "awk '{system($0)}'", 'read x; eval $x', 'select x in a b; do echo $x; done', 'echo $(python)', 'echo "$(bash)"',
  'Read-Host "cmd"', '$c = [Console]::ReadLine(); iex $c', 'foreach ($l in $input) { iex $l }', '$host.UI.ReadLine()',
  'env FOO=1 python', 'sudo bash', 'sudo -u web bash', 'nohup bash -i', 'FOO=1 node', 'timeout 60 python', 'cd /tmp && python', 'ls; bash', 'bash -c "python"', 'cat x.txt > /dev/tty',
  '/usr/bin/python3', 'C:\\Python311\\python.exe', '"C:\\Program Files\\PowerShell\\7\\pwsh.exe"', 'if true; then bash; fi',
  'git status &&\\\nbash',
  // PR 104 review B1: a variable, a substitution or eval as the command word (a literal assignment earlier is read through)
  'X=bash; $X', 'X=bash; "$X"', 'X=vim; ${X} notes.txt', '$SHELL', '"$EDITOR" notes.md', 'eval bash', 'eval "python"', 'eval $cmd', '$(echo bash)', '`echo bash`',
  'exec $X',
  // B2: an explicit read of the seat's own input is no feed
  'bash <&0', 'exec 3<&0; bash <&3', 'bash < /dev/stdin', 'bash </dev/fd/0', 'python3 0<&0',
  // B3: a program that opens the terminal whatever feeds it, and git's and crontab's interactive modes
  'ls | vim -', 'git log | less', 'cat x | more', 'fzf', 'git ls-files | fzf', 'tig', 'htop', 'top', 'crontab -e', 'git add -p', 'git add --patch x',
  'git add -i', 'git checkout -p', 'git reset -p', 'git restore -p x', 'git stash -p', 'git commit --interactive', 'git rebase -i HEAD~3',
  'git rebase --interactive main', 'git clean -i', 'git -C wt add -p',
];
const ONE_SHOTS = [
  'bash -c "ls"', 'bash -lc "git status"', 'bash -ic "ls"', 'bash -c "python x.py" < /dev/null', 'sh script.sh', 'bash -e ./build.sh arg', 'zsh -c "echo hi"',
  'pwsh -Command "Get-ChildItem"', 'pwsh -File x.ps1', 'powershell -NoProfile -Command "Get-Date"', 'pwsh -NoProfile -c "1+1"', 'pwsh x.ps1', 'cmd /c dir', 'cmd.exe /C "echo hi"',
  'python x.py', 'python -c "print(1)"', 'python -m pytest -q', 'py -3 x.py', 'python3 -u -W ignore x.py', 'node x.js', 'node -e "1"', 'node --test', 'node -p 1+1',
  'ruby x.rb', 'perl -e 1', 'php x.php', 'php -r "echo 1;"', 'lua x.lua', 'deno run x.ts', 'bun run build',
  'psql -c "select 1"', 'psql -d app -f q.sql', 'mysql -e "select 1"', 'sqlite3 app.db "select 1"', 'redis-cli GET x', 'mongosh --eval "db.x"',
  'docker exec web ls', 'docker exec web sh', 'docker exec -it web ls', 'docker compose exec web npm test', 'kubectl exec -it pod -- ls', 'ssh host ls', 'ssh -n host bash', 'command -v python', 'timeout 60 python x.py', 'docker run --rm alpine echo hi', 'docker ps', 'docker compose up -d', 'kubectl exec pod -- ls', 'kubectl get pods',
  'cat notes.txt', 'cat a.txt | grep x', 'ls | xargs echo', 'xargs -a list.txt echo', 'sed -n 1p file.txt', "awk '{print $1}' file.txt", 'git log | head',
  'dd if=a of=b', 'tee < in.txt out.txt', 'echo hi | python', 'cat script.sh | bash', 'git log 2>&1 | head', 'nc -z host 80', 'python --version', 'vim --version',
  'while read l; do echo $l; done < f.txt', 'git log | while read l; do echo $l; done', "bash <<'EOF'\nls\nEOF", 'python <<EOF\nprint(1)\nEOF', 'python < script.py', 'bash <<< "ls"',
  'echo python', 'grep -rn bash .', 'git commit -m "run bash later"', 'git status', 'npm test', 'which python', 'Get-Content x.txt', 'Write-Host "Read-Host is a cmdlet"',
  // PR 104 review B4: grep, sed, head, tail and cut given a file read the file, not the seat's input
  'grep foo file | awk "{print}"', 'grep -rl x | xargs sed -i s/a/b/', 'head -n 5 file | sh', 'head -5 f | sh', 'sed -e s/a/b/ f | bash', 'sed s/a/b/ f | bash',
  'cut -d: -f1 /etc/passwd | xargs echo', 'grep -e x file | sh', 'tail -n 20 log | sh', 'grep -A3 -i foo a.txt b.txt | xargs echo', 'grep -r TODO | xargs echo',
  // B1: a variable read through to a one-shot, eval of a one-shot; B3: git's and crontab's other modes
  'X=python3; $X x.py', 'P=node; "$P" -e 1', 'eval "ls -la"', 'eval git status', 'crontab -l', 'top -b -n 1', 'git checkout -b feat/x', 'git add -A',
  'git rebase main', 'git stash push -m x', 'git log --oneline -5', 'git clean -fd', 'git commit -am x', 'vim --version | head -1',
];

test('a board seat may not open an interactive session (shell, REPL, client, remote, editor, stdin reader): write_stdin is never hooked (#4626)', () => {
  for (const c of SESSIONS) {
    const out = seat(c);
    assert.equal(out.hookSpecificOutput?.permissionDecision, 'deny', c);
    // #4669 (merged after #4626): sudo, su, tmux and screen in a seat are refused first as a fresh-environment launch
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /write_stdin|fresh environment/, c);
  }
  // #4661 S1 runs first here (checkRole before the session rule): a git subcommand the shell fills in blocks on its own
  const read = seat('read -r cmd && git $cmd').hookSpecificOutput;
  assert.equal(read?.permissionDecision, 'deny');
  assert.match(read.permissionDecisionReason, /write_stdin|a subcommand the shell fills in/);
});

test('one-shot commands, input redirects and plain text naming a shell stay allowed (#4626)', () => {
  for (const c of ONE_SHOTS) assert.deepEqual(seat(c), {}, c);
  // #4669: sudo is no one-shot in a seat any more: another user's process runs without the seat's variables
  assert.match(seat('sudo -u web ls').hookSpecificOutput?.permissionDecisionReason ?? '', /fresh environment/);
});

test('the session rule ignores a tty field (the hook never sees one) and leaves a hand-started Codex alone (#4626)', () => {
  assert.equal(seat('python', { tty: true }).hookSpecificOutput?.permissionDecision, 'deny');
  assert.equal(seat('python', { tty: false }).hookSpecificOutput?.permissionDecision, 'deny');
  // no CB_ROLE and no CB_AGENT: a person's own Codex (the hook is machine-wide), base rules only
  assert.equal(run(call('Bash', { command: 'python' })).stdout, '{}');
  assert.equal(run(call('Bash', { command: 'git reset --hard' })).out.hookSpecificOutput?.permissionDecision, 'deny');
});

test('the session rule stays linear: a long command of many segments is judged quickly (#4626)', () => {
  const long = Array.from({ length: 20000 }, (_, i) => `echo ${i} | grep x`).join('; ');
  const t0 = Date.now();
  assert.deepEqual(seat(long), {});
  assert.ok(Date.now() - t0 < 3000, `${Date.now() - t0} ms`);
});

// #4658 (PR 104 review I1-I3): a one-shot whose own code opens a session, a package runner or find that starts one, and
// the programs the tables missed
const CODE_SESSIONS = [
  // I1: interpreter code that hands the terminal to a shell or starts a REPL or debugger
  `python -c 'import pty; pty.spawn("/bin/sh")'`, `python3 -c "import code; code.interact()"`, `py -c "import code; code.InteractiveConsole().interact()"`,
  'python -m code', 'python -m pdb x.py', 'python3 -W ignore -m asyncio', `python -c "import pdb; pdb.set_trace()"`, `python -c "x=1; breakpoint()"`,
  `python -c "import os; os.system('bash')"`, `python -c "import subprocess; subprocess.call(['/bin/sh', '-i'])"`,
  `perl -e 'exec "/bin/sh"'`, `perl -e 'system("bash -i")'`, `ruby -e 'exec "sh"'`, `ruby -e 'binding.irb'`, `lua -e 'os.execute("sh")'`,
  `node -e "require('repl').start()"`, `node -e "require('node:repl').start({})"`, `node -p "require('repl').start()"`,
  `node -e "require('child_process').spawnSync('bash', { stdio: 'inherit' })"`, `node -e "require('child_process').execSync('sh')"`,
  `bash -c "python -m code"`,
  // the Windows shells too: Codex seats run on Windows
  `python -c "import os; os.system('cmd')"`, `python -c "import subprocess; subprocess.run(['powershell.exe'])"`,
  `node -e "require('child_process').spawnSync('pwsh', { stdio: 'inherit' })"`,
  // I2: package runners and find start the command that follows
  'npx bash', 'npx --yes node', 'npx -p x -- python', 'npx -c "bash"', 'pnpm exec bash', 'pnpm --filter web exec sh', 'pnpm dlx node',
  'npm exec -- node', 'npm x -- bash', 'yarn exec bash', 'yarn dlx node', 'bunx python', 'uv run python', 'poetry run bash', 'pipenv run python -i',
  'bundle exec irb', 'find . -exec bash \\;', 'find . -name x -execdir sh \\;', 'find . -exec python -i {} \\;',
  // PR 147 review: the equals form of a call option, wherever it stands; import(); a shell with no arguments, only
  // itself as its arguments, or keyword arguments; bun and deno code; bun x
  'npx --call=bash', 'npx -c=bash', 'npm exec --call=bash', 'npm x -c=python','npm --call=bash exec', 'npm -c bash exec',
  `node -e "import('repl').then(r => r.start())"`, `node -e "import('node:repl').then(r => r.start())"`,
  `node -e "require('child_process').spawnSync('bash', [], { stdio: 'inherit' })"`, `python -c "import subprocess; subprocess.run('bash', shell=True)"`,
  `python -c "import os; os.execv('/bin/sh', ['/bin/sh'])"`, `python -c "import os; os.execv('/bin/sh', ('sh',))"`,
  `bun -e "require('repl').start()"`, `bun -e "Bun.spawn(['bash'])"`, `bun --print "require('node:repl').start()"`,
  `deno eval "new Deno.Command('bash').spawn(); import('node:repl')"`, 'bun x bash', 'bun x node',
  // I3: programs the tables missed
  'tclsh', 'wish', 'cat | tclsh','groovysh', 'jdb Main', 'evcxr', 'gore', 'nslookup',
];
const CODE_ONE_SHOTS = [
  'npx @types/node', 'pnpm dlx @scope/node@2', 'npx --call="tsc -b"', 'bun x prettier -w .', 'bun run build', `bun -e "console.log(1)"`, 'deno eval "console.log(1)"',
  `python -c "import subprocess; subprocess.run('bash', input=b'ls')"`, `node -e "require('child_process').spawnSync('bash', ['-c', 'ls'], { stdio: 'inherit' })"`,
  `python -c "import os; os.execv('/bin/sh', ['/bin/sh', '-c', 'ls'])"`,
  `python -c "import os; os.system('cmd /c dir')"`, `node -e "require('child_process').execFileSync('cmd', ['/c', 'dir'])"`,
  `python -c "import subprocess; subprocess.run(['bash', '-c', 'ls'])"`, `python -c "import os; os.system('sh build.sh')"`,
  `python -c "print('code.interact is a function')"`, 'python -m pytest -q', 'python -m http.server --help', 'python -m pip list', 'python -c "import pty"',
  `perl -e 'system("ls -la")'`, `ruby -e 'system("ls")'`, `node -e "require('child_process').execSync('git status')"`,
  `node -e "require('child_process').spawnSync('bash', ['-c', 'ls'])"`, `node -e "console.log('repl')"`,
  'npx tsc --noEmit', 'npx --yes prettier --write x.ts', 'npx -c "tsc -b"', 'pnpm exec oxlint a.ts', 'pnpm --filter web exec tsc', 'pnpm dlx cowsay hi',
  'npm exec -- eslint .', 'npm exec node -- x.js', 'pnpm exec node x.js', 'pnpm install', 'pnpm -s build', 'npm test', 'yarn build', 'bunx vite build',
  'uv run pytest', 'uv run python x.py', 'poetry run pytest -q', 'bundle exec rake', 'pnpm exec bash -c "ls"',
  'find . -name "*.ts"', 'find . -exec grep -l x {} +', 'find . -name "*.sh" -exec bash {} \\;', 'find . -exec rm {} \\;', 'find . -type f -exec sh -c "wc -l x" \\;',
  'tclsh x.tcl', 'wish x.tcl', 'nslookup example.com', 'cat q.tcl | tclsh',
];

test('a board seat may not open a session through one-shot code, a package runner, find or a missed program (#4658)', () => {
  for (const c of CODE_SESSIONS) {
    const out = seat(c);
    assert.equal(out.hookSpecificOutput?.permissionDecision, 'deny', c);
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /write_stdin|fresh environment/, c);
  }
});

test('everyday one-shots through interpreters, package runners and find stay allowed (#4658)', () => {
  for (const c of CODE_ONE_SHOTS) assert.deepEqual(seat(c), {}, c);
});

test('the one-shot code and runner reading stays linear (#4658)', () => {
  for (const long of ['python -c "' + 'os.system( '.repeat(8000) + '"', 'node -e "' + 'spawn('.padEnd(100000, ' ') + '"',
    'npx ' + '--yes '.repeat(20000) + 'tsc', 'find . ' + '-exec echo x \\; '.repeat(4000)]) {
    const t0 = Date.now();
    seat(long);
    assert.ok(Date.now() - t0 < 3000, `${long.slice(0, 40)}: ${Date.now() - t0} ms`);
  }
});

// #4865: the first statement of a PowerShell filter block starts with the pipeline's own item. That is a value
test('a pipeline item in Where-Object or ForEach-Object is a value, not a program named by a variable (#4865)', () => {
  const reads = [
    // the card's three shapes, made up
    "cb sessions --json | ConvertFrom-Json | Where-Object { $_.role -eq 'builder' }",
    "herdr agent list --json | ConvertFrom-Json | Where-Object { $_.name -like 'web*' } | Select-Object name",
    "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'relay' } | Select-Object ProcessId",
    // the other spellings of the same
    'Get-Process | ForEach-Object { $_.Name }', "Get-Process | ?{ $_.Id -gt 4 }", 'Get-Process | % { $PSItem.Name }',
    "Get-Process | where-object -FilterScript { $PSItem.Parent.Name -eq 'x' -and $_.Id }", "Get-ChildItem | Where-Object { $_.Name -like '*.ts' }",
  ];
  for (const c of reads) assert.deepEqual(seat(c), {}, c);
});

test('a variable as the program stays refused outside that one place (#4865)', () => {
  const refused = [
    // no filter block before it, or another block
    '$_.exe', 'echo x; $_.exe', '& { $_.exe }', 'Get-Process | Sort-Object { $_.Name }', 'function Where-Object { $_.exe }', 'if x; then { $_.exe; }; fi',
    // bash runs these: a ; or a new line ends the command that took the { as an argument
    'Where-Object; { $_.exe; }', 'Where-Object {; $_.exe; }', 'Where-Object {\n$_.exe\n}', 'Where-Object { \n $_.exe\n}',
    // a function by that name: its body runs when it is called
    'Where-Object() { $_.exe; }; Where-Object',
    // a substitution runs it, and any other variable is still a program the guard cannot read
    'Where-Object { $($_.exe) }', 'Where-Object { `$_.exe` }', 'Where-Object { $tool }', 'Where-Object { $env:SHELL }', 'Where-Object { ${_}sh }',
    'Where-Object { $_sh }', 'Where-Object { & $_.Path }',
    // only the block's first statement
    'Get-Process | ForEach-Object { $_.Name; $x }',
  ];
  for (const c of refused) assert.equal(seat(c).hookSpecificOutput?.permissionDecision, 'deny', c);
});

// #4865 review: in PowerShell the right side of an assignment is a command, so a statement with one is never spared
test('an assignment to the pipeline item does not hide the command on its right (#4865)', () => {
  const refused = [
    'Get-Process | ForEach-Object { $_ = python }', 'Get-Process | ForEach-Object { $_.x = vim }', 'Get-Process | ForEach-Object { $_ += bash }',
    'Get-Process | ForEach-Object { $_ = cmd /k }', 'Get-Process | Where-Object @{ $_ = vim }',
    'pwsh -NoProfile -Command "Get-Process | % { $_ = python }"',
    // the other operators, and the ones with no blank: no word of these is the operator by itself
    'Get-Process | % { $_ -= python }', 'Get-Process | % { $_ *= python }', 'Get-Process | % { $_ /= python }', 'Get-Process | % { $_ %= python }',
    'Get-Process | % { $_ ??= python }', 'Get-Process | % { $_ =python }', 'Get-Process | % { $_ ,$y=python }', 'Get-Process | % { $_.x ="a"; $_.Name }',
    // a hashtable's value is a statement, whatever its key
    'Get-Process | Where-Object @{ $_.Name }',
    // a brace later in the statement cuts it here, so the = lands in a later piece: ${y} and an index by a block
    'Get-Process | % { $_ , ${y} = python }', 'Get-Process | % { $_ , ${env:A} = cmd /k }', 'Get-Process | % { $_.x[{0}] = vim }',
    // PowerShell reads on after a comma, so a list left open may be assigned on the next line
    'Get-Process | % { $_ ,\n[int] $y = python }',
    // a new line inside [ ], and quotes PowerShell closes where this reading does not, cut the statement too
    'Get-Process | % { $_ , $y[\n0] = python }', 'Get-Process | % { $_ , $y["\\"] = python }', 'Get-Process | % { $_ , $y[“\'”] = python }',
    // a quote that PowerShell and bash pair differently may not hide the =
    'Get-Process | % { $_ -eq \\" = python " }', 'Get-Process | % { $_ <# " #> = python <# " #> }',
    // the item is judged as written: PowerShell reads \$_ as the start of a program's name
    'Get-Process | % { \\$_ }', 'Get-Process | % { \\$_ = python }', 'Get-Process | % { \\$_.exe }',
  ];
  for (const c of refused) assert.equal(seat(c).hookSpecificOutput?.permissionDecision, 'deny', c);
});

test('a = inside a quoted string is text: the filter stays allowed (#4865)', () => {
  const reads = [
    "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*--port=4747*' }",
    'Get-ChildItem env: | Where-Object { $_.Value -ne "a=b" }',
  ];
  for (const c of reads) assert.deepEqual(seat(c), {}, c);
});

// the one thing spared: a whole block that is a filter expression (item, comparisons, literals), nothing else
test('only a block that is wholly a filter expression is spared (#4865)', () => {
  const reads = [
    'Get-Process | Where-Object { $_.Id -gt 4 -and -not $_.Responding }', 'Get-Process | ? { $_.WorkingSet -ge 100MB -or $_.CPU -lt 1.5 }',
    'Get-Process | Where-Object { $_.Responding -eq $false -and $_.Path -ne $null }', 'Get-Process | % { $_.Name -contains $PSItem.Id }',
    "Get-Process | Where-Object { $_.Name -in 'node' -or $_.Name -notmatch \"^sys\" }", 'Get-Process | Where-Object {$_.Id}',
  ];
  for (const c of reads) assert.deepEqual(seat(c), {}, c);
  const refused = [
    // a second word that is no operator, a value that is no literal, anything the grammar does not name
    'Get-Process | % { $_ python }', 'Get-Process | % { $_ -eq $y }', 'Get-Process | % { $_ -eq "$y" }', 'Get-Process | % { $_.Name -eq "a\\b" }',
    'Get-Process | % { $_.Name -replace "a" }', 'Get-Process | % { $_[0] }', 'Get-Process | % { $_ , $_.Id }', 'Get-Process | % { $_ -and python }',
    'Get-Process | % { $_ -eq 1\rpython }', 'Get-Process | % { $_ -eq ‘a’ }', "Get-Process | % { $_ -eq 'a’' }",
    // the block must close in the same statement
    'Get-Process | % { $_.Id', 'Get-Process | % { $_.Id\n}', 'Get-Process | % { $_.Id; $_.Name }',
    // ${ } is a variable's name, not a block
    'Get-Process | % ${ $_ }',
  ];
  for (const c of refused) assert.equal(seat(c).hookSpecificOutput?.permissionDecision, 'deny', c);
});

// whether { opens a block, and what a quote pairs with, hangs on all the text before it: a comment or a quote that
// PowerShell reads otherwise hides the { and the block's own operand ends it, so what looked quoted runs
test('a block is spared only when nothing around it can change how PowerShell reads it (#4865)', () => {
  const refused = [
    // right before the {
    "Get-Process | % Name <#{ $_.Name -eq '#> ; python ; <#' }#>", "Get-Process | % Name #{ $_.Name -eq '\npython\n' }\n'",
    'Get-Process | % Name \u2018{ $_.Name -eq \'; python; \'}\u2019', 'Get-Process | % Name \u201c{ $_.Name -eq "; python; "}\u201d',
    // in an earlier statement, so the words right before the { look clean
    "Get-Process <#; % { $_.Name -eq '#> ; python ; <#' }#>", "Get-Process #; % { $_.Name -eq '\npython\n' }\n'",
    "echo \u2018; % { $_.Name -eq '; python; '}\u2019", "tool --% ; % { $_.Name -eq '| python' }",
    "echo \"\\\" ; % { $_.Name -eq '; python; ' }", "echo ${'}; % { $_.Name -eq '; python; ' }",
    "echo @'\n; % { $_.Name -eq '\n'@ ; python", 'Get-Process <# "$(1 | % { $_.Name -eq \'#> ; python ; <#\' })" #>',
    'pwsh -NoProfile -Command "Get-Process <#; % { $_.Name -eq \'#> ; python ; <#\' }#>"',
    // after the }
    'Get-Process | % { $_.Name }#>', 'Get-Process | % { $_.Name } -End { 1 }',
  ];
  for (const c of refused) assert.equal(seat(c).hookSpecificOutput?.permissionDecision, 'deny', c);
  const reads = [
    "Get-Process -Name 'node' | Where-Object { $_.Id } | ForEach-Object { $_.Name }",
    'Get-ChildItem C:\\work -Recurse | ? { $_.Length -gt 1MB } | Select-Object Name, Length',
    'cd C:\\work; Get-Process | % -Process { $_.Name }',
    'Get-ChildItem -Filter "*.ts" | Where-Object -FilterScript { $_.Name -like \'a*\' }\nGet-Date',
  ];
  for (const c of reads) assert.deepEqual(seat(c), {}, c);
});

// each string a command hands on is read as a command of its own, so it is held to the same rule as the outer one
test('a string handed on is judged on its own text, and its outer command on its (#4865)', () => {
  const hidden = ['Get-Process; <# x |% { $_.Name -eq "#> ; python ; <#" };#>', 'Get-Process #|% { $_.Name -eq "\npython\n#" }'];
  const wrappers = ['pwsh -c', 'powershell.exe -Command', 'pwsh -NoProfile -Command', 'cmd /c', 'ssh host', 'eval'];
  for (const w of wrappers) {
    for (const inner of hidden) {
      const c = `${w} '${inner}'`;
      assert.equal(seat(c).hookSpecificOutput?.permissionDecision, 'deny', c);
    }
  }
  const refused = [
    // a redirect is no plain text, though the guard takes some out before this rule reads the command
    'Get-Process > out.txt | % { $_.Name }', 'Get-Process 2>$null | % { $_.Name }',
  ];
  for (const c of refused) assert.equal(seat(c).hookSpecificOutput?.permissionDecision, 'deny', c);
});

// the item that starts the block needs a property: where an outer shell fills in $_, a bare one is a program's path
test('a bare item and a double-quoted wrapper are judged as before (#4865)', () => {
  const refused = [
    'Get-Process | % { $_ }', 'Get-Process | % { $PSItem }',
    // bash and PowerShell both fill $_ in inside double quotes, before pwsh reads the string
    'pwsh -NoProfile -Command "Get-Process | % { $_ }"', 'pwsh -NoProfile -Command "Get-Process | Where-Object { $_.Name -eq \'node\' }"',
    'powershell.exe -NoProfile -NonInteractive -c "Get-Process | ? { $_.Id -gt 4 }"',
  ];
  for (const c of refused) assert.equal(seat(c).hookSpecificOutput?.permissionDecision, 'deny', c);
});

// #5010: where the shell is known to be PowerShell (a Windows Codex seat), a bare item that a comparison follows leads a filter
// block too. Where it is not, a shell may fill $_ in first, so it is judged as before
test('#5010: a bare item followed by a comparison is a filter on Windows only', () => {
  const bare = ["Get-ChildItem | Where-Object { $_ -like '*.ts' }", "Get-Content x.log | ? { $_ -match 'a' -and $_ -notmatch 'b' }"];
  for (const c of bare) {
    assert.deepEqual(winSeat(c), {}, c);
    assert.equal(winSeat(c, 'linux').hookSpecificOutput?.permissionDecision, 'deny', c);
  }
  for (const c of ['Get-Process | % { $_ python }', "Get-Process | ? { $_ -eq 'a'; python }", 'Get-Process | ? { $_ -eq $x }', "Get-Process | ? { $_ -eq 'a' } | & $y", 'Get-Process | % { $_ }'])
    assert.equal(winSeat(c).hookSpecificOutput?.permissionDecision, 'deny', c);
});

// how a handed-on string reads hangs on the outer shell's quoting, so only a command typed directly is spared
test('no filter is spared inside any wrapper (#4865)', () => {
  const wrappers = ['pwsh -c', 'pwsh -Command', 'pwsh -NoProfile -Command', 'powershell.exe -Command', 'powershell -NoProfile -NonInteractive -c', 'cmd /c', 'ssh host', 'eval'];
  // PowerShell reads '' inside single quotes as one quote, bash as nothing: the two see different inner commands
  const doubled = String.raw`'Get-Process | % { $_.Name -eq '"'"'''; python ; '"'"''' }'`;
  for (const w of wrappers) {
    for (const inner of [doubled, "'Get-Process | ? { $_.Id -gt 4 }'", '\'Get-Process | Where-Object { $_.Name -eq "node" }\'']) {
      const c = `${w} ${inner}`;
      assert.equal(seat(c).hookSpecificOutput?.permissionDecision, 'deny', c);
    }
  }
});

test('quotes side by side, or a quoted string glued to other text, refuse the exemption (#4865)', () => {
  const refused = [
    "Get-Process '' | % { $_.Name }", 'Get-Process "" | % { $_.Name }', "Get-Process | ? { $_.Name -ne '' }",
    "echo 'a''b' | % { $_.Name }", 'echo "a""b" | % { $_.Name }', 'echo \'say "x"\' | % { $_.Name }', 'echo "x \'" | % { $_.Name }',
    "echo a'b c' | % { $_.Name }", "echo 'a b'c | % { $_.Name }", "Get-Process -Name:'node' | % { $_.Id }",
    "echo 'a','b' | % { $_.Name }",
  ];
  for (const c of refused) assert.equal(seat(c).hookSpecificOutput?.permissionDecision, 'deny', c);
  const reads = [
    "'x' | Where-Object { $_.Length -gt 0 }", "Get-Process -Name 'node';\nGet-Process | ? { $_.Name -eq 'a b'}|Select-Object Id",
    'echo "it\'s here" | % { $_.Length }',
  ];
  for (const c of reads) assert.deepEqual(seat(c), {}, c);
});

test('the filter grammar reads a long block in linear time (#4865)', () => {
  for (const long of ['% { $_ }; '.repeat(6000) + '#', '% { $_ };' + "'".repeat(60001), 'pwsh ' + '-NoProfile '.repeat(8000) + 'x','% { $_' + ' -and $_'.repeat(12000) + ' x }', '% { $_' + ' '.repeat(100000) + 'x }',
    '% { $_' + '.a'.repeat(50000) + '! }', '% { $_ -eq 1' + ' -or $_ -eq 1'.repeat(8000) + ' x }']) {
    const t0 = Date.now();
    seat(long);
    assert.ok(Date.now() - t0 < 3000, `${long.slice(0, 40)}: ${Date.now() - t0} ms`);
  }
});

// #4944: on Windows a Codex seat's line is PowerShell, where $env:NAME = '<literal>' sets a variable and runs nothing.
// Every seat needs it to point a local DB test run at its own database
const winSeat = (command: string, platform = 'win32') =>
  runCodexShim(call('Bash', { command }), { CB_ROLE: 'builder', CB_AGENT: 'codex' }, platform) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
const ENV_SETS = [
  "$env:CB_TEST_DB='claude_board_test_r2'; node --test --test-concurrency=1 test/guard.test.ts",
  "$env:CB_TEST_DB = 'claude_board_test_r2'\n$env:NODE_OPTIONS = '--max-old-space-size=4096'\nnode --test test/x.test.ts",
  "$env:CB_TEST_DB='claude_board_test_r2'; $env:NODE_OPTIONS='--max-old-space-size=4096'; pnpm -s test",
  '$env:CB_TEST_DB="claude_board_test_r2"; node --test test/x.test.ts', '$ENV:PGPORT = 15435; node --test test/x.test.ts',
  "Set-Location C:\\w\\wt;\r\n  $env:CB_TEST_DB = 'claude_board_test_r2';\r\nnode --test test/x.test.ts", "node x.js; $env:CB_TEST_DB=''",
  '$env:NODE_OPTIONS="--max-old-space-size=8192"; pnpm -s test',
  // a bracket after the assignment holds nothing of it
  "$env:CB_TEST_DB='claude_board_test_r2'; node -e \"console.log(1)\"",
];
const ENV_LOOKALIKES = [
  // the seat's own variables stay fixed
  "$env:CB_ROLE='lead'; node --test", "$env:CB_AGENT = 'claude'; git status", "$env:CB_ROLE=''",
  // a program named by a variable, beside an assignment or not
  '& $x', '. $x', '. "$x"', '$x', '$env:EDITOR', "$env:CB_TEST_DB='1'; & $x", "$env:CB_TEST_DB='python'; . $env:CB_TEST_DB", "& $env:CB_TEST_DB='1'",
  ". $env:CB_TEST_DB = '1'", "x | $env:CB_TEST_DB='1'",
  // a line that starts with a pipe carries the value on (PowerShell 7)
  "$env:CB_TEST_DB='python'\n| iex", "$env:CB_TEST_DB='python'\r\n\r\n  | iex",
  // PR 245 review: inside a bracket an assignment hands its value on, so & ( ... ) runs it. A ) in a comment or a string
  // closes nothing
  "& (\n$env:CB_TEST_DB='python'\n)", ". (\n$env:CB_TEST_DB='python'\n)", "&(\n$env:CB_TEST_DB='python'\n)", "& (\r\n$env:CB_TEST_DB='python'\r\n)",
  "& (\n\n  $env:CB_TEST_DB = 'python';\n)", "& $(\n$env:CB_TEST_DB='python'\n)", "& @(\n$env:CB_TEST_DB='python'\n)", "& ( # )\n$env:CB_TEST_DB='python'\n)",
  "& ( <# ) #>\n$env:CB_TEST_DB='python'\n)", "& (')' +\n$env:CB_TEST_DB='python'\n)", "& {\n$env:CB_TEST_DB='python'\n}", "x[\n$env:CB_TEST_DB='1'\n]",
  "& >$null (\n$env:CB_TEST_DB='python'\n)",
  // a value that is no literal: PowerShell runs a bare word, and fills in a variable or a substitution
  '$env:CB_TEST_DB = $x', '$env:CB_TEST_DB = "$x"', '$env:CB_TEST_DB = python', '$env:CB_TEST_DB = & $x', "$env:CB_TEST_DB = 'a' + (& $x)",
  '$env:CB_TEST_DB = "$(& $x)"', '$env:CB_TEST_DB = "a`"; & $x"',
  // the value goes on: PowerShell reads a pipeline as the value, so the string reaches what it is piped to
  "$env:CB_TEST_DB='python' | iex", "$env:CB_TEST_DB='1' && & $x", "$env:CB_TEST_DB='1' & $x",
  // PowerShell ends a '...' string at a curly quote too
  "$env:CB_TEST_DB='a\u2019; & $x; \u2018'",
  // what follows is judged as before
  "$env:CB_TEST_DB='1'; python", "$env:CB_TEST_DB='1'\nbash",
  // only the names a local test run needs; every other name is refused as before (PR 245 review)
  "$env:A='1'", "$env:CB_TEST_DBX='1'", "$env:PGPORT_X=1", "$env:CB_ACTOR='owner'", "$env:PGAPPNAME='cb-web'", "$env:PSModulePath='d'", "$env:PYTHONSTARTUP='x.py'",
  "$env:PYTHONINSPECT='1'; python x.py", "$env:BASH_ENV='x.sh'", "$env:ENV='x.sh'", "$env:COMSPEC='x.exe'", "$env:GIT_CONFIG_COUNT='1'",
  "$env:GIT_CONFIG_GLOBAL='x.cfg'; git status", "$env:git_ssh_command='x'", "$env:XDG_CONFIG_HOME='d'", "$env:HOME='d'; git status", "$env:USERPROFILE='d'",
  "$env:Path='d'", "$env:PATHEXT='.X'",
  // NODE_OPTIONS only as the heap size, whole: --require, --import and the rest run code
  "$env:NODE_OPTIONS='--require ./x.js'", "$env:NODE_OPTIONS='-r ./x.js'", "$env:NODE_OPTIONS='--import data:text/javascript,1'", "$env:NODE_OPTIONS='--inspect'",
  "$env:NODE_OPTIONS='--max-old-space-size=4096 --require ./x.js'", "$env:NODE_OPTIONS='--require=./x.js --max-old-space-size=4096'", "$env:NODE_OPTIONS='--max-old-space-size='",
  '$env:NODE_OPTIONS="--max-old-space-size=4096\'', "$env:NODE_OPTIONS=''", '$env:NODE_OPTIONS=1',
];
test('#4944: a Windows Codex seat sets an environment variable to a literal; look-alikes stay refused', () => {
  for (const c of ENV_SETS) assert.deepEqual(winSeat(c), {}, c);
  for (const c of ENV_LOOKALIKES) assert.equal(winSeat(c).hookSpecificOutput?.permissionDecision, 'deny', c);
  // in bash the same text is a command named by a variable
  for (const c of ENV_SETS.slice(0, 2)) assert.equal(winSeat(c, 'linux').hookSpecificOutput?.permissionDecision, 'deny', c);
});

test('#4944: long runs of assignments and open quotes are judged quickly', () => {
  for (const long of ["$env:PGPORT=1;".repeat(15000), "$env:CB_TEST_DB='" + 'x'.repeat(200000), '$env:CB_TEST_DB' + ' '.repeat(200000) + '= x',
    // 20,000 digits only: another rule reads a long digit run in quadratic time (#4944 found it, filed apart)
    "$env:NODE_OPTIONS='--max-old-space-size=" + '1'.repeat(20000) + "' x", '('.repeat(100) + "\n$env:PGPORT=1".repeat(15000)]) {
    const t0 = Date.now();
    winSeat(long);
    assert.ok(Date.now() - t0 < 3000, `${long.slice(0, 40)}: ${Date.now() - t0} ms`);
  }
});

test('update_plan is allowed; view_image is a read with the secret rule; spawn_agent stays denied (#4626)', () => {
  const b = { CB_ROLE: 'builder', CB_AGENT: 'codex' };
  assert.equal(run(call('update_plan', { plan: [{ step: 'x', status: 'pending' }] }), b).stdout, '{}');
  assert.equal(run(call('view_image', { path: 'docs/a.png' }, { cwd: '/w' }), b).stdout, '{}');
  for (const input of [{ path: '.env' }, { path: '/home/me/.ssh/id_ed25519' }, {}, { path: 7 }]) {
    assert.equal(run(call('view_image', input, { cwd: '/w' }), b).out.hookSpecificOutput?.permissionDecision, 'deny', JSON.stringify(input));
  }
  assert.equal(run(call('spawn_agent', { message: 'x' }), b).out.hookSpecificOutput?.permissionDecision, 'deny');
});

// #5010: in PowerShell a variable used as a value (the target of an assignment, a pipeline's input, an argument in a
// method call or a bracket) is no program. A variable in command position still is, and so is every interactive session.
const PS_VALUES = [
  // B1, 30 Nov (#5212): refused as "a command named by a variable ($taskFile)"
  "$f = Join-Path (Get-Location) 'cli/help.ts'; $t = [IO.File]::ReadAllText($f); $t = $t.Replace('a', 'b'); [IO.File]::WriteAllText($f, $t); cb job log 18076 --tail 10",
  // the card's two real cases: a log's text piped on, a temp body path for gh --body-file
  "$log = Get-Content x.log; $log | Select-String 'pass' | Measure-Object",
  "$b = Join-Path $env:TEMP 'body.md'; gh pr create --body-file $b",
  "$b = 'C:\w\body.md'\ngh pr create --title x --body-file $b",
  "$n = 1; $n += 2", "$x = 'a'", '$x="a"', '$x=1', '$x = $y', "$script:x = 'a'", '$x = $y.Trim()', '$x = (Get-Date)',
  "$f = 'a'; Get-Content ($f)", "$f = 'a'; Get-Content $f | Select-Object -First 3", "$t = 'a'; $t | Out-File x.txt",
  "$f = 'a'; Test-Path ($f)",
];
const PS_PROGRAMS = [
  // a variable in command position
  '& $x', '. $x', '$x', '$x args', '&$x', '& "$x"', "$x = 'a'; & $x", "$x = 'a'\n$x", "$x = 'a'; $x args", '$x | & $y', 'foo | $x',
  '& ($x)', '. ($x)', '&($x)', '$a = & $x', '$a = & ($x)', '& $x | foo', "$x = 'a'; $x | & $y",
  '$a = $(& $x)',
];
// PR 346 review: the bracket, pipeline and assignment forms that turn a variable into code, and the false blocks
PS_VALUES.push(
  // a filter block that starts with the bare item (R1, PR 350: the line that was refused), and a plain one
  "git diff --word-diff=porcelain origin/main...289359556b07703f4e72f923c62ec354fb0a5e4c -- cli/help.ts | Where-Object { $_ -match '^[+-]' -and $_ -notmatch '^(---|\\+\\+\\+)' }; git show 289359556b07703f4e72f923c62ec354fb0a5e4c:cli/supervise.ts | Select-Object -Skip 274 -First 110; gh pr view 350 --json baseRefOid",
  "Get-Content x.log | Where-Object { $_ -match 'fail' }", "Get-Process | ? { $_ -eq 'a' }", "1..3 | ForEach-Object { $_.Name }",
  // only the program of Start-Process is judged
  'Start-Process explorer.exe "$HOME/Downloads/x"', "Start-Process -FilePath explorer.exe -ArgumentList $x", 'Start-Process notepad $f', 'saps code "$HOME/x"',
  "$n = $a + 1", "$p = 'a' + $b", '$s = "x" -f $y', "$x = $y.Trim()", "$f = 'a'; Get-Content ($f) | Select-Object -First 2",
  "[IO.File]::WriteAllText($f, $t)", "$t = [IO.File]::ReadAllText($f).Replace($a, $b)", "git commit -F ($f)", "gh pr create --body-file ($b)",
);
PS_VALUES.push(
  // a message that holds the shape of a call operator on a bracket is only text (a lead's FAIL note)
  'cb log 12 "x; & (y) $HOME"', "cb tell W1 'a; . ($x) b'",
);
PS_PROGRAMS.push(
  // round two: a bracketed value that a later stage runs, and a pipe into the call operator on any name
  "$x='python'; @($x) | iex", "$x='python'; @($x) | python", "$x | & 'iex'", '$x | & (gcm iex)', "$x | & ('i'+'ex')", "$x='a'; Join-Path ($x) 'b' | iex",
  // a value only when nothing later runs it
  "$x = 'python'; $x | iex", "$x | Invoke-Expression", "$x | iex | Out-Null", "$x | pwsh -c -", "$x | python", "$x | node", "$x | & $y", "$x | foo | iex",
  // the = of a chain runs the rest
  '$x = $y = python', '$x = $y = bash', '$x = $y = & $z', '$x = $y = iex $z',
  // a bracketed variable that becomes code
  '1 | ForEach-Object ([scriptblock]::Create($x))', '[scriptblock]::Create($x).Invoke()', '[powershell]::Create().AddScript($x).Invoke()',
  "Set-Alias g ($x); g", "Set-Item function:g ([scriptblock]::Create($x)); g", 'sal g ($x)', '$ExecutionContext.InvokeCommand.InvokeScript($x)',
  '[Diagnostics.Process]::Start($x)', 'Invoke-Command ($x)', 'foreach ($x)', '$sb.Invoke($x)',
  // call operators and runners on a bracket, a splat or the colon form
  '& (gcm $x)', '. (gcm $x)', '$a = & (gcm $x)', 'Start-Process -FilePath:$x', 'Invoke-Expression -Command:$x', 'iex @x', '& @x', 'ii $x', 'Invoke-Item $x',
  'Start-Process "$x"', 'Start-Process "$HOME/x.exe"', 'Start-Process -FilePath "$x" -ArgumentList y', 'Start-Process -Wait $x', 'iex "$x"',
);
const PS_RUNNERS = [
  'iex $x', 'iex ($x)', 'Invoke-Expression $x', 'Invoke-Expression ($x)', 'Start-Process $x', 'Start-Process ($x)', 'Start-Process -FilePath $x',
  'saps $x', "$a = 'ls'; iex $a", 'pwsh -c ($x)', 'powershell -Command ($x)', 'node ($x)', 'bash -c ($x)', '$a = iex $x',
];
const PS_SESSIONS = ['$x = python', '$x = node', '$x = Read-Host', '$x = psql', '$env:EDITOR = "x"', '$x = bash', '$x = [Console]::ReadLine()'];
test('#5010: a PowerShell variable used as a value is no program; one in command position still is', () => {
  for (const c of PS_VALUES) assert.deepEqual(winSeat(c), {}, c);
  for (const c of [...PS_PROGRAMS, ...PS_RUNNERS, ...PS_SESSIONS]) assert.equal(winSeat(c).hookSpecificOutput?.permissionDecision, 'deny', c);
  // in bash the same text is a command named by a variable
  for (const c of PS_VALUES.slice(0, 3)) assert.equal(winSeat(c, 'linux').hookSpecificOutput?.permissionDecision, 'deny', c);
});

test('#5010: long runs of assignments and variables are judged quickly', () => {
  for (const long of ["$x = 'a'; " + 'Join-Path ($x) '.repeat(6000), "$x = 'a'; " + '[IO.File]::ReadAllText($x); '.repeat(4000), "$x = 'a'; " + '@($x) | foo; '.repeat(6000),
    "$f = 'a'; ".repeat(60000), '$x = ' + '$y.Trim(); '.repeat(60000), "$f = 'a'; Get-Content (" + '$f, '.repeat(150000) + ')',
    '$x | '.repeat(100000) + 'foo']) {
    const t0 = Date.now();
    winSeat(long);
    assert.ok(Date.now() - t0 < 5000, `${long.slice(0, 40)}: ${Date.now() - t0} ms`);
  }
||||||| cb47c194

// #5143: Codex's own sub-agent tools (namespace collaboration; names as the hook sends them, namespace and name joined, as
// clockcurr_time and webrun are; B1's live capture: collaborationspawn_agent). They are named, and refused in a board seat, for
// every role and with every environment, until a live check shows a child's own tool calls reach this hook with the seat's role:
// the refusal says why and names #5143. There is no switch.
const AGENT_NAMES = ['collaborationspawn_agent', 'collaborationsend_input', 'collaborationresume_agent', 'collaborationwait', 'collaborationwait_agent',
  'collaborationclose_agent', 'collaborationsend_message', 'collaborationfollowup_task', 'collaborationassign_agent_task'];
test('#5143: the collaboration tools are refused in a board seat, by name, with a line that names the card; outside a seat they pass', () => {
  const input = { task_name: 'review', fork_turns: 'all', message: 'review the claims change' };
  for (const name of AGENT_NAMES) {
    for (const role of ROLES) {
      const refused = run(call(name, input), { CB_ROLE: role }).out.hookSpecificOutput;
      assert.equal(refused.permissionDecision, 'deny', `${name} as ${role}`);
      assert.match(refused.permissionDecisionReason, /#5143/, name);
      assert.match(refused.permissionDecisionReason, new RegExp(name), name);
      assert.doesNotMatch(refused.permissionDecisionReason, /unrecognized tool/, name);
    }
    // a seat launched without a role is still a broken launch; outside a seat the owner's own Codex passes
    assert.equal(run(call(name, input), { CB_AGENT: 'codex' }).out.hookSpecificOutput?.permissionDecision, 'deny', `${name} without a role`);
    assert.equal(run(call(name, input)).stdout, '{}', `${name} outside a seat`);
  }
});

test('#5143: no environment variable lets a sub-agent tool through; only these names, only with an object input', () => {
  const input = { message: 'x' };
  // the switch the first draft had: it must not exist, whatever it is set to
  for (const v of ['1', 'true', 'yes', '0', '']) {
    for (const name of ['CB_CODEX_SUBAGENTS', 'CB_ALLOW_SUBAGENTS', 'CB_ALLOW_ASK']) {
      assert.equal(run(call('collaborationspawn_agent', input), { CB_ROLE: 'builder', [name]: v }).out.hookSpecificOutput.permissionDecision, 'deny', `${name}=${v}`);
    }
  }
  const lookAlikes = ['collaborationspawn_agents', 'collaboration.spawn_agent', 'collaboration spawn_agent', 'spawn_agent', 'Collaborationspawn_agent', 'collaborationspawn_agent ',
    'collaborationspawn', 'collaborationlist_agents', 'collaboration', 'collaborationspawn_agent\n', 'xcollaborationspawn_agent', 'collaborationSPAWN_AGENT', 'collaborationspawn_agent2'];
  for (const name of lookAlikes) {
    const r = run(call(name, input), { CB_ROLE: 'builder' }).out.hookSpecificOutput;
    assert.equal(r.permissionDecision, 'deny', name);
    assert.match(r.permissionDecisionReason, /^Blocked: unrecognized tool/, name);
  }
  // not an object, or no input: unreadable
  for (const bad of ['x', 1, null, [], undefined]) {
    const raw = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'collaborationspawn_agent', ...(bad === undefined ? {} : { tool_input: bad }) });
    assert.equal(run(raw, { CB_ROLE: 'builder' }).out.hookSpecificOutput.permissionDecision, 'deny', JSON.stringify(bad));
  }
  // the parser names the kind; the tool list the seat start check reads is unchanged
  assert.deepEqual(parseCodexInput(call('collaborationspawn_agent', input)), { ok: true, tool: 'agent', name: 'collaborationspawn_agent' });
  assert.equal(HANDLED_TOOLS.some((n: string) => n.startsWith('collaboration')), false);
});
