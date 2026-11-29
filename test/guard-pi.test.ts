// The Pi guard shim and extension (#4964): tool mapping, the paths as Pi itself opens them, and fail-closed behaviour.
// Pure: no database, no Pi. Every command string here is only asked of the guard, never run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parsePiInput, piPath, runPiShim } from '../kit/guard/shim-pi.mjs';
import { evaluate } from '../kit/guard/core.mjs';
import { checkAgentWiring, installGuard, wireAgents } from '../kit/guard/install.mjs';

const SHIM = fileURLToPath(new URL('../kit/guard/shim-pi.mjs', import.meta.url));
const EXTENSION = fileURLToPath(new URL('../kit/guard/pi-extension.js', import.meta.url));
const CB = ['CB_ROLE', 'CB_AGENT', 'CB_PROTECTED_BRANCHES', 'CB_ALLOW_ASK'];
function cleanEnv(extra: Record<string, string>) {
  const base: Record<string, string | undefined> = { ...process.env };
  for (const k of Object.keys(base)) if (CB.includes(k.toUpperCase())) delete base[k];
  return { ...base, ...extra };
}
function run(input: string, env: Record<string, string> = {}, shim = SHIM) {
  const r = spawnSync(process.execPath, [shim], { input, encoding: 'utf8', env: cleanEnv(env) });
  assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr}`);
  return { raw: r.stdout, out: JSON.parse(r.stdout) as { decision?: string; reason?: string } };
}
type Verdict = { decision?: string; reason?: string };
const call = (tool: string, input: unknown, role = 'builder', cwd = process.cwd()) =>
  runPiShim(JSON.stringify({ tool, input, cwd }), { CB_ROLE: role, CB_AGENT: 'pi' }) as Verdict;
const allowed = (v: Verdict, what: string) => assert.deepEqual(v, {}, what);
const blocked = (v: Verdict, why: RegExp, what: string) => {
  assert.equal(v.decision, 'block', what);
  assert.match(v.reason ?? '', why, what);
};

test('the process prints {} to allow and a decision with its reason to block', () => {
  assert.equal(run(JSON.stringify({ tool: 'bash', input: { command: 'git status' } }), { CB_ROLE: 'builder' }).raw, '{}');
  const r = run(JSON.stringify({ tool: 'bash', input: { command: 'git reset --hard' } }), { CB_ROLE: 'builder' });
  assert.equal(r.raw, JSON.stringify({ decision: 'block', reason: 'Blocked dangerous command: git reset --hard' }));
});

test('input the shim cannot read blocks, with a role or without', () => {
  const bad = ['', '  ', 'not json', 'null', '[]', '"bash"', '{}', JSON.stringify({ tool: 'bash' }), JSON.stringify({ tool: 'bash', input: 'ls' }),
    JSON.stringify({ tool: 'bash', input: {} }), JSON.stringify({ tool: 'bash', input: { command: 7 } }), JSON.stringify({ tool: 'read', input: {} }),
    JSON.stringify({ tool: 'read', input: { path: 7 } }), JSON.stringify({ tool: 'write', input: { content: 'x' } }), JSON.stringify({ tool: 'edit', input: { path: ' ' } }),
    JSON.stringify({ tool: 'grep', input: { pattern: 'x', path: 7 } }), JSON.stringify({ tool: 'grep', input: { pattern: 'x', glob: ['a'] } }),
    JSON.stringify({ tool: 'bash', input: { command: 'ls' }, cwd: 7 })];
  for (const raw of bad) {
    for (const env of [{}, { CB_ROLE: 'builder' }] as Record<string, string>[]) blocked(runPiShim(raw, env) as Verdict, /^Blocked/, JSON.stringify(raw));
    assert.equal(parsePiInput(raw).ok, false, JSON.stringify(raw));
  }
});

// the extension is loaded only into a board seat, so a tool the guard does not know is never allowed, role or none
test('a tool the guard does not read is refused', () => {
  for (const tool of ['codemode', 'tool_search', 'mcp__x__y', 'powershell', 'fetch', 'task', 'BASH', '', 7]) {
    for (const env of [{}, { CB_ROLE: 'builder' }] as Record<string, string>[]) {
      blocked(runPiShim(JSON.stringify({ tool, input: { command: 'ls' } }), env) as Verdict, /unrecognized tool/, String(tool));
    }
  }
});

test('shell calls get the guard rules for the seat', () => {
  allowed(call('bash', { command: 'ls -la', timeout: 5 }), 'ls');
  blocked(call('bash', { command: 'git commit -m x' }, 'reviewer'), /by role \(reviewer\)/, 'reviewer commit');
  blocked(call('bash', { command: 'unset CB_ROLE' }), /CB_ROLE/, 'seat variable');
  blocked(call('bash', { command: 'cat .env' }), /secret files/, 'secret');
  blocked(runPiShim(JSON.stringify({ tool: 'bash', input: { command: 'ls' } }), { CB_AGENT: 'pi' }) as Verdict, /CB_ROLE is not set/, 'agent without role');
  blocked(runPiShim(JSON.stringify({ tool: 'bash', input: { command: 'ls' } }), { CB_ROLE: 'nobody' }) as Verdict, /unknown CB_ROLE/, 'bad role');
  blocked(runPiShim(JSON.stringify({ tool: 'bash', input: { command: 'git push origin development' } }),
    { CB_ROLE: 'builder', CB_PROTECTED_BRANCHES: 'development' }) as Verdict, /protected|development/i, 'protected branch');
});

test('a script the command runs is read from the folder Pi runs it in', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-pi-guard-'));
  try {
    writeFileSync(join(dir, 'a.sh'), 'unset CB_ROLE\n');
    blocked(call('bash', { command: 'bash a.sh' }, 'builder', dir), /a\.sh/, 'script in the cwd');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('file tools: read-only roles edit nothing, and every role is held to the fence and the secret rule', () => {
  allowed(call('write', { path: 'src/a.ts', content: 'x' }), 'builder write');
  allowed(call('edit', { path: 'src/a.ts', edits: [{ oldText: 'a', newText: 'b' }] }), 'builder edit');
  blocked(call('write', { path: 'src/a.ts', content: 'x' }, 'reviewer'), /editing files/, 'reviewer write');
  // text written into a file names no target of this call
  allowed(call('write', { path: 'docs/a.md', content: '*** Add File: .claude/settings.json' }), 'content is not a path');
  for (const tool of ['write', 'edit']) {
    for (const path of ['.claude/settings.json', '@.claude/settings.json', '~/.claude-board/guard/core.mjs', '@~/.claude-board/runner.json', '.codex/hooks.json']) {
      blocked(call(tool, { path, content: 'x', edits: [] }), /the fence/, `${tool} ${path}`);
    }
  }
  allowed(call('read', { path: '.env.example' }), 'the example file');
  for (const tool of ['read', 'edit', 'write']) blocked(call(tool, { path: '.env', content: '', edits: [] }), /secret files/, `${tool} .env`);
  blocked(call('grep', { pattern: 'x', path: '.env' }), /secret files/, 'grep path');
  blocked(call('grep', { pattern: 'x', glob: '.env' }), /secret files/, 'grep glob');
  blocked(call('find', { pattern: '.env', path: '.' }), /secret files/, 'find pattern');
  blocked(call('ls', { path: '~/.claude-board/keys' }), /secret files/, 'ls of the keys folder');
  allowed(call('grep', { pattern: '.env' }), 'grep for the words, over the cwd');
  allowed(call('find', { pattern: '**/*.ts' }), 'find sources');
  allowed(call('ls', {}), 'ls of the cwd');
});

// Pi rewrites a path before it opens it (core/tools/path-utils.ts, utils/paths.ts): the guard judges that path too
test('a path is judged as Pi opens it', () => {
  assert.equal(piPath('@a/b'), 'a/b');
  assert.equal(piPath('@@a'), '@a');
  assert.equal(piPath('a b　c'), 'a b c');
  const url = pathToFileURL(join(tmpdir(), 'x', '.env')).href.replace('.env', '%2Eenv');
  assert.match(piPath(url), /[\\/]\.env$/);
  blocked(call('read', { path: url }), /secret files/, url);
  blocked(call('read', { path: '@.env' }), /secret files/, '@.env');
  blocked(call('write', { path: url, content: 'x' }), /secret files/, 'write by url');
  blocked(call('read', { path: 'file://%zz' }), /^Blocked/, 'a file URL Pi could not read either');
});

test('a shim with no core beside it blocks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-pi-guard-'));
  try {
    copyFileSync(SHIM, join(dir, 'shim-pi.mjs'));
    const r = run(JSON.stringify({ tool: 'bash', input: { command: 'ls' } }), { CB_ROLE: 'builder' }, join(dir, 'shim-pi.mjs'));
    assert.equal(r.out.decision, 'block');
    assert.match(r.out.reason ?? '', /failed to load core/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;
async function loadExtension(file: string) {
  const mod = await import(pathToFileURL(file).href) as { default: (pi: unknown) => void };
  const handlers = new Map<string, Handler>();
  mod.default({ on: (name: string, fn: Handler) => handlers.set(name, fn) });
  return handlers;
}
// the extension as the installer writes it: NODE and SHIM filled in
function filled(dir: string, name: string, shim: string, node = process.execPath) {
  const file = join(dir, `${name}.mjs`);
  writeFileSync(file, readFileSync(EXTENSION, 'utf8').replace('"__CB_NODE__"', JSON.stringify(node)).replace('"__CB_SHIM__"', JSON.stringify(shim)));
  return file;
}

test('the extension sends every tool call to the shim, and anything but {} or a decision blocks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-pi-ext-'));
  const saved = CB.map((k) => [k, process.env[k]] as const);
  for (const k of CB) delete process.env[k];
  process.env.CB_ROLE = 'builder';
  try {
    const real = (await loadExtension(filled(dir, 'real', SHIM))).get('tool_call')!;
    assert.equal(await real({ toolName: 'bash', input: { command: 'ls' } }, { cwd: dir }), undefined);
    const no = await real({ toolName: 'bash', input: { command: 'git reset --hard' } }, { cwd: dir }) as { block: boolean; reason: string };
    assert.equal(no.block, true);
    assert.match(no.reason, /git reset --hard/);
    const answers: [string, string][] = [['silent', ''], ['words', 'console.log("ok")'], ['extra', 'process.stdout.write(\'{"decision":"allow"}\')'],
      ['crash', 'process.stdout.write("{}"); process.exit(1)'], ['array', 'process.stdout.write("[]")']];
    for (const [name, code] of answers) {
      writeFileSync(join(dir, `${name}-shim.mjs`), code);
      const hook = (await loadExtension(filled(dir, name, join(dir, `${name}-shim.mjs`)))).get('tool_call')!;
      assert.equal((await hook({ toolName: 'bash', input: { command: 'ls' } }, { cwd: dir }) as { block?: boolean })?.block, true, name);
    }
    // not installed: NODE is no program
    const bare = (await loadExtension(EXTENSION)).get('tool_call')!;
    assert.equal((await bare({ toolName: 'bash', input: { command: 'ls' } }, { cwd: dir }) as { block?: boolean })?.block, true);
    // an event it cannot turn into input blocks too
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    assert.equal((await real({ toolName: 'bash', input: loop }, { cwd: dir }) as { block?: boolean })?.block, true);
  } finally {
    for (const [k, v] of saved) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the core rules Pi brings: its own folder in the home folder, and a Pi started by a seat ----
// Every command below is only asked of evaluate(), never run.
const judge = (command: string, role: string | null = 'builder') => evaluate({ tool: 'shell', command, role }) as { allow: boolean; reason?: string };
const refused = (rows: string[], why: RegExp, role = 'builder') => {
  for (const c of rows) {
    const v = judge(c, role);
    assert.equal(v.allow, false, `must refuse: ${c}`);
    assert.match(v.reason ?? '', why, c);
  }
};
const passes = (rows: string[], role: string | null = 'builder') => {
  for (const c of rows) assert.deepEqual(judge(c, role), { allow: true }, `must allow: ${c}`);
};

test('the Pi folder in the home folder is fenced: no seat writes, moves or removes it', () => {
  refused([
    'echo {} > ~/.pi/agent/settings.json',
    'echo x >> $HOME/.pi/agent/AGENTS.md',
    'cp x.ts ~/.pi/agent/extensions/x.ts',
    'rm -rf ~/.pi',
    'rm -rf ~/.pi/',
    'mv ~/.pi/agent /tmp/a',
    'mv ~/PI~1/agent /tmp/a',
    'cd ~/.pi/agent && rm settings.json',
    'cd ~/.pi && rm -r agent',
    'echo {} > ~/.p""i/agent/settings.json',
    'echo {} > ~/.pi/./agent/settings.json',
    String.raw`Set-Content $env:USERPROFILE\.pi\agent\settings.json "{}"`,
    'echo x > /c/Users/someone/.pi/agent/settings.json',
    'echo x > /home/someone/.pi/agent/settings.json',
  ], /the fence/);
  passes([
    'cat ~/.pi/agent/settings.json',
    'ls ~/.pi/agent',
    'echo x > ~/.pi/notes.txt',
    'echo x > ~/.pi/agentx/a',
    'echo x > .pi/settings.json',
    'cp a.txt ~/.pip/a.txt',
    'rm -rf build/api.pi',
  ]);
  for (const tool of ['write', 'edit']) {
    for (const path of ['~/.pi/agent/settings.json', '@~/.pi/agent/extensions/x.ts', '~/.pi', '~/.pi/./agent/AGENTS.md']) {
      blocked(call(tool, { path, content: 'x', edits: [] }), /the fence/, `${tool} ${path}`);
    }
    blocked(call(tool, { path: '.pi/agent/settings.json', content: 'x', edits: [] }, 'builder', homedir()), /the fence/, `${tool} from home`);
  }
  allowed(call('write', { path: '.pi/settings.json', content: '{}' }), 'a repo folder of that name');
});

test('the Pi files that hold keys are secret files', () => {
  refused([
    'cat ~/.pi/agent/auth.json',
    'cat "$HOME/.pi/agent/models.json"',
    String.raw`type C:\Users\someone\.pi\agent\mcp.json`,
    'cp ~/.pi/agent/auth.json /tmp/a',
    'jq . < ~/.pi/agent/auth.json',
    'cat ~/.pi/agent/*',
    'cat ~/.pi/agent/auth*',
    'head ~/.pi/agent/*.json',
    'cat ~/.pi/agent/au""th.json',
  ], /secret files/);
  passes(['cat ~/.pi/agent/settings.json', 'cat src/models.json', 'cat auth.json.md', 'cat ~/.pi/agent/sessions/a.jsonl', 'rg -n models.json docs']);
  for (const path of ['~/.pi/agent/auth.json', '@~/.pi/agent/models.json', '~/.pi/agent/mcp.json', pathToFileURL(join(homedir(), '.pi', 'agent', 'auth.json')).href]) {
    blocked(call('read', { path }), /secret files/, path);
  }
  blocked(call('read', { path: '.pi/agent/auth.json' }, 'builder', homedir()), /secret files/, 'relative from home');
  blocked(call('read', { path: 'auth.json' }, 'builder', join(homedir(), '.pi', 'agent')), /secret files/, 'relative from the folder');
  // Pi's grep reads hidden files under the folder it searches
  for (const path of ['~/.pi', '~/.pi/', '~/.pi/agent', '@~/.pi/agent/']) blocked(call('grep', { pattern: 'sk', path }), /secret files/, `grep ${path}`);
  blocked(call('grep', { pattern: 'sk' }, 'builder', join(homedir(), '.pi', 'agent')), /secret files/, 'grep of the cwd');
  blocked(call('grep', { pattern: 'sk', path: '.' }, 'reviewer', join(homedir(), '.pi')), /secret files/, 'grep of .');
  allowed(call('ls', { path: '~/.pi/agent' }), 'names only');
  allowed(call('read', { path: '~/.pi/agent/settings.json' }), 'settings');
  allowed(call('read', { path: 'models.json' }), 'a repo file of that name');
  allowed(call('grep', { pattern: 'x', path: 'src/.pi' }), 'a repo folder of that name');
});

// a Pi a seat starts has no guard extension, whatever it is asked to do; this covers the auth commands that print a key
test('no seat starts a Pi', () => {
  const rows = [
    'pi',
    'pi -p "say hi"',
    'pi auth print-api-key --provider anthropic',
    'pi auth print-bearer-token --provider openai-codex',
    'pi auth check --provider anthropic --credentials',
    'cd /tmp && pi --continue',
    'ls; pi',
    'ls\npi -p x',
    'FOO=1 pi -p x',
    'env pi -p x',
    'timeout 30 pi -p x',
    'nice -n 5 pi',
    'ls | xargs pi -p',
    'if true; then pi; fi',
    'bash -c "pi -p x"',
    'bash -c pi',
    'pwsh -NoProfile -Command "pi -p x"',
    'cmd /c pi',
    '& pi.cmd -p x',
    'iex "pi -p x"',
    'Start-Process pi',
    'Start-Process -FilePath pi.cmd',
    '/usr/local/bin/pi -p x',
    String.raw`C:\Users\someone\AppData\Roaming\npm\pi.cmd -p x`,
    String.raw`& "C:\Program Files\nodejs\pi.ps1"`,
    'PI.EXE -p x',
    'p""i -p x',
    'echo $(pi -p x)',
    'x=$(pi -p x)',
    'npx pi',
    'bunx pi -p x',
    'pnpm exec pi',
    'npx @earendil-works/pi-coding-agent',
    'npx -y @earendil-works/pi-coding-agent@1.7.0 -p x',
    'pnpm dlx @earendil-works/pi-coding-agent',
    'npm exec @earendil-works/pi-coding-agent -- -p x',
    'node node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js -p x',
    String.raw`node "C:\tools\node_modules\@earendil-works\pi-coding-agent\dist\bundle\cli.js"`,
    'bun /opt/x/pi-coding-agent/dist/bundle/rpc-entry.js',
    "bash <<'EOF'\npi -p x\nEOF",
  ];
  for (const role of ['builder', 'reviewer', 'lead']) refused(rows, /starts? a Pi/, role);
  // with no role there are the dangerous-command rules only: a person's own session
  passes(['pi -p hi', 'pi auth check --provider x --credentials'], null);
});

test('the word pi in text, a path or another command is not a Pi start', () => {
  passes([
    'echo pi',
    'grep -rn pi docs',
    'rg -n "pi -p" test',
    'git log --grep pi --oneline',
    'git commit -m "pi: add the guard"',
    'cb log 4964 "pi seats: a seat never runs pi -p"',
    'cb tell someone "pi is done"',
    'which pi',
    'command -v pi',
    'where pi',
    'Get-Command pi',
    'ls ~/work/pi',
    'cd pi && ls',
    'cat docs/pi.md',
    'node --test test/guard-pi.test.ts',
    'node cli/agents/pi.ts --help',
    'for pi in 1 2; do echo $pi; done',
    'npm view @earendil-works/pi-coding-agent version',
    'npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.7.0',
    'cat node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js',
    'npm run pi',
    "python3 - <<'EOF'\nimport math\npi = math.pi\nprint(pi)\nEOF",
    '# pi seats\nls',
  ]);
});

test('a long command of words that name Pi is judged in time', () => {
  for (const c of [`env ${'-x pi '.repeat(20000)}`, `echo ${'pi '.repeat(40000)}`, `${'A=1 '.repeat(40000)}ls pi`, `ls ${'~/.pi/agent/au'.repeat(5000)}`]) {
    const t = process.hrtime.bigint();
    judge(c);
    const ms = Number(process.hrtime.bigint() - t) / 1e6;
    assert.ok(ms < 5000, `${ms.toFixed(0)} ms for ${c.slice(0, 30)}`);
  }
});

// ---- the installer ----
test('--agents pi installs the shim and writes the extension beside it, and the check sees a changed one', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cb-pi-install-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home'), target = join(home, '.claude-board', 'guard'), extension = join(target, 'pi-extension.js');
  const src = fileURLToPath(new URL('../kit/guard/', import.meta.url));
  const g = installGuard(src, target, { agents: ['pi'] }) as { ok: boolean; failures: string[] };
  assert.ok(g.ok, g.failures.join('\n'));
  assert.ok(existsSync(join(target, 'shim-pi.mjs')));
  const wire = () => wireAgents(target, { agents: ['pi'], env: {}, home }) as { ok: boolean; changed: string[]; problems: string[] };
  const check = () => checkAgentWiring(target, { agents: ['pi'], env: {}, home }) as { ok: boolean; problems: string[]; probes: number };
  assert.equal(check().ok, false, 'no extension yet');
  const first = wire();
  assert.ok(first.ok, first.problems.join('\n'));
  assert.deepEqual(first.changed, [extension]);
  const text = readFileSync(extension, 'utf8');
  assert.ok(text.includes(JSON.stringify(join(target, 'shim-pi.mjs').replace(/\\/g, '/'))), 'runs the installed shim');
  assert.ok(!text.includes('__CB_'), 'every placeholder is filled in');
  assert.deepEqual(wire().changed, [], 'a second run changes nothing');
  const ok = check();
  assert.ok(ok.ok, ok.problems.join('\n'));
  assert.ok(ok.probes >= 5);
  assert.ok(!existsSync(join(home, '.pi')), 'the installer never writes the Pi folder of the person');
  writeFileSync(extension, `${text}\n// changed`);
  assert.match(check().problems.join('\n'), /pi-extension\.js/);
});

// a ! or !! line typed in the pane does not pass tool_call: no shell line runs from a seat's editor
test('the extension runs no shell line typed into the pane', async () => {
  const hook = (await loadExtension(EXTENSION)).get('user_bash')!;
  const r = await hook({ command: 'ls', cwd: '.', excludeFromContext: false }, {}) as { result: { output: string; exitCode: number; cancelled: boolean; truncated: boolean } };
  assert.deepEqual(Object.keys(r), ['result']);
  assert.equal(r.result.exitCode, 1);
  assert.equal(r.result.cancelled, false);
  assert.equal(r.result.truncated, false);
  assert.match(r.result.output, /board seat/);
});
