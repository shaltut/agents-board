// #5208: a crash or an overrun inside a guard shim must be a block, never a skipped hook. Claude Code and the other CLIs run
// a command when a hook dies with an exit other than the block code or runs past its timeout, so every shim judges in a
// worker thread (core.runGuarded) with heap and stack limits and a wall-clock bound. Pure: no database, no agent CLI.
// Each shim runs for real beside a synthetic core.mjs that allocates without bound, loops forever, throws, or exits its thread.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { judgeBound, scriptReader, startBound } from '../kit/guard/core.mjs';
import { checkWiring, installGuard } from '../kit/guard/install.mjs';

const GUARD = fileURLToPath(new URL('../kit/guard/', import.meta.url));
const CB_ENV = ['CB_ROLE', 'CB_AGENT', 'CB_PROTECTED_BRANCHES', 'CB_ALLOW_ASK', 'CB_SYN', 'CB_GUARD_BOUND_MS', 'CB_SYN_START', 'CB_GUARD_START_MS'];

// the synthetic core: the real runGuarded and helpers, an evaluate that misbehaves as CB_SYN says
const SYNTHETIC = `import * as real from './real-core.mjs';
import { getPriority } from 'node:os';
export const { runGuarded, localHosts, editTargets, editPathForms, scriptReader } = real;
// a judge that is slow to start (a loaded PC): CB_SYN_START ms of busy start-up in the judge process, or 'forever'
if (process.argv.includes('--cb-guard-child') && process.env.CB_SYN_START) {
  const end = process.env.CB_SYN_START === 'forever' ? Infinity : Date.now() + Number(process.env.CB_SYN_START);
  while (Date.now() < end) { /* starting */ }
}
export function evaluate() {
  const mode = process.env.CB_SYN;
  if (mode === 'map') { const m = new Map(); for (let i = 0; ; i++) m.set('k' + i, { i }); }
  if (mode === 'set') { const m = new Set(); for (let i = 0; ; i++) m.add({ i, s: 'x'.repeat(50) }); }
  if (mode === 'dict') { const o = {}; for (let i = 0; ; i++) o['k' + i] = [i]; }
  if (mode === 'split') { let t = 'a,'.repeat(5e7); for (;;) t = t.split(',').join(',,'); }
  if (mode === 'alloc') { const keep = []; for (;;) keep.push(new Array(1e6).fill(7)); }
  if (mode === 'loop') { for (;;) { /* never answers */ } }
  if (mode === 'throw') throw new Error('synthetic fault');
  if (mode === 'exit') process.exit(0);
  if (mode === 'priority') return { allow: false, reason: 'judge priority ' + getPriority() };
  return { allow: true };
}
`;
// the same core without runGuarded: an older core.mjs beside a newer shim
const OLD_CORE = `export const evaluate = () => ({ allow: true });
export const localHosts = () => [];
`;

type Shim = { name: string; file: string; input: unknown; env: Record<string, string>; blocked: (o: Record<string, unknown>) => boolean; allowed: (o: Record<string, unknown>) => boolean };
const claudeLike = (o: Record<string, unknown>) => o.decision === 'block' && typeof o.reason === 'string' && o.reason.startsWith('Blocked');
const denyLike = (o: Record<string, unknown>) => {
  const h = o.hookSpecificOutput as Record<string, unknown> | undefined;
  return h?.permissionDecision === 'deny' && String(h.permissionDecisionReason).startsWith('Blocked');
};
const SHIMS: Shim[] = [
  { name: 'claude', file: 'shim-claude.mjs', input: { tool_name: 'Bash', tool_input: { command: 'ls' } }, env: { CB_ROLE: 'builder' },
    blocked: claudeLike, allowed: (o) => Object.keys(o).length === 0 },
  { name: 'codex', file: 'shim-codex.mjs', input: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } }, env: { CB_ROLE: 'builder', CB_AGENT: 'codex' },
    blocked: denyLike, allowed: (o) => Object.keys(o).length === 0 },
  { name: 'agy', file: 'shim-agy.mjs', input: { toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'ls' } }, stepIdx: 1, hookEventName: 'PreToolUse' }, env: { CB_ROLE: 'builder', CB_AGENT: 'agy' },
    blocked: (o) => o.decision === 'deny' || denyLike(o), allowed: (o) => o.decision === 'allow' },
  { name: 'opencode', file: 'shim-opencode.mjs', input: { tool: 'bash', args: { command: 'ls' }, sessionID: 's' }, env: { CB_ROLE: 'builder', CB_AGENT: 'opencode' },
    blocked: claudeLike, allowed: (o) => Object.keys(o).length === 0 },
  { name: 'pi', file: 'shim-pi.mjs', input: { tool: 'bash', input: { command: 'ls' }, cwd: process.cwd() }, env: { CB_ROLE: 'builder', CB_AGENT: 'pi' },
    blocked: claudeLike, allowed: (o) => Object.keys(o).length === 0 },
];

