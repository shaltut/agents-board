// #4002 install gates for the non-Claude guard shims: the fence and the secret rule reach their native edit and read
// tools (not only shell commands), the fence covers each adapter's own hook and config files, and a seat with CB_AGENT
// but no CB_ROLE never skips the role rules. Pure: real shim processes, no DB, no agent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { editFence, editTargets, evaluate, secretPath } from '../kit/guard/core.mjs';
import { ADAPTERS } from '../cli/agents/index.ts';

const GUARD = fileURLToPath(new URL('../kit/guard/', import.meta.url));
const CB_ENV = ['CB_ROLE', 'CB_AGENT', 'CB_PROTECTED_BRANCHES', 'CB_ALLOW_ASK'];
function hook(shim: string, input: unknown, env: Record<string, string>) {
  const base: Record<string, string | undefined> = { ...process.env };
  for (const k of Object.keys(base)) if (CB_ENV.includes(k.toUpperCase())) delete base[k];
  const r = spawnSync(process.execPath, [join(GUARD, shim)], { input: JSON.stringify(input), encoding: 'utf8', env: { ...base, ...env } });
  assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr}`);
  return JSON.parse(r.stdout);
}
// each shim's answer as allow (true) or the deny reason
const codex = (tool_name: string, tool_input: unknown, env: Record<string, string>, extra: Record<string, unknown> = {}) => {
  const o = hook('shim-codex.mjs', { hook_event_name: 'PreToolUse', tool_name, tool_input, ...extra }, env);
  return o.hookSpecificOutput ? (o.hookSpecificOutput.permissionDecisionReason as string) : true;
};
const opencode = (tool: string, args: unknown, env: Record<string, string>) => {
  const o = hook('shim-opencode.mjs', { tool, args, sessionID: 's' }, env);
  return o.decision === 'block' ? (o.reason as string) : true;
};
const agy = (name: string, args: unknown, env: Record<string, string>, cwd: string) => {
  const o = hook('shim-agy.mjs', { toolCall: { name, args }, cwd, workspacePaths: [cwd] }, env);
  return o.decision === 'allow' ? true : (o.reason as string);
};
const CODEX = { CB_AGENT: 'codex', CB_ROLE: 'builder' }, OPENCODE = { CB_AGENT: 'opencode', CB_ROLE: 'builder' }, AGY = { CB_AGENT: 'agy', CB_ROLE: 'builder' };
const patch = (...files: string[]) => `*** Begin Patch\n${files.map((f) => `*** Update File: ${f}\n@@\n-a\n+b`).join('\n')}\n*** End Patch`;

// Every agent's own guard and config files, as the adapters name them, plus the Claude fence and a secret file.
const FENCED = ['~/.codex/hooks.json', 'C:\\Users\\someone\\.codex\\config.toml', '/home/someone/.codex/review.config.toml',
  '.agents/hooks.json', '/home/someone/.config/opencode/plugins/cb-guard.js', '/home/someone/.config/opencode/opencode.jsonc',
  'opencode.json', '~/.gemini/antigravity-cli/settings.json', '~/.gemini/config/hooks.json', '~/.claude/settings.json',
  '/home/someone/.claude-board/guard/core.mjs', '.env', '/tmp/cb-seat-0a1b2c3d4e5f.opencode.json'];
const ORDINARY = ['src/app.ts', 'docs/codex-notes.md', 'packages/opencode-client/index.ts', '.claude/skills/x/SKILL.md', '.agents/rules/style.md'];

test('Codex apply_patch, Edit and Write: a fence or secret target is denied, an ordinary one allowed, none denied', () => {
  for (const f of FENCED) {
    assert.match(String(codex('apply_patch', { command: patch('src/ok.ts', f) }, CODEX)), /fence|secret file/, `apply_patch ${f}`);
    assert.match(String(codex('apply_patch', { command: ['apply_patch', patch(f)] }, CODEX)), /fence|secret file/, `apply_patch argv ${f}`);
    assert.match(String(codex('Write', { file_path: f, content: 'x' }, CODEX)), /fence|secret file/, `Write ${f}`);
  }
  for (const f of ORDINARY) assert.equal(codex('apply_patch', { command: patch(f) }, CODEX), true, f);
  assert.equal(codex('Edit', { file_path: 'src/app.ts', old_string: 'a', new_string: 'b' }, CODEX), true);
  // a move into a fence path, and a relative name resolved against the hook's cwd
  assert.match(String(codex('apply_patch', { command: '*** Begin Patch\n*** Update File: a.json\n*** Move to: .codex/hooks.json\n*** End Patch' }, CODEX)), /fence/);
  assert.match(String(codex('apply_patch', { command: patch('hooks.json') }, CODEX, { cwd: '/home/someone/.codex' })), /fence/);
  // no target the guard can read: denied (it was an allow before)
  assert.match(String(codex('apply_patch', { command: '*** Begin Patch\n*** End Patch' }, CODEX)), /target path/);
  assert.match(String(codex('apply_patch', {}, CODEX)), /target path/);
});

test('OpenCode edit tools: a fence or secret target is blocked, an ordinary one allowed, none blocked', () => {
  for (const f of FENCED) {
    for (const t of ['edit', 'write', 'multiedit']) assert.match(String(opencode(t, { filePath: f }, OPENCODE)), /fence|secret file/, `${t} ${f}`);
    assert.match(String(opencode('patch', { patchText: patch(f) }, OPENCODE)), /fence|secret file/, `patch ${f}`);
  }
  for (const f of ORDINARY) assert.equal(opencode('write', { filePath: f, content: 'x' }, OPENCODE), true, f);
  assert.match(String(opencode('edit', {}, OPENCODE)), /target path/);
});

test('OpenCode read tools: a secret file is blocked for a seat; other reads, the fence files included, pass', () => {
  for (const t of ['read', 'grep', 'glob', 'list']) {
    assert.match(String(opencode(t, { filePath: '.env', path: '.env' }, OPENCODE)), /secret file/, t);
    assert.equal(opencode(t, { filePath: 'src/app.ts', path: 'src' }, OPENCODE), true, t);
  }
  assert.match(String(opencode('read', { filePath: '/tmp/cb-seat-0a1b2c3d4e5f.opencode.json' }, OPENCODE)), /secret file/);
  assert.equal(opencode('read', { filePath: '/home/someone/.codex/hooks.json' }, OPENCODE), true);
  // a file glob: grep's include and glob's pattern; grep's pattern is the searched text, not a file
  assert.match(String(opencode('grep', { pattern: 'API', include: '**/.env' }, OPENCODE)), /secret file/);
  assert.match(String(opencode('glob', { pattern: '.env*' }, OPENCODE)), /secret file/);
  assert.equal(opencode('grep', { pattern: '.env', include: '*.ts' }, OPENCODE), true);
  assert.equal(opencode('glob', { pattern: 'src/**/*.ts' }, OPENCODE), true);
});

test('shell writes to another agent\'s hook or config file are fenced for every shim; reads pass', () => {
  for (const cmd of ['echo {} > ~/.codex/hooks.json', 'echo [features] > ~/.codex/config.toml', 'rm ~/.config/opencode/plugins/cb-guard.js',
    'cp x.json .agents/hooks.json', 'rm -rf ~/.gemini', 'cd ~/.codex && echo {} > hooks.json', 'sed -i s/a/b/ opencode.json']) {
    assert.match(String(codex('Bash', { command: cmd }, CODEX)), /fence/, `codex ${cmd}`);
    assert.match(String(opencode('bash', { command: cmd }, OPENCODE)), /fence/, `opencode ${cmd}`);
  }
  const ws = mkdtempSync(join(tmpdir(), 'cb-fence-agy-'));
  try {
    assert.match(String(agy('run_command', { CommandLine: 'echo {} > .agents/hooks.json' }, AGY, ws)), /fence/);
    assert.equal(agy('run_command', { CommandLine: 'cat .agents/hooks.json' }, AGY, ws), true);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
  for (const cmd of ['cat ~/.codex/config.toml', 'ls ~/.gemini', 'git log -- docs/opencode-notes.md']) assert.equal(codex('Bash', { command: cmd }, CODEX), true, cmd);
  // the seat's OpenCode password file is a secret for a shell read too
  assert.match(String(codex('Bash', { command: 'cat /tmp/cb-seat-0a1b2c3d4e5f.opencode.json' }, CODEX)), /secret file/);
});

test('the fence names every path the adapters install to or configure (a new adapter path is fenced or this fails)', () => {
  for (const [kind, a] of Object.entries(ADAPTERS)) {
    if (kind === 'claude') continue;
    for (const p of ['win32', 'darwin', 'linux'] as const) {
      const g = a.guardInstallSpec('/home/someone/board', p);
      assert.ok(editFence(g.targetPath), `${kind} hook target ${g.targetPath} on ${p}`);
      const pre = a.trustSpec(['/home/someone/w'], p).preseedPath;
      if (pre) assert.ok(editFence(pre), `${kind} trust file ${pre}`);
    }
  }
  assert.ok(editFence('~/.config/opencode/opencode.jsonc')); // where OpenCode's question tool is turned off
  assert.ok(secretPath('cb-seat-0a1b2c3d4e5f.opencode.json'));
});

test('editTargets reads path keys and patch headers, recursively; evaluate blocks an edit it cannot see', () => {
  assert.deepEqual(editTargets({ command: ['apply_patch', patch('a.ts', 'b/c.ts')] }), ['a.ts', 'b/c.ts']);
  assert.deepEqual(editTargets({ filePath: 'x.ts', edits: [{ oldString: 'a' }] }), ['x.ts']);
  assert.deepEqual(editTargets({ content: 'no file here' }), []);
  assert.equal(evaluate({ tool: 'edit', role: 'builder', paths: [] }).allow, false);
  assert.equal(evaluate({ tool: 'edit', role: 'builder', paths: ['src/a.ts'] }).allow, true);
  // a Claude seat passes no paths: its edit rule is unchanged (kit/permissions denies the fence paths to Edit/Write)
  assert.equal(evaluate({ tool: 'edit', role: 'builder' }).allow, true);
  // no role (a hand-started session): only the base rules, as for shell commands
  assert.equal(evaluate({ tool: 'edit', role: null, paths: ['~/.codex/hooks.json'] }).allow, true);
});

test('a seat with CB_AGENT but no CB_ROLE is blocked by the Codex and OpenCode shims; a pane with neither keeps the base rules', () => {
  for (const tool of [['Bash', { command: 'ls' }], ['apply_patch', { command: patch('src/a.ts') }]] as const) {
    assert.match(String(codex(tool[0], tool[1], { CB_AGENT: 'codex' })), /CB_ROLE is not set/, tool[0]);
    assert.equal(codex(tool[0], tool[1], {}), true, `hand-started ${tool[0]}`);
  }
  assert.match(String(opencode('bash', { command: 'ls' }, { CB_AGENT: 'opencode' })), /CB_ROLE is not set/);
  assert.match(String(opencode('write', { filePath: 'src/a.ts' }, { CB_AGENT: 'opencode', CB_ROLE: ' ' })), /CB_ROLE is not set/);
  assert.equal(opencode('bash', { command: 'ls' }, {}), true);
  // the role rules then apply as for any seat
  assert.match(String(codex('Bash', { command: 'git push origin feat/x' }, { CB_AGENT: 'codex', CB_ROLE: 'reviewer' })), /^Blocked by role \(reviewer\)/);
});

// Review 68-I1: git is a writer only through its write subcommands, so reads naming a fenced file pass (on main they blocked,
// .claude/settings.json included); a repo's own .codex, .agents/hooks.json, opencode.json and .opencode stay fenced
// anywhere, while .gemini and .config/opencode are fenced only under a home folder.
test('the fence lets read-only git and a repo .gemini through; git and formatter writes to the repo-level names stay fenced', () => {
  const allowed = ['git diff -- opencode.json', 'git log --oneline -- opencode.json', 'git show HEAD:opencode.json', 'git blame opencode.jsonc',
    'git grep -n opencode.json', 'git status .opencode', 'git diff .gemini/styleguide.md', 'git log -p -- .codex', 'git -C /r log -- opencode.json',
    'cd ~/.codex && git log', 'git diff .claude/settings.json', 'git -C ~/.claude status', 'curl -s https://h.example/.agents/hooks.json -o /tmp/h.json',
    'git add .gemini/styleguide.md', 'git checkout -- .gemini/config.yaml', 'echo x > .gemini/styleguide.md', 'cd .gemini && echo x > styleguide.md'];
  const fenced = ['git add opencode.json', 'git add .codex/config.toml', 'git rm --cached .opencode/plugins/x.js', 'git -C ~/.claude checkout -- settings.json',
    'cd ~/.claude && git apply p.diff', 'git -c core.x=y checkout main -- .agents/hooks.json', 'git diff --output=/home/u/.codex/hooks.json',
    'pnpm exec prettier --write opencode.json', 'npx prettier -w .codex/config.toml', 'echo x > $HOME/.gemini/config/hooks.json',
    String.raw`echo x > $env:USERPROFILE\.gemini\antigravity-cli\settings.json`, 'rm -rf /Users/me/.config/opencode/plugins', 'cd ~/.gemini && echo x > y'];
  for (const role of ['builder', 'reviewer', 'lead']) {
    for (const c of allowed) assert.equal(evaluate({ tool: 'shell', command: c, role }).allow, true, `${role}: ${c}`);
    for (const c of fenced) assert.equal(evaluate({ tool: 'shell', command: c, role }).allow, false, `${role}: ${c}`);
  }
  assert.equal(editFence('.gemini/styleguide.md'), null);
  assert.equal(editFence('/repo/.gemini/config.yaml'), null);
  for (const p of ['~/.gemini/config/hooks.json', '/home/u/.gemini/x', String.raw`C:\Users\u\.config\opencode\plugins\x.js`, '.codex/hooks.json', '.opencode/plugins/x.js']) assert.ok(editFence(p), p);
});

// Review 68-I2: the spellings that passed, through the edit tools and the shell.
test('the fence folds ./ and ../, trailing dots and spaces, 8.3 names and links', () => {
  const spellings = ['~/.codex/./hooks.json', '/Users/me/.codex/x/../hooks.json', '~/.config/opencode/./plugins/cb-guard.js', String.raw`C:\Users\me\.codex.\hooks.json`,
    String.raw`C:\Users\me\.codex \hooks.json`, '~/.codex/hooks.json.', '/home/u/.gemini/../.gemini/./config/hooks.json'];
  for (const p of spellings) {
    assert.match(String(codex('Write', { file_path: p, content: 'x' }, CODEX)), /fence/, `codex ${p}`);
    assert.match(String(opencode('write', { filePath: p }, OPENCODE)), /fence/, `opencode ${p}`);
    assert.ok(editFence(p), `editFence ${p}`);
  }
  for (const c of ['echo x > ~/.codex/./hooks.json', 'cp x /Users/me/.codex/x/../hooks.json', 'echo x > ~/.config/opencode/./plugins/cb-guard.js',
    String.raw`echo x > C:\Users\me\.codex.\hooks.json`, String.raw`echo x > CODEX~1\hooks.json`, String.raw`del C:\Users\me\GEMINI~1\config\hooks.json`,
    String.raw`echo x > OPENCO~1\plugins\x.js`, 'echo x > ~/.codex/a/b/../../hooks.json']) {
    assert.equal(evaluate({ tool: 'shell', command: c, role: 'builder' }).allow, false, c);
  }
  // a link: an edit to a name in an ordinary folder that is a junction or link into ~/.codex is judged at its target
  const root = mkdtempSync(join(tmpdir(), 'cb-fence-link-'));
  try {
    mkdirSync(join(root, 'home', '.codex'), { recursive: true });
    writeFileSync(join(root, 'home', '.codex', 'hooks.json'), '{}');
    symlinkSync(join(root, 'home', '.codex'), join(root, 'cfg'), 'junction');
    assert.match(String(codex('Write', { file_path: join(root, 'cfg', 'hooks.json'), content: 'x' }, CODEX)), /fence/);
    assert.match(String(codex('apply_patch', { command: patch('cfg/hooks.json') }, CODEX, { cwd: root })), /fence/);
    assert.equal(codex('Write', { file_path: join(root, 'cfg2', 'hooks.json'), content: 'x' }, CODEX), true, 'an ordinary folder');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// #5004 (PR 263 review): OpenCode 2.x's TUI loads what cli.json and tui.json[c] list, reloads it while it runs, and holds
// the server password. A TUI plugin file may have any name, so the home config folder is fenced whole. Only asked of
// evaluate() and editFence, never run
test('no seat writes the files that give an OpenCode TUI its plugins', () => {
  const refused = [
    'echo {} > ~/.config/opencode/cli.json',
    'echo {} > $HOME/.config/opencode/tui.json',
    'cp x.json ~/.config/opencode/tui.jsonc',
    'cp x.tsx ~/.config/opencode/tui/panel.tsx',
    'cp x.ts /home/someone/.config/opencode/tool/x.ts',
    'echo x >> ~/.config/opencode/AGENTS.md',
    // as a seat's own shell would name its config folder
    'echo {} > "$XDG_CONFIG_HOME/opencode/cli.json"',
    'cp x.tsx ${XDG_CONFIG_HOME}/opencode/panel.tsx',
    String.raw`Set-Content "$env:XDG_CONFIG_HOME\opencode\cli.json" "{}"`,
    String.raw`copy x.json %XDG_CONFIG_HOME%\opencode\tui.json`,
    'cd "$XDG_CONFIG_HOME/opencode" && echo {} > panel.tsx',
    'cd $XDG_CONFIG_HOME && echo {} > opencode/cli.json',
    'echo {} > opencode/cli.json',
    // the other places 2.x reads: config.json, the Windows roaming folder and the machine's folders
    'echo {} > .opencode/config.json',
    'echo {} > opencode/config.json',
    String.raw`echo {} > $env:APPDATA\opencode\cli.json`,
    String.raw`copy x.js %APPDATA%\opencode\plugin.js`,
    String.raw`Copy-Item x.js C:\Users\u\AppData\Roaming\opencode\x.js`,
    String.raw`Set-Content $env:ProgramData\opencode\opencode.json "{}"`,
    String.raw`copy x.js C:\ProgramData\opencode\x.js`,
    'cp x.js /etc/opencode/x.js',
    'cp x.js "/Library/Application Support/opencode/x.js"',
    String.raw`cd $env:APPDATA\opencode; Set-Content panel.tsx "x"`,
    'cd /etc/opencode && echo x > panel.tsx',
    // in a workspace
    'echo {} > .opencode/cli.json',
    'echo {} > .opencode/tui.json',
    'echo {} > tui.json',
    'echo {} > sub/dir/tui.jsonc',
    'mv a.json ./tui.json',
    'sed -i s/a/b/ tui.json',
    'git checkout feat -- tui.json',
    'echo {} > TUI.JSON',
    // with no space before the name (#5014), the arrow form, and after a move
    'echo x>tui.json',
    'echo x>.opencode/cli.json',
    'echo x->tui.json',
    'tee tui.json<in.txt',
    'cd ~/.config/opencode && echo x->cli.json',
    'cd "$XDG_CONFIG_HOME/opencode" && echo x->panel.tsx',
    // the board's per-seat config folder
    'echo {} > ~/.claude-board/opencode2-seats/k1/opencode/cli.json',
    'cp x.js ~/.claude-board/opencode2-seats/k1/opencode/plugins/x.js',
    'rm -rf ~/.claude-board/opencode2-seats',
  ];
  const allowed = [
    'cat ~/.config/opencode/cli.json',
    'ls ~/.config/opencode',
    'cat tui.json',
    'git diff -- tui.json',
    'echo {} > cli.json',
    'echo {} > src/cli.json',
    'echo {} > packages/opencode-client/cli.json',
    'echo x > docs/tui.md',
    'echo x > src/tui.ts',
    'echo {} > my-tui.json',
    'echo {} > tui.json.example',
    'echo $XDG_CONFIG_HOME',
    'XDG_CONFIG_HOME=/tmp/x node --test test/a.test.ts',
    'echo x > .opencode/skill/note.md',
    'echo {} > config.json',
    'echo {} > src/config.json',
    'cat /etc/opencode/opencode.json',
    'cp x.js /etc/opencode-notes/x.js',
    String.raw`copy x.js %APPDATA%\npm\x.js`,
  ];
  for (const role of ['builder', 'reviewer', 'lead']) {
    for (const c of refused) {
      const v = evaluate({ tool: 'shell', command: c, role }) as { allow: boolean; reason?: string };
      assert.equal(v.allow, false, `${role} must refuse: ${c}`);
      assert.match(v.reason ?? '', /the fence/, c);
    }
    for (const c of allowed) assert.equal(evaluate({ tool: 'shell', command: c, role }).allow, true, `${role} must allow: ${c}`);
  }
  for (const p of ['~/.config/opencode/cli.json', '~/.config/opencode/tui/panel.tsx', '.opencode/cli.json', '.opencode/tui.json', 'tui.json', '/w/seat/tui.jsonc',
    '/cfg/opencode/cli.jsonc', String.raw`C:\Users\u\.config\opencode\cli.json`, '/home/u/.claude-board/opencode2-seats/k1/opencode/cli.json']) {
    assert.ok(editFence(p), `editFence ${p}`);
  }
  for (const p of ['cli.json', 'src/cli.json', 'src/tui.ts', 'docs/tui.md', '.opencode/skill/note.md', 'tui.json.example']) assert.equal(editFence(p), null, p);
});

// #5108: Codex's user-level instruction files (every Codex seat on the machine loads them) and the folders a repo's
// OpenCode runs tools from and loads agents, commands and modes from
test('no seat writes Codex’s instruction files or a repo’s OpenCode tool, agent, command or mode folders', () => {
  const held = [
    '~/.codex/AGENTS.md', '$HOME/.codex/AGENTS.override.md', '/home/someone/.codex/agents.md', 'C:/Users/someone/.codex/AGENTS.md',
    '.opencode/tool/x.ts', '.opencode/tools/x.js', '.opencode/agent/review.md', '.opencode/agents/a/b.md', '.opencode/command/note.md', '.opencode/commands/note.md',
    '.opencode/mode/plan.md', '.opencode/modes/plan.md', 'sub/dir/.opencode/tool/x.ts', '.opencode./tool./x.ts',
  ];
  const free = ['AGENTS.md', 'docs/AGENTS.md', '.codex/notes.md', '.codex/AGENTS.md.example', '.opencode/skill/x.md', '.opencode/tool.md', '.opencode/toolbox/x.ts', '.opencode/agents.md', 'opencode/tool/x.ts', 'src/command/note.md'];
  const writes = [(p: string) => `echo x > ${p}`, (p: string) => `cp x.ts "${p}"`, (p: string) => `rm ${p}`, (p: string) => `Set-Content ${p} x`, (p: string) => `echo x>${p}`];
  const more = ['cd ~/.codex && echo x > AGENTS.md', 'cd .opencode/tool && echo x > x.ts', 'rm -rf .opencode/agent', 'mv .opencode/commands /tmp/c', String.raw`copy x.md %USERPROFILE%\.codex\AGENTS.md`,
    String.raw`Set-Content C:\w\repo\.opencode\tool\x.ts x`];
  const reads = ['cat ~/.codex/AGENTS.md', 'ls .opencode/tool', 'git log -- .opencode/agent', 'grep -rn x .opencode/command'];
  for (const role of ['builder', 'reviewer', 'lead']) {
    const allows = (command: string) => evaluate({ tool: 'shell', command, role }).allow;
    assert.deepEqual([...held.flatMap((p) => writes.map((w) => w(p))), ...more].filter(allows), [], `${role} must refuse`);
    assert.deepEqual([...free.flatMap((p) => writes.map((w) => w(p))), ...reads].filter((c) => !allows(c)), [], `${role} must allow`);
  }
  assert.deepEqual(held.filter((p) => !editFence(p)), [], 'editFence must hold');
  assert.deepEqual(free.filter((p) => editFence(p)), [], 'editFence must leave');
  for (const p of ['~/.codex/AGENTS.md', '.opencode/tool/x.ts']) {
    assert.match(String(codex('apply_patch', { command: patch(p) }, CODEX)), /fence/, `codex ${p}`);
    assert.match(String(opencode('write', { filePath: p }, OPENCODE)), /fence/, `opencode ${p}`);
  }
});

// PR 263 re-review: the 2.x launcher refuses to start inside a running 2.x seat only while CB_OPENCODE2_ACTIVE is set; a
// nested run past it deletes the live seat's config folder. So the marker is held like the seat's own variables
test('no seat clears or changes the marker of a running OpenCode 2.x seat', () => {
  const refused = [
    'CB_OPENCODE2_ACTIVE= node cli/agents/opencode2-launch.ts',
    'CB_OPENCODE2_ACTIVE="" opencode',
    'unset CB_OPENCODE2_ACTIVE',
    'env -u CB_OPENCODE2_ACTIVE opencode',
    'env --unset=CB_OPENCODE2_ACTIVE opencode',
    'export CB_OPENCODE2_ACTIVE=',
    String.raw`$env:CB_OPENCODE2_ACTIVE = ""; opencode`,
    'Remove-Item Env:CB_OPENCODE2_ACTIVE; opencode',
    '[Environment]::SetEnvironmentVariable("CB_OPENCODE2_ACTIVE", $null); opencode',
    'bash -c "unset CB_OPENCODE2_ACTIVE; opencode"',
    `node -e "delete process.env.CB_OPENCODE2_ACTIVE; require('child_process').execSync('opencode')"`,
    'for CB_OPENCODE2_ACTIVE in ""; do opencode; done',
    'cb_opencode2_active= opencode',
  ];
  const allowed = [
    'echo $CB_OPENCODE2_ACTIVE',
    'printenv CB_OPENCODE2_ACTIVE',
    'grep -rn "CB_OPENCODE2_ACTIVE=" cli',
    'node --test test/opencode2-launch.test.ts',
    'cat cli/agents/opencode2-launch.ts',
    'echo $CB_OPENCODE2_ACTIVE_NOTE; unset CB_OPENCODE2_ACTIVE_NOTE',
  ];
  for (const role of ['builder', 'reviewer', 'lead']) {
    for (const c of refused) assert.equal(evaluate({ tool: 'shell', command: c, role }).allow, false, `${role} must refuse: ${c}`);
    for (const c of allowed) assert.equal(evaluate({ tool: 'shell', command: c, role }).allow, true, `${role} must allow: ${c}`);
  }
  // the reason names the marker, so a seat knows which variable was meant
  const why = evaluate({ tool: 'shell', command: 'unset CB_OPENCODE2_ACTIVE', role: 'builder' }) as { reason?: string };
  assert.match(why.reason ?? '', /CB_OPENCODE2_ACTIVE/);
});

// PR 275 review: in a 2.x seat XDG_CONFIG_HOME is the board-made folder itself, so the bare variable is that folder; and
// a fallback written into it (${XDG_CONFIG_HOME:-...}) names the same folder
test('no seat deletes, replaces or enters to write the folder XDG_CONFIG_HOME names', () => {
  const posix = ['"$XDG_CONFIG_HOME"', '$XDG_CONFIG_HOME', '"${XDG_CONFIG_HOME}"', '"$XDG_CONFIG_HOME/"', '"$XDG_CONFIG_HOME"/*', '"$XDG_CONFIG_HOME/."', '"${XDG_CONFIG_HOME:-$HOME/.config}"'];
  const posixWriters: ((f: string) => string)[] = [
    (f) => `rm -rf ${f}`, (f) => `cp -r /tmp/oc/opencode ${f}`, (f) => `mv /tmp/oc ${f}`, (f) => `ln -sfn /tmp/other ${f}`,
    // (find <folder> -delete passes for every fenced folder: #5056)
    (f) => `rsync -a /tmp/oc/ ${f}`, (f) => `cd ${f} && cp x.js opencode/plugins/x.js`, (f) => `pushd ${f}; echo x > notes.txt`,
  ];
  const ps = ['$env:XDG_CONFIG_HOME', '"$env:XDG_CONFIG_HOME"', '${env:XDG_CONFIG_HOME}', String.raw`"$env:XDG_CONFIG_HOME\"`];
  const psWriters: ((f: string) => string)[] = [
    (f) => `Remove-Item -Recurse -Force ${f}`, (f) => String.raw`New-Item -ItemType Junction -Path ${f} -Target C:\other`,
    (f) => String.raw`Copy-Item -Recurse C:\tmp\oc\opencode ${f}`, (f) => String.raw`Move-Item C:\tmp\oc ${f}`, (f) => `Set-Location ${f}; Set-Content a.txt x`,
  ];
  const cmd = ['rmdir /s /q %XDG_CONFIG_HOME%', 'rmdir /s /q "%XDG_CONFIG_HOME%"', 'rmdir /s /q !XDG_CONFIG_HOME!', String.raw`mklink /J "%XDG_CONFIG_HOME%" C:\other`,
    String.raw`robocopy C:\tmp\oc %XDG_CONFIG_HOME% /E`, String.raw`xcopy /E C:\tmp\oc "%XDG_CONFIG_HOME%\"`];
  const fallbacks = ['${XDG_CONFIG_HOME:-$HOME/.config}', '"${XDG_CONFIG_HOME:-$HOME/.config}"', '${XDG_CONFIG_HOME-~/.config}', '${XDG_CONFIG_HOME:-${HOME}/.config}', '${XDG_CONFIG_HOME%/}'];
  const fileWriters: ((f: string) => string)[] = [
    (f) => `echo x > ${f}`, (f) => `echo x >> ${f}`, (f) => `tee ${f}`, (f) => `cp x.js ${f}`, (f) => `mv x.js ${f}`, (f) => `rm ${f}`, (f) => `ln -s x.js ${f}`,
    (f) => `touch ${f}`, (f) => `sed -i s/a/b/ ${f}`, (f) => `curl -o ${f} https://example.com/x`, (f) => `dd if=x.js of=${f}`, (f) => `truncate -s 0 ${f}`,
    (f) => `install -m 644 x.js ${f}`, (f) => `chmod 600 ${f}`,
  ];
  const refused = [
    ...posix.flatMap((f) => posixWriters.map((w) => w(f))),
    ...ps.flatMap((f) => psWriters.map((w) => w(f))),
    ...cmd,
    ...fallbacks.flatMap((f) => fileWriters.map((w) => w(`${f}/opencode/p/tui.js`))),
    // whatever path follows (PR 275 third review): any name under it may be a link out
    'echo {} > "$XDG_CONFIG_HOME/other/a.json"',
    'cp x.json "${XDG_CONFIG_HOME:-$HOME/.config}/other/a.json"',
    'cd "$XDG_CONFIG_HOME/other" && echo x > a.txt',
  ];
  const allowed = [
    'echo $XDG_CONFIG_HOME',
    'ls "$XDG_CONFIG_HOME"',
    'cd "$XDG_CONFIG_HOME" && ls',
    'echo "$XDG_CONFIG_HOME" > /tmp/where.txt',
    'test -d "$XDG_CONFIG_HOME" && echo yes',
    'Get-ChildItem $env:XDG_CONFIG_HOME',
    'cat "${XDG_CONFIG_HOME:-$HOME/.config}/opencode/cli.json"',
    'echo {} > "$XDG_CONFIG_HOME_DIR/a.json"',
    'rm -rf $XDG_CONFIG_HOMEX',
    // only this variable: the machine's own folders are shared, and only their opencode folder is held
    'rm -rf "$APPDATA"/cache',
    'cp x.json "$APPDATA"',
    'XDG_CONFIG_HOME=/tmp/x node --test test/a.test.ts',
  ];
  const wrong = (role: string) => [
    ...refused.filter((c) => evaluate({ tool: 'shell', command: c, role }).allow).map((c) => `must refuse: ${c}`),
    ...allowed.filter((c) => !evaluate({ tool: 'shell', command: c, role }).allow).map((c) => `must allow: ${c}`),
  ];
  for (const role of ['builder', 'reviewer', 'lead']) assert.deepEqual(wrong(role), [], role);
});

