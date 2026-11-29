// The Pi guard shim and extension (#4964): tool mapping, the paths as Pi itself opens them, and fail-closed behaviour.
// Pure: no database, no Pi. Every command string here is only asked of the guard, never run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parsePiInput, piPath, runPiShim } from '../kit/guard/shim-pi.mjs';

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