/** A folder holding one shim beside a core.mjs that is `core` (the synthetic one, or the given text); removed after the test. */
function folder(t: { after: (fn: () => void) => void }, shim: string, core = SYNTHETIC) {
  const d = mkdtempSync(join(tmpdir(), 'cb-shim-limits-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  mkdirSync(d, { recursive: true });
  copyFileSync(join(GUARD, shim), join(d, shim));
  copyFileSync(join(GUARD, 'core.mjs'), join(d, 'real-core.mjs'));
  writeFileSync(join(d, 'core.mjs'), core);
  return d;
}
function run(dir: string, s: Shim, extra: Record<string, string>) {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of Object.keys(env)) if (CB_ENV.includes(k.toUpperCase())) delete env[k];
  const started = Date.now();
  const r = spawnSync(process.execPath, [join(dir, s.file)], { input: JSON.stringify(s.input), encoding: 'utf8', env: { ...env, ...s.env, ...extra }, timeout: 30_000 });
  return { status: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr, ms: Date.now() - started };
}
const answer = (r: { stdout: string }) => JSON.parse(r.stdout) as Record<string, unknown>;

for (const s of SHIMS) {
  test(`${s.name}: a core that judges normally still allows (the worker path answers)`, (t) => {
    const r = run(folder(t, s.file), s, { CB_SYN: 'ok' });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(s.allowed(answer(r)), r.stdout);
  });
  for (const mode of ['alloc', 'map', 'set', 'dict', 'split', 'throw', 'exit'] as const) {
    test(`${s.name}: a core that ${{ alloc: 'allocates without bound', map: 'grows a Map without bound', set: 'grows a Set without bound', dict: 'grows a dictionary object without bound', split: 'splits one huge string again and again', throw: 'throws', exit: 'ends its process silently' }[mode]} is a block, exit 0`, (t) => {
      const r = run(folder(t, s.file), s, { CB_SYN: mode });
      assert.equal(r.status, 0, `exit ${r.status} ${r.signal}: ${r.stderr}`);
      assert.ok(s.blocked(answer(r)), r.stdout);
    });
  }
  test(`${s.name}: a core that loops forever is a block at the bound, exit 0`, (t) => {
    const r = run(folder(t, s.file), s, { CB_SYN: 'loop', CB_GUARD_BOUND_MS: '700' });
    assert.equal(r.status, 0, `exit ${r.status} ${r.signal}: ${r.stderr}`);
    assert.ok(s.blocked(answer(r)), r.stdout);
    assert.match(String(JSON.stringify(answer(r))), /did not answer within 700 ms/);
    assert.ok(r.ms < 10_000, `took ${r.ms} ms`);
  });
}

test('a short hook keeps its eight-second judge cap even with a larger environment value', (t) => {
  const s = SHIMS.find(s => s.name === 'agy')!;
  const r = run(folder(t, s.file), s, { CB_SYN: 'loop', CB_GUARD_BOUND_MS: '600000' });
  assert.match(JSON.stringify(answer(r)), /did not answer within 8000 ms/);
  assert.ok(r.ms < 15_000, `took ${r.ms} ms`);
});

test('#5300: a longer installed hook reserves ten seconds and refuses a judge past its cap', (t) => {
  const s = SHIMS.find(s => s.name === 'codex')!;
  const r = run(folder(t, s.file), s, { CB_SYN: 'loop', CB_GUARD_BOUND_MS: '600000' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(s.blocked(answer(r)), r.stdout);
  assert.match(r.stdout, /did not answer within 20000 ms/);
});

test('#5300: a probe past its outer deadline fails staging and leaves the target absent', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'cb-probe-timeout-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const source = join(tmp, 'source');
  const target = join(tmp, 'installed');
  mkdirSync(source);
  copyFileSync(join(GUARD, 'core.mjs'), join(source, 'core.mjs'));
  const marker = JSON.stringify(join(tmp, 'first-probe'));
  const slowFirstProbe = `import * as fixtureFs from 'node:fs';
if (!fixtureFs.existsSync(${marker})) {
  fixtureFs.writeFileSync(${marker}, '');
  await new Promise(resolve => setTimeout(resolve, 40_000));
}
`;
  const shim = 'shim-claude.mjs';
  writeFileSync(join(source, shim), slowFirstProbe + readFileSync(join(GUARD, shim), 'utf8'));
  const result = installGuard(source, target);
  assert.equal(result.ok, false);
  assert.equal(result.probes, 5);
  assert.match(result.failures[0], /ls with tool_name omitted passes:.*ETIMEDOUT/);
  assert.equal(existsSync(target), false);
});

test('a core.mjs with no runGuarded (an older copy) is judged in this process, as before', (t) => {
  for (const s of SHIMS) {
    const r = run(folder(t, s.file, OLD_CORE), s, {});
    assert.equal(r.status, 0, `${s.name}: ${r.stderr}`);
    assert.ok(s.allowed(answer(r)), `${s.name}: ${r.stdout}`);
  }
});

test('a missing core.mjs still blocks (the import-failure block is kept)', (t) => {
  for (const s of SHIMS) {
    const d = folder(t, s.file);
    rmSync(join(d, 'core.mjs'));
    const r = run(d, s, {});
    assert.equal(r.status, 0, `${s.name}: ${r.stderr}`);
    assert.ok(s.blocked(answer(r)), `${s.name}: ${r.stdout}`);
    assert.match(r.stdout, /failed to load core/);
  }
});

test('the real core answers through the worker: a refused command is refused, an ordinary one passes', (t) => {
  const s = SHIMS[0]!;
  const d = mkdtempSync(join(tmpdir(), 'cb-shim-limits-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  for (const f of ['core.mjs', s.file]) copyFileSync(join(GUARD, f), join(d, f));
  const bad = run(d, { ...s, input: { tool_name: 'Bash', tool_input: { command: 'git push --force' } } }, {});
  assert.ok(s.blocked(answer(bad)), bad.stdout);
  assert.match(bad.stdout, /force push/);
  const ok = run(d, s, {});
  assert.ok(s.allowed(answer(ok)), ok.stdout);
});

test('a script on a network path is not read, and the shim answers and exits at once (a stalled share held it 74 s)', (t) => {
  const s = SHIMS[0]!;
  const d = mkdtempSync(join(tmpdir(), 'cb-shim-limits-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  for (const f of ['core.mjs', s.file]) copyFileSync(join(GUARD, f), join(d, f));
  // 192.0.2.7 is TEST-NET-1: nothing answers there
  const r = run(d, { ...s, input: { tool_name: 'Bash', tool_input: { command: 'source //192.0.2.7/s/x.sh; git push --force' } } }, {});
  assert.ok(s.blocked(answer(r)), r.stdout);
  assert.ok(r.ms < 8_000, `took ${r.ms} ms`);
});

test('scriptReader refuses a // and a backslash network path before it touches the file system', () => {
  for (const p of ['//192.0.2.7/s/x.sh', String.raw`\\192.0.2.7\s\x.sh`, '\\\\192.0.2.7/s/x.sh']) {
    let touched = 0;
    const read = scriptReader('/repo', { resolve: (a: string, b: string) => b, statSync: () => { touched++; throw new Error('stalled'); }, readFileSync: () => { touched++; return ''; } });
    assert.throws(() => read(p), /network path/, p);
    assert.equal(touched, 0, p);
  }
  assert.equal(scriptReader('/repo', { resolve: (a: string, b: string) => b, statSync: () => { throw new Error('none'); }, readFileSync: () => '' })('x.sh'), null);
});

test('the real hook environment reaches the judge: a lower-case cb_role counts on Windows', (t) => {
  if (process.platform !== 'win32') return t.skip('the environment is case-sensitive here');
  const s = SHIMS[0]!;
  const d = mkdtempSync(join(tmpdir(), 'cb-shim-limits-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  for (const f of ['core.mjs', s.file]) copyFileSync(join(GUARD, f), join(d, f));
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of Object.keys(env)) if (CB_ENV.includes(k.toUpperCase())) delete env[k];
  const r = spawnSync(process.execPath, [join(d, s.file)], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'gh pr merge 1' } }), encoding: 'utf8', env: { ...env, cb_role: 'builder' }, timeout: 30_000 });
  assert.ok(s.blocked(JSON.parse(r.stdout)), r.stdout);
});

// #6412: on a busy PC the time goes to starting the judge process, not to judging; the judge runs above normal priority so a
// CPU spike delays it less (Windows: no privilege needed; elsewhere raising it needs one, so the judge keeps its priority)
for (const s of SHIMS) {
  test(`${s.name}: the judge runs above normal priority on Windows`, { skip: process.platform !== 'win32' }, (t) => {
    const r = run(folder(t, s.file), s, { CB_SYN: 'priority' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /judge priority -7(?!\d)/);
  });
}

// #6412 (Q4158, Ahmed: "start-up gets its own bound"): on a loaded PC starting the judge process (node and the guard's modules)
// took 5-33 s while judging took 2-5 ms, and the 8 s bound counted both, so ordinary commands were refused. The judge says
// when it has loaded; the judging bound counts from there. Start-up has its own bound, counted from the hook process's own start
// and kept under the agent's hook timeout (a hook that overruns is skipped, which allows), and it still refuses
for (const s of SHIMS) {
  test(`${s.name}: a judge slow to start but quick to judge is not refused by the judging bound`, (t) => {
    const r = run(folder(t, s.file), s, { CB_SYN: 'ok', CB_SYN_START: '1500', CB_GUARD_BOUND_MS: '700' });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(s.allowed(answer(r)), r.stdout);
  });
  test(`${s.name}: a judge that never finishes starting is refused at the start-up bound, exit 0`, (t) => {
    const r = run(folder(t, s.file), s, { CB_SYN: 'ok', CB_SYN_START: 'forever', CB_GUARD_START_MS: '2000' });
    assert.equal(r.status, 0, `exit ${r.status} ${r.signal}: ${r.stderr}`);
    assert.ok(s.blocked(answer(r)), r.stdout);
    assert.match(JSON.stringify(answer(r)), /did not start its judge within 2000 ms/);
    assert.ok(r.ms < 10_000, `took ${r.ms} ms`);
  });
}

test('a judge that loaded and then loops is still refused at the judging bound, not the longer start-up one', (t) => {
  const s = SHIMS[0]!;
  const r = run(folder(t, s.file), s, { CB_SYN: 'loop', CB_SYN_START: '300', CB_GUARD_BOUND_MS: '700' });
  assert.match(JSON.stringify(answer(r)), /did not answer within 700 ms/);
  assert.ok(r.ms < 10_000, `took ${r.ms} ms`);
});

test('CB_GUARD_START_MS can only shorten the start-up bound', (t) => {
  const s = SHIMS[0]!;
  // a longer value is ignored: the shim's own bound (30 s for Claude) stays, so a 1.5 s start passes either way; a hang under
  // a huge value is not waited on longer than the shim's bound (not run here: 30 s)
  const r = run(folder(t, s.file), s, { CB_SYN: 'ok', CB_SYN_START: '1500', CB_GUARD_START_MS: '600000', CB_GUARD_BOUND_MS: '700' });
  assert.ok(s.allowed(answer(r)), r.stdout);
});

test('each shim answers inside its agent\'s hook timeout: start-up bound plus margin stays under it', () => {
  // the hook timeouts this checkout installs or plugins use (install.mjs, opencode-plugin*.js, pi-extension.js); Claude's is
  // its default 60 s, and checkWiring refuses an explicit one under 35 s
  const hook: Record<string, number> = { 'shim-claude.mjs': 35_000, 'shim-codex.mjs': 30_000, 'shim-cursor.mjs': 30_000, 'shim-agy.mjs': 15_000,
    'shim-opencode.mjs': 15_000, 'shim-pi.mjs': 15_000 };
  for (const [file, timeout] of Object.entries(hook)) {
    const bound = startBound(file);
    assert.equal(judgeBound(file), Math.max(8_000, timeout - 10_000), file);
    assert.ok(bound >= 12_000, `${file}: a start-up bound of ${bound} ms is no better than before`);
    assert.ok(bound + 3_000 <= timeout, `${file}: ${bound} ms leaves under 3 s before the ${timeout} ms hook timeout`);
  }
  assert.equal(startBound('shim-unknown.mjs'), 12_000, 'a shim not named here gets the shortest bound');
  assert.equal(judgeBound('shim-unknown.mjs'), 8_000);
});

test('checkWiring refuses a Claude hook timeout under 35 s: the start-up bound (30 s) must fit under it', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'cb-shim-timeout-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const target = join(tmp, 'guard');
  assert.equal(installGuard(GUARD, target).ok, true);
  const problems = (timeout: number) => {
    const f = join(tmp, `settings-${timeout}.json`);
    const command = `"${process.execPath}" "${join(target, 'shim-claude.mjs')}"`;
    writeFileSync(f, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash|PowerShell', hooks: [{ type: 'command', command, timeout }] }] } }));
    return checkWiring(f, target, { platform: 'win32', probes: false }).problems.join('\n');
  };
  assert.match(problems(30), /timeout 30 s is too short/);
  assert.doesNotMatch(problems(35), /too short/);
});