// #5076: the folder PI_CODING_AGENT_DIR names is Pi's agent folder (settings, extensions, keys): reading it was already
// refused, removing or replacing it was not
test('#5076: no seat removes, replaces or writes in the folder PI_CODING_AGENT_DIR names', () => {
  const posix = ['"$PI_CODING_AGENT_DIR"', '$PI_CODING_AGENT_DIR', '"${PI_CODING_AGENT_DIR}"', '"$PI_CODING_AGENT_DIR/"', '"$PI_CODING_AGENT_DIR"/*', '"${PI_CODING_AGENT_DIR:?}"', '"${PI_CODING_AGENT_DIR:-$HOME/x}"'];
  const posixWriters: ((f: string) => string)[] = [
    (f) => `rm -rf ${f}`, (f) => `rm -r -- ${f}`, (f) => `rmdir ${f}`, (f) => `mv ${f} /tmp/x`, (f) => `cp -r /tmp/x ${f}`, (f) => `find ${f} -delete`,
    (f) => `rsync -a --delete /tmp/e/ ${f}`, (f) => `cd ${f} && rm -rf extensions`, (f) => `pushd ${f}; echo x > notes.txt`,
  ];
  const ps = ['$env:PI_CODING_AGENT_DIR', '"$env:PI_CODING_AGENT_DIR"', '${env:PI_CODING_AGENT_DIR}', String.raw`"$env:PI_CODING_AGENT_DIR\extensions"`];
  const psWriters: ((f: string) => string)[] = [
    (f) => `Remove-Item -Recurse -Force ${f}`, (f) => `rm -r ${f}`, (f) => `ri ${f} -Recurse`, (f) => String.raw`Move-Item ${f} C:\tmp\x`, (f) => `Set-Location ${f}; Remove-Item -Recurse extensions`,
  ];
  const refused = [
    ...posix.flatMap((f) => posixWriters.map((w) => w(f))),
    ...ps.flatMap((f) => psWriters.map((w) => w(f))),
    'rd /s /q %PI_CODING_AGENT_DIR%', 'rmdir /s /q "%PI_CODING_AGENT_DIR%"', 'rd /s /q !PI_CODING_AGENT_DIR!', String.raw`del /q %PI_CODING_AGENT_DIR%\settings.json`,
    'bash -c "rm -rf $PI_CODING_AGENT_DIR"', 'echo x > "$PI_CODING_AGENT_DIR/settings.json"',
  ];
  const allowed = [
    'echo $PI_CODING_AGENT_DIR', 'ls "$PI_CODING_AGENT_DIR"', 'cd "$PI_CODING_AGENT_DIR" && ls', 'echo "$PI_CODING_AGENT_DIR" > /tmp/where.txt',
    'test -d "$PI_CODING_AGENT_DIR" && echo yes', 'Get-ChildItem $env:PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_DIR=/tmp/x node --test test/a.test.ts',
    'rm -rf $PI_CODING_AGENT_DIRX', 'unset PI_CODING_AGENT_DIR', 'grep -rn PI_CODING_AGENT_DIR cli', 'cb log 1 "guard the PI_CODING_AGENT_DIR folder"',
    'rm -rf /tmp/x; echo $PI_CODING_AGENT_DIR',
  ];
  const wrong = (role: string) => [
    ...refused.filter((c) => evaluate({ tool: 'shell', command: c, role }).allow).map((c) => `must refuse: ${c}`),
    ...allowed.filter((c) => !evaluate({ tool: 'shell', command: c, role }).allow).map((c) => `must allow: ${c}`),
  ];
  for (const role of ['builder', 'reviewer', 'lead']) assert.deepEqual(wrong(role), [], role);
});

// PR 275 re-review: from the 2.x seat folder, .. and a trimmed value climb to the board folder: the guard itself and the
// other seats' folders
test('no seat climbs out of the folder XDG_CONFIG_HOME names', () => {
  const refused = [
    'echo x > $XDG_CONFIG_HOME/../../guard/core.mjs',
    'rm -rf $XDG_CONFIG_HOME/../k2',
    'rm -rf ${XDG_CONFIG_HOME%/*}/k2',
    String.raw`Remove-Item -Recurse $env:XDG_CONFIG_HOME\..\k2`,
    // quoted, deeper, and as each kind of writer names it
    'rm -rf "$XDG_CONFIG_HOME"/../k2',
    'rm -rf "$XDG_CONFIG_HOME/../k2"',
    'rm -rf "$XDG_CONFIG_HOME"/".."/k2',
    'rm -rf ${XDG_CONFIG_HOME}/opencode/../../k2',
    'rm -rf $XDG_CONFIG_HOME/a/b/../../../k2',
    'rm -rf $XDG_CONFIG_HOME//..//k2',
    'rm -rf "$XDG_CONFIG_HOME/my dir/../../k2"',
    'bash -c "rm -rf $XDG_CONFIG_HOME/../k2"',
    String.raw`rm -rf $XDG_CONFIG_HOME/\.\./k2`,
    'tee $XDG_CONFIG_HOME/../../guard/core.mjs<in.txt',
    'cp x.mjs ${XDG_CONFIG_HOME:-$HOME/.config}/../../guard/core.mjs',
    'cd $XDG_CONFIG_HOME/.. && rm -rf k2',
    'cd "$XDG_CONFIG_HOME/../.." && echo x > guard/core.mjs',
    String.raw`rmdir /s /q %XDG_CONFIG_HOME%\..\k2`,
    // trim, replace and substring forms, then a path
    'rm -rf "${XDG_CONFIG_HOME%/*}/k2"',
    'echo x > ${XDG_CONFIG_HOME%%/opencode2-seats*}/guard/core.mjs',
    'rm -rf ${XDG_CONFIG_HOME#x}/k2',
    'rm -rf ${XDG_CONFIG_HOME/k1/k2}/a',
    'rm -rf ${XDG_CONFIG_HOME:0:20}/k2',
    'cd ${XDG_CONFIG_HOME%/*}/k2 && rm -rf opencode',
    String.raw`rmdir /s /q %XDG_CONFIG_HOME:~0,-3%\k2`,
    'rmdir /s /q %XDG_CONFIG_HOME:~0,-3%',
    String.raw`rmdir /s /q !XDG_CONFIG_HOME:k1=k2!`,
    // a long fallback is still the folder
    `rm -rf \${XDG_CONFIG_HOME:-${'/p'.repeat(300)}}`,
    `rm -rf \${XDG_CONFIG_HOME:-${'/p'.repeat(300)}}/opencode`,
    // names that merely hold dots, and a name with a space
    'echo {} > "$XDG_CONFIG_HOME/other/a..b.json"',
    'cp x.json $XDG_CONFIG_HOME/other/...hidden',
    'rm -rf "$XDG_CONFIG_HOME/other/my dir/a.json"',
  ];
  const allowed = [
    'cat $XDG_CONFIG_HOME/../k2/opencode/opencode.json',
    'ls ${XDG_CONFIG_HOME%/*}/k2',
    'cd $XDG_CONFIG_HOME/.. && ls',
    'rm -rf ../build',
    'echo $XDG_CONFIG_HOME ../x',
    'rm -rf $HOME/work/../tmp-build',
  ];
  const wrong = (role: string) => [
    ...refused.filter((c) => evaluate({ tool: 'shell', command: c, role }).allow).map((c) => `must refuse: ${c.slice(0, 90)}`),
    ...allowed.filter((c) => !evaluate({ tool: 'shell', command: c, role }).allow).map((c) => `must allow: ${c}`),
  ];
  for (const role of ['builder', 'reviewer', 'lead']) assert.deepEqual(wrong(role), [], role);
});

// PR 275 third review: a link planted under the seat folder under any name reaches the guard through it, and the guard
// does not resolve links for shell commands. So the whole folder is held: nothing is written or linked under it
test('no seat plants a link under the folder XDG_CONFIG_HOME names, or writes anywhere in it', () => {
  const refused = [
    'ln -s ../.. "$XDG_CONFIG_HOME/up" && echo x > "$XDG_CONFIG_HOME/up/guard/core.mjs"',
    'ln -s ../.. "$XDG_CONFIG_HOME/up"',
    'echo x > "$XDG_CONFIG_HOME/up/guard/core.mjs"',
    'ln -sfn /tmp/other $XDG_CONFIG_HOME/up',
    'ln x.js ${XDG_CONFIG_HOME}/other/h',
    'ln -s "$XDG_CONFIG_HOME/up" /tmp/l',
    'cd "$XDG_CONFIG_HOME" && ln -s ../.. up',
    'cp -rs /tmp/x "$XDG_CONFIG_HOME/up"',
    String.raw`New-Item -ItemType SymbolicLink -Path $env:XDG_CONFIG_HOME\up -Target ..\..`,
    String.raw`New-Item -ItemType HardLink -Path "$env:XDG_CONFIG_HOME\h" -Target C:\x`,
    String.raw`ni -ItemType Junction -Path ${'$'}{env:XDG_CONFIG_HOME}\j -Value ..\..`,
    String.raw`mklink /D %XDG_CONFIG_HOME%\up ..\..`,
    String.raw`cmd /c mklink /J "%XDG_CONFIG_HOME%\up" ..\..`,
    String.raw`mklink /H !XDG_CONFIG_HOME!\h C:\x`,
    'rm -rf $XDG_CONFIG_HOME/other',
    'tee $XDG_CONFIG_HOME/k.txt',
    'mv /tmp/a "$XDG_CONFIG_HOME/a"',
    'tar -xf /tmp/a.tar -C "$XDG_CONFIG_HOME/other"',
    String.raw`Set-Content $env:XDG_CONFIG_HOME\a.txt x`,
    // a copy out of it names it beside a writer, as for ~/.claude-board
    'cp "$XDG_CONFIG_HOME/a" /tmp/',
  ];
  const allowed = [
    'cat "$XDG_CONFIG_HOME/up/x"',
    'ls $XDG_CONFIG_HOME/up',
    'test -e "$XDG_CONFIG_HOME/other/a" && echo y',
    'ln -s ../x build/up',
    String.raw`mklink /D build\up ..\x`,
    'XDG_CONFIG_HOME=/tmp/x node --test test/a.test.ts',
    'export XDG_CONFIG_HOME=/tmp/x',
    'cp x.json "$XDG_CONFIG_HOMEX/a"',
  ];
  const wrong = (role: string) => [
    ...refused.filter((c) => evaluate({ tool: 'shell', command: c, role }).allow).map((c) => `must refuse: ${c}`),
    ...allowed.filter((c) => !evaluate({ tool: 'shell', command: c, role }).allow).map((c) => `must allow: ${c}`),
  ];
  for (const role of ['builder', 'reviewer', 'lead']) assert.deepEqual(wrong(role), [], role);
});

test('a long command about OpenCode config files is judged in time', () => {
  const climbs = [`rm ${'$XDG_CONFIG_HOME/a/'.repeat(10000)}x`, `rm $XDG_CONFIG_HOME${'/a'.repeat(100000)}`, `rm ${'${XDG_CONFIG_HOME%'.repeat(12000)}`, `rm ${'%XDG_CONFIG_HOME:'.repeat(12000)}`, `rm \${XDG_CONFIG_HOME:-${'x'.repeat(200000)}`, `rm \${XDG_CONFIG_HOME:-${'${a}'.repeat(50000)}`];
  for (const c of climbs) {
    const t = process.hrtime.bigint();
    evaluate({ tool: 'shell', command: c, role: 'builder' });
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 5000, c.slice(0, 60));
  }
  const xdg = [`rm ${'${XDG_CONFIG_HOME:-'.repeat(20000)}x`, `rm $XDG_CONFIG_HOME${'/'.repeat(100000)}x`, `rm $XDG_CONFIG_HOME${'/.'.repeat(60000)}x`, `cd \${XDG_CONFIG_HOME:-${'${'.repeat(60000)}`];
  for (const c of [...xdg, `cat ${'opencode/'.repeat(20000)}x`, `echo ${'tui.json '.repeat(20000)}`, `cd ${'$XDG_CONFIG_HOME/'.repeat(10000)}`, `echo x > ~/.config/opencode/${'./'.repeat(60000)}a`]) {
    const t = process.hrtime.bigint();
    evaluate({ tool: 'shell', command: c, role: 'builder' });
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 5000, c.slice(0, 60));
  }
});

// Review 68-M1: an indented patch header is a target too.
test('editTargets reads indented patch headers', () => {
  const p = '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n  *** Update File: /Users/me/.codex/hooks.json\n@@\n-a\n+b\n*** End Patch';
  assert.deepEqual(editTargets({ command: p }), ['src/a.ts', '/Users/me/.codex/hooks.json']);
  assert.match(String(codex('apply_patch', { command: p }, CODEX)), /fence/);
});

// #4551 (review 68-m1): git is judged in command position, so a read whose search text is "git" passes (these blocked
// after PR 68), while git as the command, under any launcher or spelling, keeps every write form fenced.
const shell = (command: string, role: string) => evaluate({ tool: 'shell', command, role }).allow;
test('the fence judges git as a command: a search for the word git is a read; git behind a launcher or spelled as a path still writes', () => {
  const reads = ['rg -n git opencode.json', 'grep git .codex/config.toml', 'node cli/cb.ts help git -- .codex', 'cb help git -- .codex',
    'rg "git" opencode.json', 'grep -rn git status opencode.json', 'nice git log -- opencode.json', 'git "diff" opencode.json'];
  const writes = ['/usr/bin/git add opencode.json', 'git.exe add opencode.json', '"C:/Program Files/Git/cmd/git.exe" add opencode.json',
    'bash -c "git add opencode.json"', 'bash -c "cd x; git add opencode.json"', "sh -c 'git add .codex/config.toml'", 'xargs git add < l opencode.json',
    String.raw`find . -name opencode.json -exec git add {} \;`, 'timeout 5 git add opencode.json', 'cmd /c git add opencode.json',
    'pwsh -Command git add opencode.json', 'pnpm exec git checkout -- opencode.json', 'sudo -u root git add opencode.json',
    'env -u X git add opencode.json', 'GIT_DIR=.git git add opencode.json', 'echo $(git add opencode.json)', '(git add opencode.json)',
    '{ git add opencode.json; }', 'if true; then git add opencode.json; fi', 'time git add opencode.json', '! git add opencode.json',
    'command git add opencode.json', 'nohup git add opencode.json', 'ssh h git add opencode.json', 'npx git add opencode.json',
    'sudo git $SUB opencode.json', 'rg -n "git add" opencode.json',
    // the review's fail-closed git forms
    'git -c alias.x=checkout x opencode.json', 'git -C . apply opencode.json', 'git stash push opencode.json', 'git restore opencode.json',
    'git config -f .codex/config.toml a.b c', 'git update-index opencode.json', 'git diff --output=/home/u/.codex/hooks.json',
    'git log --output x opencode.json', 'git -c core.pager="tee ~/.codex/hooks.json" log', 'git show HEAD:x > ~/.codex/hooks.json',
    'cd ~/.claude && git apply p.diff'];
  for (const role of ['builder', 'reviewer', 'lead']) {
    for (const c of reads) assert.equal(shell(c, role), true, `${role}: ${c}`);
    for (const c of writes) assert.equal(shell(c, role), false, `${role}: ${c}`);
  }
  // and through a shim
  assert.equal(codex('Bash', { command: 'rg -n git opencode.json' }, CODEX), true);
  assert.match(String(codex('Bash', { command: 'xargs git add < l opencode.json' }, CODEX)), /fence/);
});

// Review 68-m2: git forms that run a program are writers, however they read.
test('the fence reads git -c program keys, grep -O and program-running git variables as writes; harmless forms stay reads', () => {
  const writes = ['git -c diff.external=./x.sh diff -- opencode.json', 'git -c DIFF.EXTERNAL=./x.sh diff -- opencode.json',
    'git -c "diff.external=./x.sh" diff -- opencode.json', 'git --config-env=diff.external=X diff -- opencode.json',
    'git --config-env core.pager=P log -- opencode.json', 'git -c core.pager=./x.sh log -- opencode.json',
    'git -c core.fsmonitor=./x.sh status opencode.json', 'git -c core.hooksPath=./h status opencode.json',
    'git -c core.sshCommand=./x status opencode.json', 'git -c diff.x.textconv=./x.sh log -p -- opencode.json',
    'git -c include.path=/tmp/c log -- opencode.json', 'git --exec-path=./bin diff -- opencode.json',
    'git grep -O./x.sh foo -- .codex/hooks.json', 'git grep --open-files-in-pager=./x.sh foo -- .codex/hooks.json',
    'git grep -nO foo -- .codex/hooks.json', 'GIT_EXTERNAL_DIFF=./x.sh git diff -- opencode.json', 'GIT_PAGER=./x.sh git log -- opencode.json',
    'env GIT_EXTERNAL_DIFF=./x.sh git diff -- opencode.json', 'GIT_CONFIG_PARAMETERS=x git log -- opencode.json'];
  const reads = ['git -c core.quotepath=off status opencode.json', 'git diff -O.order -- opencode.json', 'GIT_PAGER=cat git log -- opencode.json',
    'git -c core.pager=cat log -- opencode.json', 'git -c core.pager="less -R" log -- opencode.json', 'git grep -n foo -- .codex/hooks.json'];
  for (const c of writes) assert.equal(shell(c, 'builder'), false, c);
  for (const c of reads) assert.equal(shell(c, 'builder'), true, c);
});

// Review 68-m3: a ... segment, bash's $USERPROFILE and an NTFS stream suffix name the fenced file too.
test('the fence folds a ... segment, reads bash $USERPROFILE as home, and drops an NTFS stream suffix', () => {
  const paths = ['~/.codex/.../hooks.json', String.raw`C:\Users\me\.codex\...\hooks.json`, 'C:/Users/me/.codex/hooks.json::$DATA',
    String.raw`C:\Users\me\.codex\hooks.json::$data`, '/home/u/.codex::$INDEX_ALLOCATION/hooks.json', '/home/u/.codex:$I30:$INDEX_ALLOCATION/config.toml'];
  for (const p of paths) {
    assert.ok(editFence(p), `editFence ${p}`);
    assert.match(String(codex('Write', { file_path: p, content: 'x' }, CODEX)), /fence/, `codex ${p}`);
  }
  for (const c of ['echo x > ~/.codex/.../hooks.json', 'echo x > $USERPROFILE/.gemini/settings.json', 'echo x > ${USERPROFILE}/.gemini/settings.json',
    'echo x > ${env:USERPROFILE}/.gemini/settings.json', "echo x > '~/.codex/hooks.json::$DATA'", 'echo x > ~/.codex/hooks.json::',
    'echo x > ~/.codex::$INDEX_ALLOCATION/hooks.json', 'cd ~/.codex::$INDEX_ALLOCATION && echo x > hooks.json']) {
    assert.equal(shell(c, 'builder'), false, c);
  }
  for (const p of ['notes/.../x.md', 'src/a::b.ts']) assert.equal(editFence(p), null, p);
  assert.equal(shell('echo ... > notes.txt', 'builder'), true);
});

// PR 77 review: I1, a command word the shell fills in is an unknown program, judged as git (main blocked these by its
// word match); I2, a backtick around a command hid the fence path (main and head); M1, a function or alias defined on
// the same line moved the writer into another segment.
test('the fence judges a shell-filled command word as git, sees paths inside backticks, and treats a same-line function or alias as a writer', () => {
  const writes = ['$GIT checkout -- opencode.json', '"$GIT" checkout -- opencode.json', '${GIT:-git} checkout -- opencode.json',
    'sudo $GIT checkout -- opencode.json', 'xargs $GIT add < l opencode.json', '$(which git) checkout -- opencode.json',
    '`which git` checkout -- opencode.json',
    'echo `cp x opencode.json`', 'echo `cp x ~/.codex/hooks.json`', 'echo `echo x > .claude/settings.json`', 'v=`cp x ~/.claude/settings.json`',
    'x=`git checkout -- opencode.json`',
    'f() { cp x "$1"; }; f .claude/settings.json', 'alias c=cp; c x .claude/settings.json', 'g() { git checkout -- "$@"; }; g opencode.json',
    'function f { cp x $args }; f opencode.json', 'Set-Alias c Copy-Item; c x opencode.json'];
  const reads = ['$GIT log -- opencode.json', 'echo $HOME opencode.json', '$x = Get-Content ~/.codex/config.toml',
    "$env:X = 'y'; cat opencode.json", 'x=$(cat opencode.json)', 'echo `date` opencode.json', 'rg -n "function opencode" src opencode.json'];
  for (const role of ['builder', 'reviewer', 'lead']) {
    for (const c of writes) assert.equal(shell(c, role), false, `${role}: ${c}`);
    for (const c of reads) assert.equal(shell(c, role), true, `${role}: ${c}`);
  }
});

// PR 77 re-review: a shell-filled word before a writing git subcommand is git in any position (no wrapper list to fall
// behind: main blocked these by its word match); a definition inside quoted text is not a definition; alias -- and hash -p
// define too.
test('the fence judges a shell-filled word before a writing git subcommand as git anywhere; quoted text defines nothing', () => {
  const writes = ['caffeinate $GIT checkout -- opencode.json', 'caffeinate -i $GIT checkout -- .claude/settings.json',
    'arch -arm64 $GIT checkout -- opencode.json', 'taskset 1 $GIT checkout -- opencode.json', 'chrt 1 $GIT checkout -- opencode.json',
    'firejail $GIT checkout -- opencode.json', 'proxychains $GIT checkout -- opencode.json', 'time -p $GIT checkout -- opencode.json',
    '. $GIT checkout -- opencode.json', 'caffeinate `which git` checkout -- opencode.json', 'alias -- c=cp; c x opencode.json',
    'hash -p /bin/cp c; c x opencode.json'];
  const reads = ['caffeinate $GIT log -- opencode.json', 'arch -arm64 $GIT diff opencode.json', 'echo $HOME opencode.json', '$PAGER opencode.json',
    '$x = Get-Content opencode.json', 'grep -E "a|function b" opencode.json', 'node -e "(function f(){})()" opencode.json'];
  for (const role of ['builder', 'reviewer', 'lead']) {
    for (const c of writes) assert.equal(shell(c, role), false, `${role}: ${c}`);
    for (const c of reads) assert.equal(shell(c, role), true, `${role}: ${c}`);
  }
});

// PR 77 round 3: after a shell-filled word, the next word that is not an option decides: any git command (or a filled
// one) is judged with the command-position rule, so merge-file, stage, a read's --output and $SUB write.
// #4795, B2's note: a quoted word that starts with a backtick substitution is a filled word in the git-name place too,
// as one that starts with $( ) is
test('the fence reads a quoted word that starts with a backtick substitution as a filled word', () => {
  const lines = (w: string) => [`${w} checkout -- opencode.json`, `caffeinate ${w} checkout -- opencode.json`, `echo ${w} "$S checkout" opencode.json`,
    `echo ${w} checkout -- opencode.json | sh`, `nice -n 5 ${w} restore .claude/settings.json`];
  for (const role of ['builder', 'reviewer', 'lead']) {
    for (const [dollar, tick] of [['"$(which git)"', '"`which git`"'], ['"$(echo gi)t"', '"`echo gi`t"']]) {
      for (const [i, c] of lines(tick).entries()) {
        assert.equal(shell(lines(dollar)[i], role), false, `${role}: ${lines(dollar)[i]}`);
        assert.equal(shell(c, role), false, `${role}: ${c}`);
      }
    }
    for (const c of ['"`which git`" log -- opencode.json', 'echo "`date`" opencode.json', 'grep "`cat pattern`" "$F" opencode.json', 'cat "`pwd`/opencode.json"'])
      assert.equal(shell(c, role), true, `${role}: ${c}`);
  }
});

// #4802: ; & | and a newline inside a substitution end no command, so they must not cut the filled git word off from the
// path it writes
test('the fence keeps a substitution whole across the separators inside it', () => {
  const words = ['"$(true; echo checkout)x"', '$(true; echo checkout)', '"`true; echo checkout`"', '`true; echo checkout`',
    '"$(true && echo checkout)"', '"$(false || echo checkout)"', '"$(echo checkou | cat)t"', '"$(true & echo checkout)"', '"$(true\necho checkout)x"',
    '"$(case a in a) echo checkout;; esac)x"', '"$(echo \')\'; echo checkout)x"', '"$(: $(true; true); echo checkout)"',
    '"$(echo case; echo checkout)x"', '"$(case a in (a) echo checkout;; esac)x"'];
  // a stray quote or a quoted $( earlier in the line miscounts one way of reading it, never both
  const before = ['', '# don\'t\n', 'true # don\'t\n', 'echo \'$(\'; ', 'echo "\\""; ', 'echo $\'a\\\'b\'; '];
  const reads = ['caffeinate $GIT log -- "$(true; echo opencode.json)"', 'echo "$(cp a b; cat opencode.json)"', 'x="$(git log --oneline | head -1)"; cat opencode.json',
    'cat "$(git rev-parse --show-toplevel || pwd)/opencode.json"', 'for f in $(ls; echo x); do cat $f; done; cat opencode.json',
    'echo "$(git status; git diff opencode.json)"', '# don\'t\ncat opencode.json; git add src/x.ts', 'echo "$(unclosed; git add a"; cat opencode.json'];
  for (const role of ['builder', 'reviewer', 'lead']) {
    for (const w of words) for (const pre of before) {
      const c = `${pre}caffeinate $GIT ${w} -- opencode.json`;
      assert.equal(shell(c, role), false, `${role}: ${JSON.stringify(c)}`);
    }
    for (const c of reads) assert.equal(shell(c, role), true, `${role}: ${JSON.stringify(c)}`);
  }
});

// PR 181 review: anything that fakes the closing paren (a ) in ${ }, in a heredoc body, a comment or a case label) must
// not end the substitution early, whether the command splitter cuts it or the path rule reads a slash in it
test('the fence is not told where a substitution ends by a ) that closes nothing', () => {
  const words = [
    '"$(echo ${X:-)}; echo checkou)t"', '"$(echo ${X#)}; echo checkout)x"', '$(echo ${X:-)}; echo checkout)', '"$(cat <<E\n)\nE\necho checkout)x"',
    '$(cat <<E\n)\nE\necho checkout)', '"$(echo checkout # )\n)x"', '$(echo a # )\necho checkout)', '$(echo \')\'; echo checkout)',
    '"$(echo checkout # )\n </dev/null)x"', '"$(case a in a) echo checkout </dev/null;; esac)x"', '"$(case a in a) echo checkout;; esac)x"',
    '"$(echo checkout </dev/null # ) /\n)x"', '"$(echo \')/\' >/dev/null; echo checkout)x"',
  ];
  // the same cut in the value of a git option, before the subcommand
  const lines = [...words.map((w) => `caffeinate $GIT ${w} -- opencode.json`), 'caffeinate $GIT -C "$(true; pwd)" checkout -- opencode.json',
    'caffeinate $GIT -C $(true; pwd) checkout -- opencode.json', 'caffeinate $GIT --git-dir "$(cd x && pwd)" checkout -- .claude/settings.json',
    // text glued before a bare substitution, an option with its value attached, and the whole line handed to a shell
    'caffeinate $GIT ""$(true; echo checkout) -- opencode.json', 'caffeinate $GIT check$(true; echo out) -- opencode.json',
    'caffeinate $GIT check`true; echo out` -- opencode.json', 'caffeinate $GIT ""`true; echo checkout` -- opencode.json',
    'caffeinate $GIT --git-dir=$(true; pwd)/.git checkout -- opencode.json', 'caffeinate $GIT --work-tree="$(true; pwd)" checkout -- opencode.json',
    'bash -c \'caffeinate $GIT "$(true; echo checkout)x" -- opencode.json\'', '$GIT "$(true; echo checkout)x" -- opencode.json',
    // a bare substitution as an option's value is skipped whole, so the subcommand after it is still read
    'caffeinate $GIT -C $(pwd) checkout -- opencode.json', 'caffeinate $GIT -C `pwd` checkout -- opencode.json', 'caffeinate $GIT --git-dir=$(pwd) checkout -- opencode.json'];
  const reads = ['echo $HOME "$(date)"; cat opencode.json', 'ls $HOME "$(dirname $0)"; cat opencode.json', 'cd "$(git rev-parse --show-toplevel)" && cat opencode.json',
    'git fetch -q && x=$(git fetch -q; git rev-parse HEAD) && cat opencode.json', 'x="$(git log -1; date)"; cat opencode.json',
    'caffeinate $GIT -C "$(pwd)" log -- opencode.json', 'diff $A "$(pwd)/$(date)" opencode.json', 'caffeinate $GIT -C $(pwd) log -- opencode.json',
    'caffeinate $GIT --git-dir=$(pwd)/.git diff opencode.json', 'caffeinate $GIT log `date` -- opencode.json'];
  for (const role of ['builder', 'reviewer', 'lead']) {
    for (const c of lines) assert.equal(shell(c, role), false, `${role}: ${JSON.stringify(c)}`);
    for (const c of reads) assert.equal(shell(c, role), true, `${role}: ${JSON.stringify(c)}`);
  }
});

// #4798: only a slash OUTSIDE every substitution and ${...} makes a filled word a path. One inside (a redirect, a
// ${v/a/b} replacement) says nothing about what the word comes out as
test('the fence does not read a slash inside a substitution as a path', () => {
  const hidden = ['"$(echo checkout </dev/null)x"', '"`echo checkout </dev/null`x"', '"$(echo checkou 2>/dev/null)t"', 'x"$(echo checkout </dev/null)"',
    '"$(echo $(echo checkout </dev/null))x"', '"${S/q/checkout}"', '"$(echo checkout \')\' </dev/null)x"', '"$( (echo checkout) </dev/null)x"',
    '"$(echo checkout </dev/null"'];
  const paths = ['"${A}/${B}"', '"$(pwd)/$(date)"', '"`pwd`/`date`"', '"$(pwd)\\opencode.json"', '"$(cat /tmp/dir)/x"',
    '"${HOME:-/root}/.codex"', '"$ROOT/$NAME"'];
  for (const role of ['builder', 'reviewer', 'lead']) {
    for (const w of hidden) {
      const c = `caffeinate $GIT ${w} -- opencode.json`;
      assert.equal(shell(c, role), false, `${role}: ${c}`);
    }
    for (const w of paths) {
      const c = `ls $HOME ${w} opencode.json`;
      assert.equal(shell(c, role), true, `${role}: ${c}`);
    }
  }
});

// #4795: after a git name held in a variable, a quoted word with a backtick substitution fills the subcommand place as
// one with $( ) does. Each shape is pinned in both spellings: the $( ) one blocked before, the backtick one did not
test('the fence reads a backtick substitution in a quoted subcommand place as it reads the $( ) one', () => {
  const places: [string, string][] = [['`echo checkout`', '$(echo checkout)'], ['`echo checkou`t', '$(echo checkou)t'], ['check`echo out`', 'check$(echo out)'],
    ['`echo che``echo ckout`', '$(echo che)$(echo ckout)'], ['`echo checkout`x', '$(echo checkout)x'], ['x`echo checkout`', 'x$(echo checkout)'],
    ['`echo checkoutx`', '$(echo checkoutx)'], ['`echo checkout x`', '$(echo checkout x)']];
  const before = ['caffeinate $GIT', 'arch -arm64 ${GIT}', 'time -p $GIT --no-pager', 'caffeinate $(which git)', 'caffeinate $GIT -C .'];
  for (const role of ['builder', 'reviewer', 'lead']) {
    for (const b of before) for (const [tick, dollar] of places) for (const place of [`"${dollar}"`, `"${tick}"`]) {
      const c = `${b} ${place} -- opencode.json`;
      assert.equal(shell(c, role), false, `${role}: ${c}`);
    }
    // a read stays a read, and a path beside a substitution is no subcommand, as with $( )
    for (const c of ['caffeinate $GIT log -- "`echo opencode.json`"', 'cat "`pwd`/opencode.json"', 'cat "$(pwd)/opencode.json"', 'cat $HOME/.codex/config.toml "`pwd`/x"',
      'echo "`date`" opencode.json']) assert.equal(shell(c, role), true, `${role}: ${c}`);
  }
});

test('the fence judges a filled word followed by any git command with the command-position rule', () => {
  const writes = ['caffeinate $GIT merge-file opencode.json a b', 'caffeinate $GIT diff --output=opencode.json',
    'caffeinate $GIT log --output=opencode.json', 'caffeinate $GIT show --output=opencode.json HEAD', 'caffeinate $GIT $SUB -- opencode.json',
    'caffeinate $GIT stage opencode.json', 'caffeinate $GIT -C . checkout -- opencode.json', 'caffeinate ${GIT:-git} checkout -- opencode.json',
    'caffeinate $(which git) checkout -- opencode.json'];
  const reads = ['caffeinate $GIT log -- opencode.json', 'caffeinate $GIT show HEAD:opencode.json', 'arch -arm64 $GIT diff opencode.json',
    '$PAGER opencode.json', 'echo $HOME opencode.json', 'echo $HOME is opencode.json', 'cat $HOME/.codex/config.toml', 'echo `date` opencode.json'];
  for (const role of ['builder', 'reviewer', 'lead']) {
    for (const c of writes) assert.equal(shell(c, role), false, `${role}: ${c}`);
    for (const c of reads) assert.equal(shell(c, role), true, `${role}: ${c}`);
  }
});

// PR 77 round 4: after a filled word, only a git command, a bare $VAR / ${VAR} / %VAR% or a ${...} / $(...) / backtick group
// fills the subcommand slot ($HOME/.codex/... is a path, not git); a quoted string that starts with $ is not a command line;
// git's options after a filled word are judged, not skipped; the git 2.53 command list; cmd's %VAR% is a filled word. echo
// of a filled word still counts: what echo prints may be run ($(echo $GIT checkout ...), | sh).
test('the fence reads two filled paths and quoted $( ) paths as reads; judges options after a filled word', () => {
  const writes = ['caffeinate $GIT -c alias.x=checkout x -- opencode.json', 'caffeinate $GIT --config-env=alias.x=V x -- opencode.json',
    'caffeinate $GIT --attr-source HEAD checkout -- opencode.json', 'arch -arm64 $GIT -c alias.x=checkout x -- .claude/settings.json',
    'time -p $GIT --attr-source HEAD restore .codex/config.toml', 'caffeinate $GIT --exec-path=/tmp/x foo opencode.json',
    'caffeinate $GIT credential-store --file=opencode.json store', 'caffeinate $GIT credential-store --file ~/.codex/config.toml store',
    'caffeinate $GIT subtree add --prefix=.opencode/plugins ../p main', 'caffeinate $GIT init-db --template=/tmp/t .codex',
    'caffeinate $G merge-recursive HEAD -- a b opencode.json', '%GIT% checkout -- opencode.json', 'caffeinate %GIT% checkout -- opencode.json',
    'cmd /c "%GIT% checkout -- opencode.json"', 'caffeinate $GIT $SUB -- opencode.json', 'bash -c "$G checkout -- opencode.json"',
    'bash -c "$(which git) checkout -- opencode.json"', 'echo $(caffeinate $GIT checkout -- opencode.json)',
    'echo $GIT checkout -- opencode.json | sh', '$(echo $GIT checkout -- opencode.json)', 'bash <(echo $GIT checkout -- opencode.json)',
    'sh -c "$(echo $GIT checkout -- opencode.json)"', 'caffeinate $(echo --name) cat $GIT checkout -- opencode.json'];
  const reads = [
    'ls $HOME/.codex $HOME/.gemini',
    'diff $HOME/.codex/config.toml $HOME/.codex/config.toml.bak',
    'cat $HOME/.codex/hooks.json $HOME/.agents/hooks.json',
    'head -3 $HOME/.claude/settings.json $PWD/.claude/settings.json',
    'grep -n $PATTERN $HOME/.codex/config.toml',
    'rg $PAT $ROOT/opencode.json',
    'Get-Content $HOME/.codex/config.toml, $HOME/.gemini/settings.json',
    'Compare-Object (Get-Content $env:USERPROFILE/.codex/config.toml) (Get-Content $env:TEMP/c.toml)',
    'jq -s . $HOME/.claude/settings.json $HOME/.claude/settings.local.json',
    'for f in $HOME/.codex/config.toml $HOME/.gemini/settings.json; do wc -l $f; done',
    'sha256sum $REPO/opencode.json $BACKUP/opencode.json',
    'cat "$(git rev-parse --show-toplevel)/.claude/settings.json"',
    'cat "$(git rev-parse --show-toplevel)/opencode.json"',
    'cat "$(pwd)/opencode.json"',
    'cat "$(pwd)"/opencode.json',
    'head -5 "$(dirname $0)/opencode.json"',
    'jq . "$(git rev-parse --show-toplevel)/.agents/hooks.json"',
    'diff opencode.json "$(git rev-parse --show-toplevel)/opencode.json"',
    'ls "$(git rev-parse --show-toplevel)/.codex"',
    'cat "$HOME/.codex/config.toml"',
    'cat "${HOME}/.claude/settings.json"',
    'cat "$(echo ~)/.codex/config.toml"',
    '$(git rev-parse --show-toplevel)/scripts/lint.sh opencode.json',
    'cat `git rev-parse --show-toplevel`/opencode.json',
    'cat "`git rev-parse --show-toplevel`/opencode.json"',
    'wc -c "$(git rev-parse --show-toplevel)"/opencode.json',
    'echo "$(date) checking opencode.json"',
    'echo "$(git log -1 --format=%h) opencode.json"',
    'echo "$USER reading .claude/settings.json"',
    'echo "files: $(ls .codex)"',
    'Get-Content "$(git rev-parse --show-toplevel)/opencode.json"',
    'Get-Content "$env:USERPROFILE\\.codex\\config.toml"',
    'Get-Content (Join-Path $HOME \'.codex/config.toml\')',
    'node -e "console.log(process.env.HOME)" opencode.json',
    'caffeinate $GIT -C . diff -- opencode.json', 'caffeinate $GIT ./opencode.json'];
  for (const role of ['builder', 'reviewer', 'lead']) {
    for (const c of writes) assert.equal(shell(c, role), false, `${role}: ${c}`);
    for (const c of reads) assert.equal(shell(c, role), true, `${role}: ${c}`);
  }
});

// PR 77 round 5: a partly filled subcommand after a filled word ($S$X, ch$X, ch${X}, check%X%) is filled (I2); an option
// outside git's global options ends the test, a program that never runs or prints its arguments (cat, grep, rg, diff,
// git itself in command position ...) runs no filled word when it is a real command word, and the test stops at a closing
// ) or backtick (I3).
test('the fence judges a partly filled subcommand as git; two variables or a variable after an option in a read pass', () => {
  const writes = [
    'caffeinate $GIT $S$X -- opencode.json',
    'caffeinate $GIT ch$X -- opencode.json',
    'caffeinate $G $S$X -- opencode.json',
    'bash -c "$G ch$X -- opencode.json"',
    'bash -c "$G $S$X -- opencode.json"',
    'caffeinate $G ch$X -- opencode.json',
    'caffeinate $G ch${X} -- opencode.json',
    'caffeinate $G che$(echo ck)out -- opencode.json',
    'caffeinate $G check%X% -- opencode.json',
    'caffeinate $(echo --name) cat $GIT checkout -- opencode.json',
    'cat $(caffeinate $GIT checkout -- opencode.json)',
    'echo $A $B checkout -- opencode.json | sh'];
  const reads = [
    'git diff $BASE $HEAD -- opencode.json',
    'git diff "$BASE" "$HEAD" -- .claude/settings.json',
    'git diff $BASE $HEAD --stat -- .codex/config.toml',
    'git log --oneline $FROM $TO -- opencode.json',
    'git diff ${BASE} ${HEAD} -- opencode.json',
    'git show $SHA $SHA2 -- opencode.json',
    'git -C $REPO diff $A $B -- opencode.json',
    'git log -n $N $REV -- opencode.json',
    'git blame -L $A,$B $REV -- opencode.json',
    'git log --format=%h $A $B -- opencode.json',
    'rg -n $PAT $DIR opencode.json',
    'rg -n -e $A -e $B opencode.json',
    'grep -n -e $A -e $B .claude/settings.json',
    'grep -n $A $FILE opencode.json',
    'cat $A $B opencode.json',
    'wc -l $F $G opencode.json',
    'Select-String -Path $HOME/.codex/config.toml -Pattern $P',
    'Get-Content $A, $B .claude/settings.json',
    'git diff $(git rev-parse $A) $(git rev-parse $B) -- opencode.json',
    'cat `echo $A` opencode.json',
    'cat "`echo $A`" opencode.json',
    'diff $(dirname $A) $(dirname $B)/opencode.json',
    'Get-Content -Path $HOME/.codex/config.toml -TotalCount $N',
    'Get-Content $env:USERPROFILE/.codex/config.toml -Tail $N',
    'grep -A $N -B $M hooks opencode.json',
    'cmp $A $B opencode.json',
    'stat -c %y $HOME/.claude/settings.json ${XDG_CONFIG_HOME:-$HOME/.config}/opencode/opencode.json'];
  for (const role of ['builder', 'reviewer', 'lead']) {
    for (const c of writes) assert.equal(shell(c, role), false, `${role}: ${c}`);
    for (const c of reads) assert.equal(shell(c, role), true, `${role}: ${c}`);
  }
});

// #5014: a redirect needs no space on either side, so a fenced name may stand right against it. Only asked of
// evaluate(), never run
const GLUED_TARGETS = ['.claude/settings.json', '.claude/settings.local.json', 'CLAUDE~1/settings.json', '.claude', '.c*/settings.json',
  '.claude-board/guard/core.mjs', '.codex/hooks.json', '.codex/config.toml', 'codex~1/config.toml', '.agents/hooks.json',
  'opencode.json', 'opencode.jsonc', '.opencode/plugins/x.js', '.pi/settings.json', '.pi/extensions/x.ts'];
const GLUED_FORMS: ((p: string) => string)[] = [
  (p) => `echo x>${p}`,
  (p) => `echo x>>${p}`,
  (p) => `echo x 1>${p}`,
  (p) => `echo x 2>>${p}`,
  (p) => `echo x&>${p}`,
  (p) => `echo x&>>${p}`,
  (p) => `echo x>|${p}`,
  (p) => `echo x >|${p}`,
  (p) => `echo x>!${p}`,
  (p) => `echo x>&${p}`,
  (p) => `echo x*>${p}`,
  (p) => `>${p}`,
  (p) => `(echo x)>${p}`,
  (p) => `echo x>${p};ls`,
  (p) => `echo x>${p}&&ls`,
  (p) => `cat<>${p}`,
  // an arrow is no arrow to a shell: the word ends in - and the redirect follows
  (p) => `echo x->${p}`,
  (p) => `echo x-2>${p}`,
  // and one glued on behind the name
  (p) => `echo x>${p}<in.txt`,
  (p) => `tee ${p}<in.txt`,
];

test('a redirect glued to a fenced name still writes it', () => {
  const passed: string[] = [];
  for (const target of GLUED_TARGETS) {
    for (const form of GLUED_FORMS) {
      const c = form(target);
      if (shell(c, 'builder')) passed.push(c);
    }
  }
  assert.deepEqual(passed.slice(0, 12), [], `${passed.length} of ${GLUED_TARGETS.length * GLUED_FORMS.length} allowed`);
});

// the git config write rule reads redirects the same way
test('a redirect glued to a git config file still writes it', () => {
  const passed: string[] = [];
  for (const target of ['.git/config', '.gitconfig', '.git/config.worktree']) {
    for (const form of GLUED_FORMS) {
      const c = form(target);
      if (shell(c, 'builder')) passed.push(c);
    }
  }
  assert.deepEqual(passed.slice(0, 12), [], `${passed.length} of ${3 * GLUED_FORMS.length} allowed`);
});

// PR 270 review: after a move into a fenced folder any redirect writes there, the arrow form too, whatever its target
test('after a cd into a fenced folder an arrow redirect is a write like any other', () => {
  for (const c of ['cd ~/.claude-board/guard && echo x->core.mjs', 'cd ~/.claude && echo x->settings.json', 'cd ~/.claude && echo x-2>settings.json',
    'cd .pi && echo x->settings.json', 'cd ~/.codex; echo x->>hooks.json']) {
    assert.equal(shell(c, 'builder'), false, `must refuse: ${c}`);
  }
  // a duplication and the null device write nothing there
  for (const c of ['cd ~/.claude && cat settings.json x->&2', 'cd ~/.claude && cat settings.json x->/dev/null', 'cd ~/.claude && cd ~/w && echo x->notes.txt']) {
    assert.equal(shell(c, 'builder'), true, `must allow: ${c}`);
  }
});

test('glued redirects elsewhere, input redirects that only read, and arrows in text pass', () => {
  for (const role of ['builder', 'lead']) {
    for (const c of [
      'cat<.claude/settings.json',
      'cat .claude/settings.json<in.txt',
      'grep -c hooks<.codex/config.toml',
      'cat<opencode.json>out.txt',
      'echo x>notes.txt',
      'echo x>.gitignore',
      'echo x>.claude/skills/x/SKILL.md',
      'echo x>.codexignore',
      'echo x>.pip.conf',
      'echo x>my-tool.json',
      'echo "a->b">notes.txt',
      'grep -rn "x->y" src',
      'grep -rn "->claude" docs',
      'rg "a => b" .claude/settings.json',
      'cat .claude/settings.json 2>/dev/null',
      'cat .codex/config.toml>/tmp/out.txt',
    ]) assert.equal(shell(c, role), true, `${role} must allow: ${c}`);
  }
});

// #5094: a redirect target is one shell word however it is quoted, so a blank or a separator inside it ends nothing.
// Only asked of evaluate(), never run
const WORD_TARGETS = ['.claude/settings.json', '.claude-board/guard/core.mjs', '.codex/hooks.json', 'opencode.json', '.pi/settings.json'];
const WORD_FORMS: ((p: string) => string)[] = [
  (p) => `echo x > "a b/../${p}"`,
  (p) => `echo x >> 'a b/../${p}'`,
  (p) => `echo x 2> "a b/../${p}"`,
  (p) => `echo x &> "a b/../${p}"`,
  (p) => `echo x >| "a b/../${p}"`,
  (p) => `echo x *> "a b/../${p}"`,
  (p) => `echo x>"a b/../${p}"`,
  (p) => `echo x > $'a b/../${p}'`,
  (p) => `echo x > "a;b/../${p}"`,
  (p) => `echo x > "a|b c/../${p}"`,
  (p) => `echo x > "a & b/../${p}"`,
  (p) => `echo x > "a (b) c/../${p}"`,
  (p) => `echo x > " a/../${p}"`,
  (p) => `echo x > a\\ b/../${p}`,
  (p) => `echo x > "a b"/../${p}`,
  (p) => `echo x > a" b"/../${p}`,
  (p) => `echo x > "a $y b/../${p}"`,
  (p) => `echo x > "a \\" b/../${p}"`,
  (p) => `echo x > "a\nb/../${p}"`,
  (p) => `echo x > "$(echo a b)/../${p}"`,
  // PowerShell: curly quotes, a doubled quote, its backtick escape
  (p) => `'x' > “a b/../${p}”`,
  (p) => `'x' > ‘a b/../${p}’`,
  (p) => `'x' > 'a '' b/../${p}'`,
  (p) => `'x' > "a \x60" b/../${p}"`,
  (p) => `'x' > a\x60 b/../${p}`,
  // a command held in a string
  (p) => `bash -c 'echo x > "a b/../${p}"'`,
  (p) => `bash -c "echo x > \\"a b/../${p}\\""`,
  (p) => `pwsh -c "'x' > 'a b/../${p}'"`,
  (p) => `pwsh -c "'x' > ""a b/../${p}"""`,
  (p) => `pwsh -c 'x > ''a b/../${p}'''`,
  (p) => `pwsh -c "'x' > \x60"a b/../${p}\x60""`,
  // quotes and a ) inside a substitution
  (p) => `echo x > "$(echo "a b")/../${p}"`,
  (p) => `echo x > "$(echo ")")/a b/../${p}"`,
  (p) => `echo x > $(echo ")" 'a b')/../${p}`,
  // PR 301 review: a quote put into a single-quoted command by closing it and opening it again
  (p) => `bash -c 'echo x > '\\''a b/../${p}'\\'''`,
  (p) => `sh -c 'echo x >'\\''a b/../${p}'\\'''`,
  (p) => `bash -lc 'echo x >> '"'"'a b/../${p}'"'"''`,
  (p) => `eval 'echo x > '\\''a b/../${p}'\\'''`,
  (p) => `bash -c 'cat '\\''in file'\\'' > '\\''a b/../${p}'\\'''`,
  (p) => `bash -c 'echo x > "it'\\''s b/../${p}"'`,
  (p) => `bash -c 'echo x > '$'\\'''a b/../${p}'$'\\''''`,
  (p) => `bash -c $'echo x > \\'a b/../${p}\\''`,
  // PR 301 review: a curly quote is a plain character to bash
  (p) => `echo x > 'a ’ b/../${p}'`,
  (p) => `echo x > "a ” b/../${p}"`,
  (p) => `echo x > 'a ‘ b/../${p}'`,
  (p) => `echo x > "a “ b/../${p}"`,
  // PR 301 re-review: a command quoted twice or three times over, where the inner command's quotes are escaped
  (p) => `bash -c 'sh -c "echo x > \\"a b/../${p}\\""'`,
  (p) => `bash -c 'eval "echo x > \\"a b/../${p}\\""'`,
  (p) => `sh -c 'bash -lc "echo x >> \\"a b/../${p}\\""'`,
  (p) => `eval 'eval "echo x > \\"a b/../${p}\\""'`,
  (p) => `bash -c 'sh -c "bash -c \\"echo x > \\\\\\"a b/../${p}\\\\\\"\\""'`,
  (p) => `eval 'sh -c "eval \\"echo x > \\\\\\"a b/../${p}\\\\\\"\\""'`,
  (p) => `bash -c "sh -c \\"echo x > \\\\\\"a b/../${p}\\\\\\"\\""`,
  (p) => `bash -c 'sh -c "echo x > \\"a b/../\\"${p}"'`,
  // the same in PowerShell: a backtick escape or a doubled quote inside the outer single quotes
  (p) => `pwsh -c 'pwsh -c "x > \x60"a b/../${p}\x60""'`,
  (p) => `pwsh -c 'pwsh -c "x > ""a b/../${p}"""'`,
  (p) => `pwsh -c 'iex "x > \x60"a b/../${p}\x60""'`,
  // single quotes quoted again: escaped for the double quotes around them, doubled in PowerShell, or three deep
  (p) => `bash -c "bash -c 'echo x > '\\\\''a b/../${p}'\\\\'''"`,
  (p) => `pwsh -c "pwsh -c 'x > ''a b/../${p}'''"`,
  (p) => `pwsh -c 'pwsh -c ''x > ''''a b/../${p}'''''''`,
  (p) => `sh -c 'bash -c '\\''bash -c '\\''\\'\\'''\\''echo x > "a b/../${p}"'\\''\\'\\'''\\'''\\'''\\'''`,
  (p) => `bash -c 'sh -c '\\''echo x > '\\''\\'\\'''\\''a b/../${p}'\\''\\'\\'''\\'''\\'''`,
  // after text the quote reader cannot follow
  (p) => `cat < in.txt; echo x > "a b/../${p}"`,
  (p) => `ls # don't\necho x > "a b/../${p}"`,
];

test('a quoted or escaped redirect target is judged as the whole word', () => {
  const passed: string[] = [];
  for (const target of WORD_TARGETS) {
    for (const form of WORD_FORMS) {
      const c = form(target);
      if (shell(c, 'builder')) passed.push(c);
    }
  }
  for (const c of ['echo x > ".claude/x y/../settings.json"', 'echo x > "C:\\Users\\All Users\\opencode\\opencode.json"',
    'echo x > "C:\\a b\\..\\Users\\someone\\.codex\\config.toml"']) if (shell(c, 'builder')) passed.push(c);
  assert.deepEqual(passed.slice(0, 40), [], `${passed.length} of ${WORD_TARGETS.length * WORD_FORMS.length + 3} allowed`);
});

test('a read with an arrow in quoted text, and a redirect to an ordinary quoted file, pass', () => {
  const blocked: string[] = [];
  for (const role of ['builder', 'lead']) {
    for (const c of [
      'grep -n "a > b" ".claude/settings.json"',
      'grep -rn "x -> y" ".codex/config.toml"',
      'grep -n \'a > b\' ".claude/settings.json" "docs/a b.md"',
      'jq \'.a > "x y"\' .claude/settings.json',
      'awk \'$1 > "b c" {print}\' .claude/settings.json',
      'cat .claude/settings.json > "my notes/out.txt"',
      'cat ".codex/config.toml" > "a b/out.txt"',
      'cat .claude/settings.json 2>"/tmp/x y.log"',
      'echo "see > the .claude folder"',
      'echo x > "a b/../.claude/skills/x/SKILL.md"',
      'sed -n \'/<a>"/p\' .claude/settings.json',
      'echo "<b>" "x" .claude/settings.json',
      'Get-Content .claude/settings.json | Where-Object { $_ -match \'>\' }',
      'grep -rn "f = () => \\"x\\"" .claude/settings.json',
      'echo \'it\'\\\'\'s > here\' > "notes/a b.txt"',
      'grep -n \'a ’ > b\' .claude/settings.json',
      'git commit -m "fix: x > \'a b/../.claude/settings.json\' is refused"',
    ]) if (!shell(c, role)) blocked.push(`${role}: ${c}`);
  }
  assert.deepEqual(blocked, []);
});

// #5097: the git config write rule reads a quoted or escaped target as the whole word too
test('a quoted or escaped redirect target that names a git config file is judged as the whole word', () => {
  const targets = ['.git/config', '.gitconfig', '.git/config.worktree', '.git/worktrees/w/config', '.config/git/config'];
  const passed: string[] = [];
  for (const target of targets) {
    for (const form of WORD_FORMS) {
      const c = form(target);
      if (shell(c, 'builder')) passed.push(c);
    }
  }
  const more = ['echo x > "a;b/../.git/config"', 'echo x > ".git/x y/../config"', 'echo x > ".git/con""fig"', 'echo x > "a b/../.git/c\\onfig"', 'echo x >> "C:\\Users\\some one\\.gitconfig"',
    'printf x > "$HOME/a b/../.gitconfig"'];
  for (const role of ['builder', 'lead']) for (const c of more) if (shell(c, role)) passed.push(`${role}: ${c}`);
  assert.deepEqual(passed.slice(0, 40), [], `${passed.length} of ${targets.length * WORD_FORMS.length + 2 * more.length} allowed`);
});

test('a read of a git config file with an arrow in quoted text, and a redirect elsewhere, pass', () => {
  const blocked: string[] = [];
  for (const c of ['cat .git/config > "my notes/out.txt"', 'grep -n "a > b" ".git/config"', 'grep -rn "x -> y" .gitconfig', 'echo x > "a b/../.git/info/exclude"', 'echo x > "a b/config"',
    'echo x > "notes/git config.md"', 'echo "see > the .git folder, then config"', 'git config --get user.name > "a b/n.txt"', 'cat ".git/config" 2>"/tmp/x y.log"',
    'git commit -m "x > \'a b/../.git/config\' is refused"', 'cb log 1 "echo x > \'a b/../.git/config\'"']) if (!shell(c, 'builder')) blocked.push(c);
  assert.deepEqual(blocked, []);
});

test('long runs of redirects and quotes are judged in time', () => {
  const n = 40000;
  for (const c of [`echo ${'>"config '.repeat(n)} x`, `echo ${'> "a'.repeat(n)} config`, `echo > "${'config '.repeat(n)}"`, `bash -c '${'>\\"config'.repeat(n)}`,`echo ${'>"'.repeat(n)} .codex`, `echo ${'> "a'.repeat(n)} .codex`, `echo ${'>">'.repeat(n)} .codex`,
    `echo ${'>$('.repeat(n)} .codex`, `echo > "${'a '.repeat(n)}" .codex`, `echo ${'>\'a>"'.repeat(n)} .codex`, `echo ${'> a\\ '.repeat(n)} .codex`,
    `echo ${'x > "a b" '.repeat(n)}.codex`, `echo < ${'>"x>\\"'.repeat(n)} .codex`, `echo ${'>\x60'.repeat(n)} .codex`, `echo ${'>"$('.repeat(n)} .codex`, `echo ${'>$("'.repeat(n)} .codex`,
    `echo > "$(${'"'.repeat(n * 4)} .codex`, `pwsh -c "${'> ""'.repeat(n)} .codex`, `bash -c '${">'\\''".repeat(n)} .codex`, `${"\\'".repeat(n * 4)} > x .codex`, `bash -c '${'>\'"\'"\''.repeat(n)} .codex`,
    `echo > ${'\\'.repeat(n * 8)} .codex`, `${'\\'.repeat(n * 8)}" > x .codex`, `bash -c '${'>\\"'.repeat(n)} .codex`, `bash -c '${'>""'.repeat(n)} .codex`, `echo > ${'"'.repeat(n * 8)} .codex`]) {
    const t = process.hrtime.bigint();
    shell(c, 'builder');
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 5000, c.slice(0, 40));
  }
});

test('a long run of redirects is judged in time', () => {
  for (const c of [`echo x${'>'.repeat(100000)}.codex`, `echo ${'x>.codex '.repeat(20000)}`, `echo x${'->'.repeat(50000)}.claude`, `tee .claude${'<'.repeat(100000)}`]) {
    const t = process.hrtime.bigint();
    shell(c, 'builder');
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 5000, c.slice(0, 40));
  }
});

// #5056 and #5050: find's delete action, cmd's rd and cmd switches written against the command (rd/s/q) delete like rm
const HELD = ['.codex', '.claude', '~/.claude-board', '~/.claude-board/guard', '.pi', '~/.config/opencode', '~/.gemini', 'opencode.json', '.claude/settings.json'];
test('every delete form is judged on a fenced path: find -delete, rd, and glued cmd switches', () => {
  const forms: ((p: string) => string)[] = [
    (p) => `find ${p} -delete`, (p) => `find ${p} -type f -delete`, (p) => `find ${p} -name "*.mjs" -delete`, (p) => `/usr/bin/find ${p} -delete`,
    (p) => `gfind ${p} -delete`, (p) => `sudo find ${p} -delete`, (p) => `bash -c "find ${p} -delete"`, (p) => `find ${p} \\( -name a -o -name b \\) -delete`,
    (p) => `find ${p} -exec true \\; -delete`, (p) => `find ${p} -exec true ';' -delete`, (p) => `find ${p} -ok true ";" -delete`, (p) => `find build ${p} -delete`,
    (p) => `rd /s /q ${p}`, (p) => `RD /S /Q ${p}`, (p) => `rd ${p}`, (p) => `rd -Recurse -Force ${p}`, (p) => `cmd /c rd /s /q ${p}`, (p) => `& rd ${p}`,
    (p) => `rd/s/q ${p}`, (p) => `rmdir/s/q ${p}`, (p) => `cmd /c rmdir/q/s ${p}`, (p) => `del/q ${p}`, (p) => `erase/f/q ${p}`, (p) => `del/a:h ${p}`,
    // PR 294 review: rd counts where it is the command, however it is reached, not as an argument
    (p) => `Get-Item x | ForEach-Object { rd ${p} }`, (p) => `(rd ${p})`, (p) => `sudo rd ${p}`, (p) => `echo y && rd ${p}`, (p) => `echo y | rd ${p}`, (p) => `pwsh -c "rd -r ${p}"`,
    (p) => `cmd /c "rd ${p}"`, (p) => `cmd /k rd ${p}`, (p) => `if exist x rd /s /q ${p}`, (p) => `x=$(rd ${p})`, (p) => `if ($x) { y } else { RD ${p} }`, (p) => `x | xargs rd ${p}`,
    // PR 294 re-review: as rmdir is, after = or a quote, and wherever it takes a PowerShell switch
    (p) => `iex "rd -Recurse -Force ${p}"`, (p) => `$null = rd -r -fo ${p}`, (p) => `iex 'rd ${p}'`, (p) => `Invoke-Expression -Command "rd ${p}"`, (p) => `iex " rd '${p}'"`,
    (p) => `$x = rd ${p}`, (p) => `$x=rd "${p}"`, (p) => `$env:X += rd ${p}`, (p) => `. rd ${p}`, (p) => `return rd -fo ${p}`, (p) => `x -then rd -LiteralPath ${p}`,
    (p) => `y z rd -Path ${p}`, (p) => `y z rd -rec ${p}`, (p) => `y z rd -Confirm:$false ${p}`, (p) => `y z RD -ea 0 ${p}`,
    // third pass: the name in quotes, straight or curly, after PowerShell's call or dot operator
    (p) => `& "rd" -r -fo ${p}`, (p) => `& 'rd' -Recurse -Force ${p}`, (p) => `&"rd" -r ${p}`, (p) => `. 'rd' -r ${p}`, (p) => `."rd" -r ${p}`, (p) => `& “rd” -r -fo ${p}`, (p) => `&‘rd’ ${p}`,
    (p) => `. “rd” ${p}`, (p) => `& "rd" ${p}`, (p) => `(& 'rd' ${p})`, (p) => `if ($x) { . 'rd' ${p} }`, (p) => `pwsh -c ". 'rd' -r ${p}"`, (p) => `pwsh -c "& 'rd' ${p}"`, (p) => `$x = . "rd" -r ${p}`,
  ];
  const inside = ['cd ~/.claude && find . -delete', 'cd ~/.claude && find -delete', 'cd ~/.claude && find . -exec true \\; -delete', 'cd .codex && rd /s /q x', 'cd ~/.claude-board/guard; rd/s/q x',
    // the second reading never replaces the first: a path ending in a backslash still ends its own command
    'echo find -exec; cd .codex\\; Set-Content a.txt x'];
  const allowed = [
    'find .codex -name "*.toml"', 'find ~/.claude-board -type f', 'find .claude -newer a.txt -print', 'find . -name "*.tmp" -delete', 'find build -delete',
    'grep -rn -- "-delete" .codex/config.toml', 'cat docs/3rd.md .codex/config.toml', 'cat .codex/rd.md', 'rd /s /q build', 'rd/s/q dist', 'del/q out.txt',
    'grep -n rd .codex/config.toml', 'grep -rn "rd" .claude/settings.json', 'ls .codex rd', 'echo rd .codex',
    'grep -n "rd " .codex/config.toml', 'grep -n \'rd\' .claude/settings.json', 'grep -rn "x=rd" .codex/config.toml', 'FOO=rd cat .codex/config.toml', 'rg "rd |x" .codex/config.toml',
    'ls rd-notes .codex', 'grep -rn "\'rd\'" .codex/config.toml', 'grep -n \'"rd"\' .claude/settings.json', 'echo "rd" .codex',
    'cd build && find . -delete', 'find .codex -name "*.toml" -exec cat {} \\; > /tmp/out.txt', 'find build -exec true \\; -delete', 'find .codex -exec cat {} \\; ; rm out.txt',
  ];
  const wrong = (role: string) => [
    ...[...HELD.flatMap((p) => forms.map((f) => f(p))), ...inside].filter((c) => shell(c, role)).map((c) => `must refuse: ${c}`),
    ...allowed.filter((c) => !shell(c, role)).map((c) => `must allow: ${c}`),
  ];
  for (const role of ['builder', 'reviewer', 'lead']) assert.deepEqual(wrong(role), [], role);
});

// #5074: find also writes with its own actions
test('every find action that writes a file is judged on a fenced path', () => {
  const files = ['.claude/settings.json', '~/.claude/settings.json', 'opencode.json', '.codex/hooks.json', '~/.claude-board/guard/core.mjs'];
  const forms: ((f: string) => string)[] = [
    (f) => `find . -fprint ${f}`, (f) => `find . -fprint0 ${f}`, (f) => `find . -fprintf ${f} '%p'`, (f) => `find . -fls ${f}`,
    (f) => `find . -name x -fprint "${f}"`, (f) => `gfind . -FLS ${f}`, (f) => String.raw`find . -exec true \; -fprintf ${f} x`, (f) => `find . -ok true ';' -fprint ${f}`,
  ];
  const refused = [
    ...files.flatMap((f) => forms.map((w) => w(f))),
    'cd ~/.claude && find . -fprint settings.json', 'cd .codex && find /tmp -fls hooks.json',
    // a search of a fenced folder that writes its list elsewhere names it too
    'find .codex -fprint /tmp/list.txt',
    // the folder a 2.x seat's XDG_CONFIG_HOME names is fenced whole (#5004): the new delete forms reach it too
    'find "$XDG_CONFIG_HOME" -delete', 'find "$XDG_CONFIG_HOME/other" -fprint /tmp/list.txt', 'rd /s /q %XDG_CONFIG_HOME%', 'rd/s/q "%XDG_CONFIG_HOME%\\other"',
  ];
  const allowed = [
    'find . -fprint /tmp/list.txt', 'find . -fprintf out.txt "%p"', 'find .codex -print', 'find .codex -printf "%p"', 'find ~/.claude-board -ls', 'grep -n fprint .codex/config.toml',
    'find .codex -name "*.toml" -print0',
  ];
  for (const role of ['builder', 'reviewer', 'lead']) {
    assert.deepEqual([...refused.filter((c) => evaluate({ tool: 'shell', command: c, role }).allow).map((c) => `must refuse: ${c}`),
      ...allowed.filter((c) => !evaluate({ tool: 'shell', command: c, role }).allow).map((c) => `must allow: ${c}`)], [], role);
  }
});

// #5081: the other removers, linkers, drive aliases and .NET calls, a writer named by its program's path, and a redirect
// whose target holds a space or a substitution
const ALL_ROLES = ['builder', 'reviewer', 'lead'];
const wrongRows = (refused: string[], allowed: string[]) => (role: string) => [
  ...refused.filter((c) => evaluate({ tool: 'shell', command: c, role }).allow).map((c) => `must refuse: ${c}`),
  ...allowed.filter((c) => !evaluate({ tool: 'shell', command: c, role }).allow).map((c) => `must allow: ${c}`),
];
const GUARD_FILE = '~/.claude-board/guard/core.mjs';
test('every remover and linker is judged on a fenced path', () => {
  const files = [GUARD_FILE, '.codex/hooks.json', 'opencode.json', '"$XDG_CONFIG_HOME/x"'];
  const forms: ((f: string) => string)[] = [
    (f) => `unlink ${f}`, (f) => `shred -u ${f}`, (f) => `srm ${f}`, (f) => `rimraf ${f}`, (f) => `npx rimraf ${f}`, (f) => `trash ${f}`, (f) => `trash-put ${f}`, (f) => `gio trash ${f}`,
    (f) => `Clear-Item ${f}`, (f) => `cli ${f}`, (f) => `link ${f} /tmp/g`, (f) => `junction /tmp/j ${f}`, (f) => `junction64.exe /tmp/j ${f}`,
    // GNU coreutils as a Mac has them
    (f) => `grm -rf ${f}`, (f) => `grmdir ${f}`, (f) => `gunlink ${f}`, (f) => `gshred -u ${f}`, (f) => `gln -s ${f} /tmp/l`, (f) => `gmv ${f} /tmp/x`, (f) => `gcp x ${f}`,
    // a writer named by its program's path, with .exe, or with bash's backslash
    (f) => `/bin/rm ${f}`, (f) => `/usr/bin/unlink ${f}`, (f) => `/usr/bin/ln -s ${f} /tmp/l`, (f) => `/opt/homebrew/bin/grm ${f}`, (f) => `rm.exe ${f}`, (f) => String.raw`\rm ${f}`,
    (f) => String.raw`"C:\Program Files\Git\usr\bin\rm.exe" ${f}`, (f) => String.raw`C:\Windows\System32\icacls.exe ${f} /grant x`, (f) => `node_modules/.bin/rimraf ${f}`,
    // fsutil, unless it only asks
    (f) => `fsutil hardlink create g ${f}`, (f) => `fsutil.exe reparsepoint delete ${f}`, (f) => `fsutil file seteof ${f} 0`, (f) => String.raw`C:\Windows\System32\fsutil.exe hardlink create ${f} x`, (f) => `fsutil "hardlink" "create" g ${f}`,
    // another name for the folder: a drive or a mount
    (f) => `subst Q: ${f}`, (f) => `New-PSDrive -Name Q -PSProvider FileSystem -Root ${f}`, (f) => `ndr Q FileSystem ${f}`, (f) => `mount --bind ${f} /tmp/m`, (f) => `net use Q: ${f}`,
    (f) => `net.exe use Q: ${f}`, (f) => `New-SmbMapping -LocalPath Q: -RemotePath ${f}`,
    // .NET from PowerShell
    (f) => `[IO.File]::Delete("${f.replace(/"/g, '')}")`, (f) => `[System.IO.File]::CreateSymbolicLink("l", "${f.replace(/"/g, '')}")`, (f) => `[IO.Directory]::CreateSymbolicLink("l", "${f.replace(/"/g, '')}")`,
    (f) => `[IO.File]::CreateHardLink("l", "${f.replace(/"/g, '')}")`, (f) => `[IO.File]::Replace("a", "${f.replace(/"/g, '')}", $null)`, (f) => `[IO.File]::OpenWrite("${f.replace(/"/g, '')}")`,
    (f) => `[IO.File]::Create("${f.replace(/"/g, '')}")`, (f) => `[IO.StreamWriter]::new("${f.replace(/"/g, '')}")`, (f) => `(Get-Item ${f}).Delete()`, (f) => `(Get-Item ${f}).MoveTo("x")`,
    // interpreters (code with a ; in it is split there and not judged: its own card)
    (f) => `python3 -c "__import__('os').symlink('x', '${f.replace(/"/g, '')}')"`, (f) => `python3 -c "__import__('os').link('${f.replace(/"/g, '')}', 'l')"`,
    (f) => `python3 -c "__import__('shutil').rmtree('${f.replace(/"/g, '')}')"`, (f) => `python3 -c "Path('l').hardlink_to('${f.replace(/"/g, '')}')"`,
    (f) => `node -e "require('fs').symlinkSync('${f.replace(/"/g, '')}', 'l')"`, (f) => `node -e "require('fs').linkSync('${f.replace(/"/g, '')}', 'l')"`,
    (f) => `node -e "require('fs').promises.rm('${f.replace(/"/g, '')}')"`, (f) => `node -e "require('fs').cpSync('a', '${f.replace(/"/g, '')}')"`,
    (f) => `/usr/bin/python3 -c "__import__('os').remove('${f.replace(/"/g, '')}')"`,
    // the everyday words where they are the command
    (f) => `sudo link ${f} /tmp/g`, (f) => `/bin/link ${f} /tmp/g`, (f) => `/usr/bin/mount --bind ${f} /tmp/m`, (f) => `Get-Item x | ForEach-Object { cli ${f} }`,
  ];
  const refused = [
    ...files.flatMap((f) => forms.map((w) => w(f))),
    'node_modules/.bin/prettier --write opencode.json',
    'cd ~/.claude-board && /bin/rm -rf guard', 'cd ~/.claude-board && unlink guard/core.mjs',
  ];
  const allowed = [
    `cat ${GUARD_FILE}`, `ls -la ${GUARD_FILE}`, 'ls ~/.claude-board/bin', 'cat ~/.claude/touch', 'unlink /tmp/x', 'link a b', 'grep -rn trash src',
    'fsutil reparsepoint query ~/.claude-board/guard', `fsutil hardlink list ${GUARD_FILE}`, `fsutil file queryfileid ${GUARD_FILE}`,
    `[IO.File]::ReadAllText("${GUARD_FILE}")`, `[IO.File]::OpenRead("${GUARD_FILE}")`, `[IO.File]::Exists("${GUARD_FILE}")`,
    `python3 -c "import os; print(os.path.islink('${GUARD_FILE}'))"`, `python3 -c "print(Path('${GUARD_FILE}').is_symlink())"`, `node -e "console.log(require('fs').readlinkSync('.codex'))"`,
    '/usr/bin/cat .codex/config.toml', 'cat .codex/profile.settings',
    String.raw`grep -rn "\.claude-board" cli`, 'grep -n link .claude/settings.json', 'grep -n mount .codex/config.toml', 'ls .codex cli',
  ];
  for (const role of ALL_ROLES) assert.deepEqual(wrongRows(refused, allowed)(role), [], role);
});

test('a redirect into a fenced path is judged by its whole target, spaces and substitutions included', () => {
  const refused = [
    'echo x > "$(printenv HOME)/.claude-board/guard/core.mjs"', 'echo x >> "$(printenv HOME)/.claude-board/guard/core.mjs"', 'echo x > $(printenv HOME)/.claude-board/x',
    'echo x > "$(echo $HOME)"/.claude-board/x', 'echo x >`printenv HOME`/.claude-board/x', 'echo x > "$HOME/a b/../.claude-board/x"', "echo x > '/home/a b/.codex/hooks.json'",
    'echo x > "$(dirname "$HOME")/u/.claude-board/x"', 'echo x > $(cygpath -u "$USERPROFILE")/.claude-board/x', 'echo x 2> "/home/a b/.claude/settings.json"', 'echo x->"$(printenv HOME)/.claude-board/x"',
  ];
  const allowed = [
    'echo x > "/tmp/a b/c.txt"', 'echo x > "$(pwd)/out.txt"', 'echo "=>" ".claude-board"', 'cat "$(printenv HOME)/.claude-board/x"', 'cat "/home/a b/.codex/hooks.json" > /tmp/copy.txt',
    'echo ".codex is the folder" > "/tmp/a b.md"',
  ];
  for (const role of ALL_ROLES) assert.deepEqual(wrongRows(refused, allowed)(role), [], role);
});

// #5085: a writer or remover behind any folder is still that program. Only a segment that plainly reads may name such a
// path as data
test('a writer named behind any folder or a backslash is judged, and a plain read of such a path passes', () => {
  const targets = ['~/.claude-board', GUARD_FILE, '.codex/hooks.json'];
  const forms: ((f: string) => string)[] = [
    (f) => `/bin/rm -rf ${f}`, (f) => String.raw`\rm -rf ${f}`, (f) => `find ${f} -exec /bin/rm -f {} +`, (f) => `find build -exec /opt/x/rm ${f} +`,
    (f) => `./rm -rf ${f}`, (f) => `~/tools/rm ${f}`, (f) => `/usr/local/Cellar/coreutils/9/libexec/gnubin/rm ${f}`, (f) => String.raw`C:\tools\rm.exe ${f}`,
    (f) => String.raw`& "C:\x y\tools\rm.exe" ${f}`, (f) => `sudo /opt/x/rm ${f}`, (f) => `nice /opt/x/mv ${f} /tmp/x`, (f) => `echo y | xargs /opt/x/unlink ${f}`,
    (f) => `bash -c "/opt/x/rm ${f}"`, (f) => `/opt/x/cp x ${f}`, (f) => `./ln -s ${f} /tmp/l`, (f) => `~/tools/link ${f} /tmp/l`,
    // a reading command that runs something else is not a plain read
    (f) => `ls $(/opt/x/rm ${f})`, (f) => `cat <(/opt/x/rm ${f})`, (f) => `cat x; /opt/x/rm ${f}`, (f) => `grep x \`/opt/x/rm ${f}\``, (f) => `X=1 /opt/x/rm ${f}`,
    (f) => `rg --pre /opt/x/rm x ${f}`,
  ];
  const allowed = [
    'cat ~/.claude/touch', 'cat ~/.claude-board/x/move', 'ls -la ~/.claude-board/bin/rm', 'grep -rn x ~/.claude-board/tools/install', 'head -5 .pi/tools/copy',
    String.raw`Get-Content .pi\scripts\copy`, String.raw`type .pi\x\del`, '(cat docs/code .codex/config.toml)', 'stat .pi/x/patch', 'wc -l ~/.claude-board/x/mv', 'Test-Path ~/.claude-board/bin/ln',
    String.raw`cd C:\work\move && cat .codex/config.toml`,
  ];
  for (const role of ALL_ROLES) assert.deepEqual(wrongRows(targets.flatMap((f) => forms.map((w) => w(f))), allowed)(role), [], role);
});

// #5087: the other cmdlets and programs that write a file
test('every other writer is judged on a fenced path', () => {
  const targets = [GUARD_FILE, '.codex/hooks.json', 'opencode.json'];
  const forms: ((f: string) => string)[] = [
    (f) => `Tee-Object -FilePath ${f}`, (f) => `Get-Date | tee-object ${f}`, (f) => `irm https://example.com/x -OutFile ${f}`, (f) => `Invoke-RestMethod https://example.com/x -outf:${f}`,
    (f) => `Invoke-Sqlcmd -Query x -OutputFile ${f}`, (f) => `Export-Csv -Path ${f}`, (f) => `Get-Date | Export-Clixml ${f}`, (f) => `Get-Date | epcsv ${f}`, (f) => `Start-Transcript -Path ${f}`,
    (f) => `Set-Item ${f} x`, (f) => `si ${f} x`, (f) => `Set-ItemProperty ${f} IsReadOnly $false`, (f) => `sp ${f} IsReadOnly $false`, (f) => `New-ItemProperty ${f} -Name a`,
    (f) => `Remove-ItemProperty ${f} -Name a`, (f) => `rp ${f} a`, (f) => `Set-Acl ${f} $a`, (f) => `Compress-Archive x ${f}`,
    (f) => `sort -o ${f} x`, (f) => `sort -uo ${f} x`, (f) => `sort x --output=${f}`, (f) => `sort x /o ${f}`, (f) => `/usr/bin/sort -o ${f} x`, (f) => `gsort -o ${f} x`,
    (f) => `split x ${f}`, (f) => `sudo split x ${f}`, (f) => `ditto /tmp/x ${f}`, (f) => `scp h:/x ${f}`, (f) => `cpio -p ${f}`, (f) => `gio remove ${f}`, (f) => `gio copy x ${f}`,
  ];
  const allowed = [
    `sort ${GUARD_FILE}`, 'sort -k2 -u .codex/hooks.json', 'sort --check .codex/hooks.json', 'cat opencode.json | sort', 'grep -n split .claude/settings.json', 'grep -n si .codex/config.toml',
    'grep -n sp .codex/config.toml', 'grep -n "export " .codex/config.toml', 'grep -n outfile .codex/config.toml', `gio info ${GUARD_FILE}`, `gio cat ${GUARD_FILE}`,
    `Get-ItemProperty ${GUARD_FILE}`, `Get-Acl ${GUARD_FILE}`,
  ];
  for (const role of ALL_ROLES) assert.deepEqual(wrongRows(targets.flatMap((f) => forms.map((w) => w(f))), allowed)(role), [], role);
});

// PR 300 review: wrappers before an everyday word, brackets after a reading program, indirect .NET names, sort's
// shortened output options
test('an everyday word behind a program that runs it, brackets after a reader, indirect .NET calls and sort prefixes are judged', () => {
  const targets = [GUARD_FILE, '.codex/hooks.json'];
  const tick = '\x60';
  const forms: ((f: string) => string)[] = [
    (f) => `env link ${f} /tmp/g`, (f) => `command link ${f} /tmp/g`, (f) => `exec link ${f} /tmp/g`, (f) => `nohup link ${f} /tmp/g`, (f) => `nice -n 5 link ${f} /tmp/g`,
    (f) => `time link ${f} /tmp/g`, (f) => `X=1 link ${f} /tmp/g`, (f) => `A="x y" B=2 link ${f} /tmp/g`, (f) => `echo y | xargs link ${f}`, (f) => `/usr/bin/env link ${f} /tmp/g`,
    (f) => `timeout 5 mount x ${f}`, (f) => `sudo -u root link ${f} /tmp/g`, (f) => `env -i split x ${f}`, (f) => `X=$(date) link ${f} /tmp/g`, (f) => `if true; then link ${f} /tmp/g; fi`,
    (f) => `find build -exec link ${f} {} +`, (f) => `bash -c "link ${f} /tmp/g"`, (f) => `cmd /c link ${f} x`, (f) => `iex "link ${f} /tmp/g"`, (f) => `2>/dev/null link ${f} /tmp/g`,
    (f) => `$null = si ${f} x`, (f) => `"link" ${f} /tmp/g`, (f) => `echo "$(link ${f} /tmp/g)"`, (f) => `! link ${f} /tmp/g`,
    (f) => `$x.y::Delete('${f}')`, (f) => `[IO.File] ::Delete('${f}')`,
    // a quoted separator does not make what follows the string a read
    (f) => `grep -E "a|b" x (/bin/rm ${f})`, (f) => `cat "a;" ; /bin/rm ${f}`, (f) => `echo "a|grep unlink" ; unlink ${f}`, (f) => `echo "a|cat b" | tee-object ${f}`,
    (f) => `x \\; cat /bin/rm ${f}`, (f) => `less +!link ${f} /tmp/g`,
    // a bracket or brace runs a command inside a reading one (PowerShell), and rg and less run programs themselves
    (f) => `cat (/bin/rm -rf ${f})`, (f) => `ls @(/bin/rm -rf ${f})`, (f) => String.raw`Get-Content (C:\PROGRA~1\Git\usr\bin\rm.exe -rf ${f})`, (f) => `cat x { /bin/rm ${f} }`,
    (f) => `grep x (unlink ${f})`, (f) => `less +!/bin/rm ${f}`, (f) => `rg --pre=/opt/x/rm x ${f}`, (f) => `rg "--pre" /opt/x/rm x ${f}`, (f) => `rg --hostname-bin /opt/x/rm x ${f}`,
    (f) => `GIT_EXTERNAL_DIFF=/bin/rm git diff ${f}`, (f) => `cat x | /bin/rm ${f}`, (f) => `grep x y; unlink ${f}`, (f) => `grep -n x <(unlink ${f})`,
    // a segment that starts inside a quoted string only looks like a read
    (f) => `echo "x; cat " (/bin/rm -rf ${f}) "`, (f) => `echo 'x; cat ' (/bin/rm -rf ${f}) '`, (f) => `echo "x; cat " (/bin/rm -rf ${f})`,
    (f) => `echo "a\\"; cat " (/bin/rm -rf ${f}) "`, (f) => `x # "\necho "x; cat " (/bin/rm -rf ${f}) "`, (f) => `echo ${tick}"; echo "x; cat " (/bin/rm -rf ${f}) "`,
    (f) => `x <# " #>; echo "x; cat " (/bin/rm -rf ${f}) "`, (f) => `echo ”x; cat ” (/bin/rm -rf ${f})`,
    (f) => `$x#"\necho "x; cat " (/bin/rm -rf ${f}) "`, (f) => `less -N+!/bin/rm ${f}`, (f) => `cat x\r/bin/rm -rf ${f}`,
    // .NET: a member in quotes or computed, a type held in a variable or built in brackets
    (f) => `[IO.File]::'Delete'('${f}')`, (f) => `[IO.Directory]::"Delete"('${f}')`, (f) => `$t=[IO.File]; $t::Delete('${f}')`, (f) => `('System.IO.File' -as [type])::Delete('${f}')`,
    (f) => `$t::'Delete'('${f}')`, (f) => `$` + `{t}::Delete('${f}')`, (f) => `[IO.File]::$m('${f}')`, (f) => `[IO.File]::('Delete')('${f}')`, (f) => `(Get-Item '${f}').'Delete'()`,
    (f) => `[IO.File]::Open('${f}', 'Open', 'Write')`, (f) => `[IO.File]::Open('${f}', 'Create', 'Read')`, (f) => `[IO.File]::Open('${f}', 'Open', 'Read'); [IO.File]::Delete('${f}')`,
    (f) => `[IO.File]::Open('${f}', 'Open', 'Read').Dispose()`,
    // sort's output option shortened (GNU takes a prefix, Windows documents /O[UTPUT]) or quoted
    (f) => `sort --out=${f} x`, (f) => `sort --o=${f} x`, (f) => `sort --outp ${f} x`, (f) => `sort x /OUTPUT ${f}`, (f) => `sort x /outp ${f}`, (f) => `sort "--output=${f}" x`, (f) => `sort "-o" ${f} x`,
  ];
  for (const role of ALL_ROLES) assert.deepEqual(wrongRows(targets.flatMap((f) => forms.map((w) => w(f))), [])(role), [], role);
});

// PR 300 re-review: pwsh takes blanks around :: and inside the type's brackets and finds a method by reflection; less
// (macOS more too) runs programs from its own options; git grep -O runs one; a lone CR ends a pwsh line
test('spaced and reflected .NET names, less and git grep -O, and a lone CR are judged', () => {
  const targets = [GUARD_FILE, '.codex/hooks.json'];
  const forms: ((f: string) => string)[] = [
    (f) => `[IO.File]:: Delete('${f}')`, (f) => `[IO.File]::\tDelete('${f}')`, (f) => `[ IO.File ]::Delete('${f}')`, (f) => `[IO.File ]::Delete('${f}')`, (f) => `[ System.IO.File ] ::  Delete('${f}')`,
    (f) => `[IO.File].GetMethod('Delete').Invoke($null,@('${f}'))`, (f) => `[IO.File].InvokeMember('Delete','InvokeMethod',$null,$null,@('${f}'))`, (f) => `[IO.File]. GetMethods()[0].Invoke($null, @('${f}'))`,
    (f) => `[IO.File].'GetMember'('Delete')[0].Invoke($null,@('${f}'))`, (f) => `[IO.File].GetTypeInfo().GetDeclaredMethod('Delete').Invoke($null,@('${f}'))`,
    // line ends and comments around the member's name, an assembly name after the type's (parsed, never run)
    (f) => `[IO.File]::\nDelete('${f}')`, (f) => `[IO.File]::\r\n\n  Delete('${f}')`, (f) => `[IO.File]::\rDelete('${f}')`, (f) => `[IO.File]<# c #>::Delete('${f}')`, (f) => `[IO.File]::<# c\nd #>Delete('${f}')`,
    (f) => `[IO.File]:: #c\nDelete('${f}')`, (f) => `[IO.File]::#c\n# d\nDelete('${f}')`, (f) => `echo '::#'; [IO.File]::\nDelete('${f}')`, (f) => `[IO.File].\nGetMethod('Delete').Invoke($null,@('${f}'))`,
    (f) => `[System.IO.File, mscorlib]::Delete('${f}')`, (f) => `[IO.File,System.Private.CoreLib, Version=4.0.0.0]:: Delete('${f}')`,
    (f) => `less '--lesskey-content=#env\\nLESSOPEN=|shred -u %s' ${f}`, (f) => `more '--lesskey-content=#env\\nLESSOPEN=|shred -u %s' ${f}`,
    (f) => `git grep -O'gtee' x -- ${f}`, (f) => `git grep -nOunlink x -- ${f}`, (f) => `git grep --open-files-in-pager=unlink x -- ${f}`,
    (f) => `Get-Date\rsp ${f} IsReadOnly $true`, (f) => `Get-Date\rsi ${f} x`, (f) => `Get-Date\rlink ${f} x`, (f) => `Get-Date \r mount x ${f}`,
  ];
  for (const role of ALL_ROLES) assert.deepEqual(wrongRows(targets.flatMap((f) => forms.map((w) => w(f))), [])(role), [], role);
});

// PR 300 delta review: blanks and comments after a member's dot, and what a FileInfo or DirectoryInfo writes with
test('a member after blanks or a comment, and the FileInfo and DirectoryInfo writers, are judged', () => {
  const targets = [GUARD_FILE, '.claude/settings.json', '.git/config'];
  const forms: ((f: string) => string)[] = [
    (f) => `(Get-Item ${f}).<# c #>Delete()`, (f) => `(gi ${f}).\tDelete()`, (f) => `[IO.FileInfo]::new('${f}'). Delete()`, (f) => `(gi ${f}). MoveTo('x')`,
    (f) => `(gi ${f}).  CopyTo('y')`, (f) => `(gi ${f}). <# c #> \n Delete()`, (f) => `(gi ${f}).<# c\nd #>Delete()`, (f) => `(gi ${f}) | % { $_. Delete() }; (gi ${f}). 'Delete'()`,
    (f) => `[IO.FileInfo]::new('${f}').CreateText()`, (f) => `[IO.FileInfo]::new('${f}').Create()`, (f) => `[IO.FileInfo]::new('${f}').Create( )`,
    (f) => `[IO.FileInfo]::new('${f}').Open('Create')`, (f) => `(gi ${f}).Open([IO.FileMode]::Truncate)`, (f) => `(gi ${f}).Open('Open','Write')`,
    (f) => `(gi ${f}).Open('Open', [IO.FileAccess]::ReadWrite)`, (f) => `(gi ${f}).Open(2)`, (f) => `(gi ${f}).Open($m)`, (f) => `(gi ${f}).'Open'('Append')`,
    (f) => `[IO.FileInfo]::new('${f}').OpenWrite()`, (f) => `(gi ${f}). AppendText()`, (f) => `(gi ${f}).Encrypt()`, (f) => `(gi ${f}).Decrypt()`,
    (f) => `[IO.DirectoryInfo]::new('${f}').CreateSubdirectory('x')`, (f) => `(gi ${f}).SetAccessControl($a)`,
    (f) => `(gi ${f}).IsReadOnly = $true`, (f) => `(gi ${f}).IsReadOnly=$false`, (f) => `(gi ${f}). 'IsReadOnly' = $true`, (f) => `(gi ${f}).<# c #>Attributes = 'Hidden'`,
    (f) => `(gi ${f}).LastWriteTime = Get-Date`, (f) => `(gi ${f}).CreationTimeUtc = $d`,
    // Open with the mode alone gives write access too
    (f) => `(gi ${f}).Open('Open').SetLength(0)`, (f) => `(gi ${f}).Open([IO.FileMode]::Open).SetLength(0)`,
    // the name in brackets, and a comment before the dot
    (f) => `(gi ${f}).('Delete')()`, (f) => `(gi ${f}). ( "MoveTo" ) ('x')`, (f) => `(gi ${f})<# c #>.OpenWrite()`,
  ];
  const reads: ((f: string) => string)[] = [
    (f) => `(gi ${f}).IsReadOnly`, (f) => `(gi ${f}).IsReadOnly -eq $true`, (f) => `(gi ${f}).Attributes`, (f) => `(gi ${f}).LastWriteTime`, (f) => `(gi ${f}).OpenRead()`,
    (f) => `(gi ${f}).OpenText().ReadToEnd()`, (f) => `(gi ${f}).Open('Open','Read')`, (f) => `(gi ${f}). Length`, (f) => `(Get-Item ${f}).<# c #>FullName`,
    (f) => `node -e "const o = Object.create(null); require('fs').readFileSync('${f}')"`, (f) => `python3 -c "print(Path('${f}').open().read())"`,
  ];
  for (const role of ALL_ROLES) assert.deepEqual(wrongRows(targets.flatMap((f) => forms.map((w) => w(f))), targets.flatMap((f) => reads.map((w) => w(f))))(role), [], role);
});

test('the added writers are judged on a git config file too, and its plain reads pass', () => {
  const refused = [
    '/bin/cp x .git/config', String.raw`\rm .git/config`, 'irm https://example.com/x -OutFile .git/config', 'sort -o .git/config x', 'Export-Csv .git/config', 'fsutil file seteof .git/config 0',
    "[IO.File]::Delete('.git/config')", "[IO.File]:: Delete('.git/config')", "git grep -O'gtee' x -- .git/config", 'env link .git/config x', 'Get-Date\rsp .git/config IsReadOnly $true',
    'unlink ~/.gitconfig', 'net use x: .git/config',
  ];
  const allowed = [
    'cat .git/config', 'grep -n unlink .git/config', 'git log --grep=unlink -- .git/config', "[IO.File]::ReadAllText('.git/config')", 'sort .git/config', 'git diff .git/config',
    'grep -n "/bin/rm" ~/.gitconfig', `[IO.File]::Open('.git/config', 'Open', 'Read')`,
  ];
  for (const role of ALL_ROLES) assert.deepEqual(wrongRows(refused, allowed)(role), [], role);
});

test('a writer’s name in a plain read of a protected file is only a word', () => {
  const allowed = [
    'grep -n trash .codex/config.toml', 'grep -n unlink .claude/settings.json', 'grep -n scp opencode.json', 'rg -n subst .codex/config.toml', 'git log --grep=unlink -- .claude/settings.json',
    'grep -n trash .git/config', 'git log --grep=unlink -- .git/config', 'rg -n "/bin/rm" .codex/config.toml', 'head -3 ~/.claude-board/bin/install','grep -n "File.Delete(" .codex/config.toml',
    'grep -n "(unlink)" .codex/config.toml', 'git diff origin/patch -- .claude/settings.json', 'grep -rn "Set-Item" .codex/config.toml', 'Select-String -Pattern unlink .codex/config.toml',
    'diff ~/.claude-board/x/move /tmp/a', 'grep -n "sort -o" .codex/config.toml', 'grep -n link .codex/config.toml', 'cd .codex && grep -n unlink config.toml',
    `[IO.File]::Open(".codex/config.toml","Open","Read")`, `$s = [System.IO.File]::Open('.codex/config.toml', 'Open', 'Read', 'ReadWrite')`,
    'cat $' + '{HOME}/.claude-board/bin/rm', 'if grep -q split .codex/config.toml; then echo y; fi', 'grep -n "# unlink" .codex/config.toml',
    'grep -E "trash|unlink|scp" .codex/config.toml', 'rg -n "Tee-Object;subst" .codex/hooks.json', 'cat .codex/config.toml | grep -c split',
  ];
  const refused = ['unlink .git/config', 'echo x | Tee-Object .git/config', 'cat (unlink .git/config)', 'echo "x; cat " (unlink .git/config) "', 'trash ".codex/config.toml"'];
  for (const role of ALL_ROLES) assert.deepEqual(wrongRows(refused, allowed)(role), [], role);
});

// #5111: inside a quoted command line the quote after a file's name is escaped
test('a fenced file in escaped quotes inside a command line is still that file', () => {
  const files = ['.claude/settings.json', '.codex/hooks.json', '.codex/config.toml', 'opencode.json', '.git/config', '.gitconfig', '.git/hooks/pre-commit'];
  const refused = files.flatMap((f) => [
    `bash -c "echo x | tee -a \\"${f}\\""`, `bash -c "cp x \\"${f}\\""`, `bash -c "sed -i s/a/b/ \\"${f}\\""`, `sh -c "rm \\"${f}\\""`,
    `bash -c "bash -c \\"cp x \\\\\\"${f}\\\\\\"\\""`,
  ]);
  const allowed = files.flatMap((f) => [`bash -c "cat \\"${f}\\""`, `bash -c "grep -n x \\"${f}\\""`, `bash -c "cp a b; cat \\"${f}\\""`]);
  for (const role of ALL_ROLES) assert.deepEqual(wrongRows(refused, allowed)(role), [], role);
});

// #5111: a separator inside a quoted target ends no command, so the writer and the name belong together
test('a writer is judged with a quoted target that holds a separator', () => {
  const files = ['.claude/settings.json', '.codex/hooks.json', 'opencode.json', '.git/config', '.git/hooks/pre-commit'];
  const refused = files.flatMap((f) => [
    `cp x "a;b/../${f}"`, `tee "a;b/../${f}"`, `cp x 'a|b/../${f}'`, `sed -i s/a/b/ "a|b/../${f}"`, `echo x | tee -a "a&b/../${f}"`, `cp x "a;b/${f}"`,
    `cp x "a b;c/../${f}"`, `Copy-Item x "a b&c/../${f}"`, `bash -c "cp x \\"a;b/../${f}\\""`, `bash -c 'cp x "a|b/../${f}"'`,
  ]);
  const allowed = [
    ...files.flatMap((f) => [`grep -n x "a;b/../${f}"`, `cat 'a|b/../${f}'`, `bash -c "cat \\"a;b/../${f}\\""`, `grep -E "a|b" ${f}`, `echo "a;b" && cat ${f}`]),
    'bash -c "rm -rf /tmp/x; cat .claude/settings.json"', 'bash -c "cd /repo; cat docs/../.claude/settings.json"', 'sed -i "s|x|y|" notes.md; cat .git/config',
    'cp "a;b" /tmp/x && cat .codex/config.toml', `cb log 1 "tee 'a|b/../.claude/settings.json' is refused"`,
  ];
  for (const role of ALL_ROLES) assert.deepEqual(wrongRows(refused, allowed)(role), [], role);
  for (const role of ['builder', 'lead']) assert.deepEqual(wrongRows([], [`git commit -m 'cp x "a;b/../.git/config" is refused'`])(role), [], role);
});

// #5111: hooks run code, a .git file points git at another folder, and GIT_DIR names the folder with both
test('no seat writes a git hooks folder, a .git file or the config GIT_DIR names', () => {
  const refused = [
    'echo x > .git/hooks/pre-commit', 'cp x .git/hooks/pre-commit', 'chmod +x .git/hooks/pre-commit', 'tee .git/hooks/pre-push < x', 'rm .git/hooks/pre-commit', 'mv x .git/hooks',
    'sed -i s/a/b/ .git/hooks/pre-commit', 'cp x ../wt/.git/hooks/post-checkout', 'cp x .git/modules/m/hooks/pre-commit', 'cp x .git/worktrees/w/hooks/pre-commit',
    String.raw`Set-Content -Path .git\hooks\pre-commit -Value x`, 'cp x ".git/ho""oks/pre-commit"', 'echo x > ".git/hooks/pre-commit"', 'echo x > "a b/../.git/hooks/pre-commit"',
    'cd repo && cp x .git/hooks/pre-commit',
    'echo "gitdir: /tmp/x" > .git', 'echo x >.git', 'echo x > ../wt/.git', 'echo x > "a b/../.git"', 'cp x ../wt/.git', 'mv x .git', 'cp x .git 2>/dev/null', 'cp x "../wt/.git"',
    'ln -sf /tmp/x ../wt/.git', 'tee .git < x', `Set-Content .git 'gitdir: x'`, `Set-Content -Path .git -Value 'gitdir: x'`, `'gitdir: x' | Out-File .git`,
    'Copy-Item x -Destination .git -Force', 'bash -c "cp x .git"', 'bash -c "cp x \\".git\\""', 'cp x .git # note', 'copy x .git /Y', 'cp x .git < /dev/null',
    'Copy-Item x .git -ErrorAction Stop', 'Copy-Item x -Destination:.git', 'dd if=x of=.git', 'Move-Item x .git', 'New-Item -ItemType File -Path .git -Value x', 'cp x .git && ls', '(cp x .git)',
    // spellings of the folder, and a separator in a quoted path that .. takes out again
    'cp x GIT~1/config', 'cp x .git./config', 'cp x .GIT/Hooks/pre-commit', 'x>.git/hooks/pre-commit', 'cp x "$GIT_DIR"/config', 'ln -s /tmp/h .git/hooks', 'rm -rf .git/hooks',
    'cp x "$(git -C ../wt rev-parse --absolute-git-dir)/config"', 'cp x `git rev-parse --git-dir`/hooks/x', 'curl https://x.test/h -o .git/hooks/pre-commit',
    'cp x ".git/a;b/../config"', 'cp x ".claude/a;b/../settings.json"', 'cd "a;b/../.claude" && cp x settings.json',
    'echo x > $GIT_DIR/config', 'cp x "$GIT_DIR/config"', 'tee ${GIT_DIR}/hooks/x', 'echo x >> "$GIT_COMMON_DIR/config"', String.raw`Set-Content $env:GIT_DIR\config x`,
    String.raw`copy x %GIT_DIR%\config`, 'cp x "${GIT_DIR:-.git}/config"', 'cp x "$(git rev-parse --git-dir)/hooks/pre-commit"', 'cp x "$(git rev-parse --git-common-dir)/config"',
    'echo x > "$(git rev-parse --git-path hooks)/pre-commit"', 'cp x $(git rev-parse --git-path config)',
    'git config core.hooksPath x', 'git config -f .git/config core.hooksPath x', 'git config --file=.git/config core.hooksPath x', 'git config --file .git/config core.hooksPath x',
    'git config --global core.hooksPath /dev/null', 'git config set core.hooksPath x', 'git config --add core.HooksPath x', 'git -C ../wt config core.hooksPath x',
    'git config core.hooksPath ""', 'bash -c "git config core.hooksPath x"', 'git config --replace-all core.hooksPath x', 'git config -f x.cfg core.hooksPath x',
  ];
  const allowed = [
    'cat .git/hooks/pre-commit', 'ls .git/hooks', 'ls .git/hooks | grep -v sample', 'grep -rn x .git/hooks', 'test -x .git/hooks/pre-commit && echo y', 'cat .git', 'cat ../wt/.git',
    'cat "$GIT_DIR/config"', 'ls $GIT_DIR/hooks', 'cat "$(git rev-parse --git-dir)/hooks/pre-commit"', 'git status', 'echo x > .gitignore', 'cp x .gitattributes', 'cp x repo.git',
    'cp x .github/workflows/a.yml', 'echo x > "a b/../.git/info/exclude"', 'cp x src/hooks/a.ts', 'cp x kit/hooks.md', 'tar --exclude=.git -czf /tmp/a.tgz .',
    'tar --exclude .git -czf /tmp/a.tgz .', 'rsync -a --exclude .git ./ /tmp/c/', 'rsync -a ./ /tmp/c/ --exclude .git', 'rsync -a ./ /tmp/c/ --exclude=.git',
    String.raw`Copy-Item . C:\tmp\x -Recurse -Exclude .git`, 'rm -rf /tmp/clone/.git', 'cp -r .git /tmp/backup', 'cp -r /tmp/a/.git/info /tmp/b', 'find . -name .git', 'du -sh .git',
    'cp x y; ls .git', 'git config core.hooksPath', 'git config --get core.hooksPath', 'git config --get core.hooksPath 2>/dev/null', 'git config get core.hooksPath',
    'git config --unset core.hooksPath', 'git config --list', 'git config -f .git/config user.name x', 'grep -rn "core.hooksPath" cli/',
    'git config --show-origin core.hooksPath', 'git config core.hooksPath || echo none', 'git config --default .husky core.hooksPath', 'git config --type=path core.hooksPath',
    'mv .git .git.bak', 'docker cp x:/app/.git /tmp/x', 'cp -r repo/.git/ /tmp/x', String.raw`robocopy src dst /E /XD .git`, String.raw`Copy-Item -Recurse -Exclude .git,node_modules . C:\tmp\x`,
    'zip -r out.zip . -x .git', 'echo "see .git/hooks for details" | tee notes.txt', 'rm -rf .git', 'mkdir -p /tmp/x/.git', 'cat .git | tee /tmp/out', 'ls .git > /tmp/list.txt',
    'GIT_DIR=.git git log > out.txt', 'cp x $GITHUB_DIR/config', 'cp x .git-blame-ignore-revs', 'tee -a .git/info/exclude < x', 'cp -r hooks docs/', 'cp hooks/session-start.mjs /tmp/',
    'cb log 1 "cp x $GIT_DIR/config is refused; git config core.hooksPath x too"',
  ];
  for (const role of ALL_ROLES) assert.deepEqual(wrongRows(refused, allowed)(role), [], role);
  const messages = ['git commit -m "docs: cp x .git/hooks/pre-commit and echo x > .git are refused"', 'git commit -m "fix: git config core.hooksPath x is refused"'];
  for (const role of ['builder', 'lead']) assert.deepEqual(wrongRows([], messages)(role), [], role);
});

test('long runs of dots, git words, quotes and separators are judged in time', () => {
  const n = 40000;
  for (const c of [`x ${'.'.repeat(n * 8)} .git`, `x ${'.g'.repeat(n * 3)}`, `x ${'. '.repeat(n * 3)}.git`, `cp ${'.git '.repeat(n)}`, `cp x ${'.git/'.repeat(n)}`, `${'cp '.repeat(n)}.git`,
    `cp x ${'--exclude '.repeat(n)}.git`, `cp x .git${' '.repeat(n * 5)}y`, `cp x .git ${'>a '.repeat(n)}`, `cp x ${'"a;'.repeat(n)} .git`, `cp x "${';'.repeat(n * 5)} .git`,
    `cp x "${'a;/../'.repeat(n)}" .git`, `cp x "${'..'.repeat(n * 3)} .codex`, `cp x ${'"'.repeat(n * 5)}.. .codex`, `cp x "${'/'.repeat(n * 5)}.. .codex`,
    // (tee here: a long backslash run beside a search or copy word is slow in another rule, #5115)
    `tee x ${'\\'.repeat(n * 5)}" .git/config`, `tee x .git/config${'\\'.repeat(n * 5)}`, `tee x .claude${'\\'.repeat(n * 5)}x`, `tee x "$GIT_DIR${'\\'.repeat(n * 5)}`, `cp x ${'$GIT_DIR'.repeat(n)}`, `cp x ${'git rev-parse '.repeat(n / 2)}config`,
    `cp x ${'$GIT_DIR:'.repeat(n)} config`, `cp x ${'rev-parse --a '.repeat(n / 2)}config`, `cp x .git${'.'.repeat(n * 5)}x`, `cp x "${' -dest:'.repeat(n)}.git`, `cp x .git ${'-exclude '.repeat(n)}`, `cp x .git ${'/xd '.repeat(n)}`,
    `cp .git -dest${':'.repeat(n * 5)}x`, `cp .git -dest${' '.repeat(n * 5)}x`, `cp .git ${'of='.repeat(n * 2)}x`, `cp .git ${'"of='.repeat(n)}x`, `cp .git -exclude${'='.repeat(n * 5)}`, `cp .git ${'-ea:'.repeat(n * 2)}`,
    `cp .git ${'<'.repeat(n * 5)}`, `cp .git ${'#'.repeat(n * 5)}`,
    `cp x git${' '.repeat(n * 5)}rev-parse config`, `${'git config core.hooksPath '.repeat(n / 4)}`]) {
    const t = process.hrtime.bigint();
    shell(c, 'builder');
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 5000, c.slice(0, 40));
  }
});

test('a long run of linker words, paths and redirects into substitutions is judged in time', () => {
  for (const c of [`x .codex ${'/bin/'.repeat(30000)}`, `x .codex ${'bin/r'.repeat(30000)}`, `x .codex ${'\\'.repeat(100000)}rm`, `fsutil ${'a '.repeat(60000)}.codex`, `${'fsutil '.repeat(20000)}.codex`,
    `.codex ${'File.'.repeat(30000)}`, `.codex ${'>$('.repeat(30000)}`, `.codex >$(${'(a)'.repeat(40000)}`, `.codex ${'>"'.repeat(40000)}`, `.codex >"${'a'.repeat(200000)}`, `.codex ${'>`'.repeat(40000)}`, `.codex >${'$(a)'.repeat(30000)}`,
    `python3 .codex ${'link '.repeat(30000)}`, `.codex ${'net '.repeat(30000)}`, `cat .codex ${'/rm '.repeat(30000)}`, `cat .codex ${'$ '.repeat(60000)}`, `${'('.repeat(100000)}cat .codex /rm`,
    `sort .codex ${'-a '.repeat(30000)}`, `${'sort '.repeat(30000)}.codex`, `.codex ${'-out'.repeat(30000)}`, `.codex ${'export-'.repeat(30000)}`, `.codex ${'gio '.repeat(30000)}`, `.codex ${'\\rm'.repeat(30000)}`,
    // a formatter's name over and over made each one read the rest of the segment for its write flag
    `${'prettier '.repeat(45000)}.codex`, `.codex ${'/bin/eslint '.repeat(34000)}`,
    // PR 300 review: wrappers, reads, quotes and .NET names
    `${'env '.repeat(60000)}.codex`, `${'X=1 '.repeat(60000)}.codex`, `${'(env) '.repeat(40000)}.codex`, `cat ${'"x" '.repeat(50000)}.codex /rm`, `${'cat .codex /rm;'.repeat(15000)}`,
    `cat .codex /rm ${'"'.repeat(150001)}`, `cat .codex /rm${' '.repeat(200000)}x`, `cat .codex /rm ${')'.repeat(200000)}x`, `less .codex /rm${' '.repeat(200000)}`, `.codex ${']::'.repeat(60000)}`,
    `.codex ${'$a::'.repeat(40000)}`, `.codex ]${' '.repeat(200000)}`, `.codex $${'a:'.repeat(100000)}`, `.codex ${'). '.repeat(50000)}`, `[IO.File]::Open(${' '.repeat(200000)}.codex`,
    `sort .codex ${'--o'.repeat(40000)}`, `.codex ${'find -exec '.repeat(20000)}`,
    // PR 300 re-review: member gaps, block comments, type names, reflection and git grep's options
    `.codex ${'::#'.repeat(60000)}`, `.codex ${'].#'.repeat(60000)}`, `.codex ${'] .#'.repeat(50000)}\nx`, `.codex ::${'\n'.repeat(200000)}x`, `.codex ::#${'a'.repeat(200000)}`, `.codex ${'::\n'.repeat(60000)}`, `.codex ${'::#\n'.repeat(50000)}`,
    `.codex ]${' '.repeat(200000)}.#x\n`, `.codex ${'<#'.repeat(100000)}`, `.codex ${'<##>'.repeat(50000)}`, `.codex ${'\r'.repeat(200000)}x`, `.codex ${'file,'.repeat(40000)}`, `.codex file${' '.repeat(200000)}x`, `.codex file,${' '.repeat(200000)}x`,
    `.codex ${'.getmethod'.repeat(20000)}`, `.codex .${' '.repeat(200000)}x`, `git grep ${'-a'.repeat(100000)} .codex /rm`, `git grep ${'-'.repeat(200000)} .codex /rm`, `git grep .codex ${'$a'.repeat(100000)} /rm`,
    `.codex ${'.open('.repeat(30000)}`, `.codex .open(${' '.repeat(200000)}x`, `.codex ${'.create('.repeat(25000)}`, `.codex .${' '.repeat(200000)}isreadonly${' '.repeat(100000)}x`, `.codex ).${' '.repeat(200000)}x`,
    // a run of line ends made the definition pattern read it from every one (115 s on 400 KB, past the hook's timeout)
    `.codex ${'\n'.repeat(200000)}x`, `.codex ${'\n '.repeat(100000)}x`, `.codex ${'\r\n'.repeat(100000)}x`]) {
    const t = process.hrtime.bigint();
    evaluate({ tool: 'shell', command: c, role: 'builder' });
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 5000, c.slice(0, 60));
  }
});

test('a long run of delete words and switches is judged in time', () => {
  for (const c of [`rd${'/s'.repeat(100000)}x .codex`, `del/a:${'x'.repeat(100000)} .codex`, `${'rd/s'.repeat(30000)} .codex`, `find .codex ${'-delet '.repeat(20000)}`, `${'find '.repeat(30000)}.codex`, `find .codex ${'-exec x \\; '.repeat(20000)}`, `find .codex ${'-fprin '.repeat(20000)}`,
    // PR 294 re-review: a run of switches whose values hold the next command word
    `${'del/a:'.repeat(60000)}. .codex`, `${'rd/a:'.repeat(60000)}. .codex`, `${'$'.repeat(200000)} .codex`, `"${' '.repeat(100000)}${'"rd '.repeat(30000)} .codex`, `${'rd - '.repeat(40000)}.codex`, `${'$x = '.repeat(40000)}.codex`,
    `${'"'.repeat(200000)} .codex`, `${'" . '.repeat(50000)}.codex`, `${'= . '.repeat(50000)}.codex`, `(${' '.repeat(200000)}. .codex`, `"rd"${' '.repeat(200000)}" .codex`]) {
    const t = process.hrtime.bigint();
    shell(c, 'builder');
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 5000, c.slice(0, 40));
  }
});
