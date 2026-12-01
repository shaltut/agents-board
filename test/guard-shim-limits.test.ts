// #5208: a crash or an overrun inside a guard shim must be a block, never a skipped hook. Claude Code and the other CLIs run
// a command when a hook dies with an exit other than the block code or runs past its timeout, so every shim judges in a
// worker thread (core.runGuarded) with heap and stack limits and a wall-clock bound. Pure: no database, no agent CLI.
// Each shim runs for real beside a synthetic core.mjs that allocates without bound, loops forever, throws, or exits its thread.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scriptReader } from '../kit/guard/core.mjs';

const GUARD = fileURLToPath(new URL('../kit/guard/', import.meta.url));
const CB_ENV = ['CB_ROLE', 'CB_AGENT', 'CB_PROTECTED_BRANCHES', 'CB_ALLOW_ASK', 'CB_SYN', 'CB_SYN_PARENT_MS', 'CB_SYN_START_MS', 'CB_SYN_JUDGE_MS', 'CB_GUARD_BOUND_MS'];

// the synthetic core: the real runGuarded and helpers, an evaluate that misbehaves as CB_SYN says
const SYNTHETIC = `import * as real from './real-core.mjs';
export const { runGuarded, localHosts, editTargets, editPathForms, scriptReader } = real;
// (#5300) a slow machine: a blocking sleep (no CPU, so shims run side by side) while the hook process loads the core, while
// the judge child loads it, and while the child judges
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(ms));
const inChild = process.argv.includes('--cb-guard-child');
if (!inChild && process.env.CB_SYN_PARENT_MS) sleep(process.env.CB_SYN_PARENT_MS);
if (inChild && process.env.CB_SYN_START_MS) sleep(process.env.CB_SYN_START_MS);
export function evaluate() {
  const mode = process.env.CB_SYN;
  if (process.env.CB_SYN_JUDGE_MS) sleep(process.env.CB_SYN_JUDGE_MS);
  if (mode === 'map') { const m = new Map(); for (let i = 0; ; i++) m.set('k' + i, { i }); }
  if (mode === 'set') { const m = new Set(); for (let i = 0; ; i++) m.add({ i, s: 'x'.repeat(50) }); }
  if (mode === 'dict') { const o = {}; for (let i = 0; ; i++) o['k' + i] = [i]; }
  if (mode === 'split') { let t = 'a,'.repeat(5e7); for (;;) t = t.split(',').join(',,'); }
  if (mode === 'alloc') { const keep = []; for (;;) keep.push(new Array(1e6).fill(7)); }
  if (mode === 'loop') { for (;;) { /* never answers */ } }
  if (mode === 'throw') throw new Error('synthetic fault');
  if (mode === 'exit') process.exit(0);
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
function hookEnv(s: Shim, extra: Record<string, string>) {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of Object.keys(env)) if (CB_ENV.includes(k.toUpperCase())) delete env[k];
  return { ...env, ...s.env, ...extra };
}
function run(dir: string, s: Shim, extra: Record<string, string>) {
  const started = Date.now();
  const r = spawnSync(process.execPath, [join(dir, s.file)], { input: JSON.stringify(s.input), encoding: 'utf8', env: hookEnv(s, extra), timeout: 30_000 });
  return { status: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr, ms: Date.now() - started };
}
const answer = (r: { stdout: string }) => JSON.parse(r.stdout) as Record<string, unknown>;
// A row that the clock decides says nothing about the bounds on a machine too loaded to start a hook quickly (a loaded runner took
// over 7 s: job 18906). Such a failure is a skip that says so; on a quick machine it stays a failure.
const SLOW_MS = 1500;
type Ctx = { after: (fn: () => void) => void; skip: (why: string) => void };
async function unlessLoaded(t: Ctx, row: () => void | Promise<void>) {
  const trivial = () => run(folder(t, SHIMS[0]!.file), SHIMS[0]!, { CB_SYN: 'ok' }).ms;
  const before = trivial();
  try { await row(); } catch (e) {
    const ms = Math.max(before, trivial());
    if (ms < SLOW_MS) throw e;
    t.skip(`loaded machine: a trivial hook run takes ${ms} ms, so this row cannot be judged (${String(e).split('\n')[0]!.slice(0, 160)})`);
  }
}
/** Every shim's real hook run at the same time (the timing rows sleep, so they do not slow each other), each checked. */
async function everyShim(t: { after: (fn: () => void) => void }, extra: Record<string, string>, check: (s: Shim, r: ReturnType<typeof run>) => void) {
  await Promise.all(SHIMS.map((s) => {
    const dir = folder(t, s.file);
    const started = Date.now();
    return new Promise<void>((done, failed) => {
      const child = execFile(process.execPath, [join(dir, s.file)], { encoding: 'utf8', env: hookEnv(s, extra), timeout: 30_000 }, (e, stdout, stderr) => {
        try {
          check(s, { status: child.exitCode, signal: child.signalCode, stdout, stderr, ms: Date.now() - started });
          done();
        } catch (x) { failed(x); }
      });
      child.stdin!.end(JSON.stringify(s.input));
    });
  }));
}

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
    // either bound may be the one that fires: a child slower than 700 ms to start never reaches its judging bound
    assert.match(String(JSON.stringify(answer(r))), /did not (answer|start judging) within 700 ms/);
    assert.ok(r.ms < 20_000, `took ${r.ms} ms`);
  });
}

test('the bound can be made shorter by CB_GUARD_BOUND_MS but never longer than 8 s', (t) => unlessLoaded(t, () => {
  const s = SHIMS[0]!;
  const r = run(folder(t, s.file), s, { CB_SYN: 'loop', CB_GUARD_BOUND_MS: '600000' });
  assert.match(JSON.stringify(answer(r)), /did not answer within 8000 ms/);
  assert.ok(r.ms < 15_000, `took ${r.ms} ms`);
}));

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

test('the real core answers through the worker: a refused command is refused, an ordinary one passes', (t) => unlessLoaded(t, () => {
  const s = SHIMS[0]!;
  const d = mkdtempSync(join(tmpdir(), 'cb-shim-limits-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  for (const f of ['core.mjs', s.file]) copyFileSync(join(GUARD, f), join(d, f));
  const bad = run(d, { ...s, input: { tool_name: 'Bash', tool_input: { command: 'git push --force' } } }, {});
  assert.ok(s.blocked(answer(bad)), bad.stdout);
  assert.match(bad.stdout, /force push/);
  const ok = run(d, s, {});
  assert.ok(s.allowed(answer(ok)), ok.stdout);
}));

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

// #5300: the start of the judge child (node and core.mjs loading) is not the judging. A loaded machine can spend seconds starting, and
// that must not eat the judging bound; a child that never starts or never finishes is still stopped.
// 15 s is the shortest hook timeout (agy's, the OpenCode and Pi plugins' spawn, the least doctor accepts for Claude): a
// shim that has not answered by then is skipped, so every row here must be done before it.
const HOOK_MS = 15_000;
test('every shim: a slow start and a slow judge, each inside its own bound, answer: the 8 s total of PR 343 refused this', (t) => unlessLoaded(t, () =>
  everyShim(t, { CB_SYN: 'ok', CB_SYN_START_MS: '3500', CB_SYN_JUDGE_MS: '5500' }, (s, r) => {
    assert.equal(r.status, 0, `${s.name}: ${r.stderr}`);
    assert.ok(s.allowed(answer(r)), `${s.name}: ${r.stdout}`);
    assert.ok(r.ms > 8_500 && r.ms < HOOK_MS, `${s.name} took ${r.ms} ms`);
  })));

test('every shim: a judge child that never finishes loading is stopped at the start bound', (t) => unlessLoaded(t, () =>
  everyShim(t, { CB_SYN: 'ok', CB_SYN_START_MS: '25000' }, (s, r) => {
    assert.ok(s.blocked(answer(r)), `${s.name}: ${r.stdout}`);
    assert.match(r.stdout, /did not start judging within 6000 ms/, s.name);
    assert.ok(r.ms < 11_000, `${s.name} took ${r.ms} ms`);
  })));

test('every shim: a judge child that never finishes judging is stopped at the judging bound', (t) => unlessLoaded(t, () =>
  everyShim(t, { CB_SYN: 'ok', CB_SYN_START_MS: '2000', CB_SYN_JUDGE_MS: '25000' }, (s, r) => {
    assert.ok(s.blocked(answer(r)), `${s.name}: ${r.stdout}`);
    assert.match(r.stdout, /did not answer within 8000 ms of starting to judge/, s.name);
    assert.ok(r.ms > 9_500 && r.ms < HOOK_MS, `${s.name} took ${r.ms} ms`);
  })));

// the hook's timeout runs from the start of the shim's own process, so a slow start of that process counts too
test('every shim: a slow hook process and a slow child, then a judge that hangs, refuse before the hook timeout', (t) => unlessLoaded(t, () =>
  everyShim(t, { CB_SYN: 'ok', CB_SYN_PARENT_MS: '4000', CB_SYN_START_MS: '4000', CB_SYN_JUDGE_MS: '25000' }, (s, r) => {
    assert.ok(r.ms < HOOK_MS, `${s.name} took ${r.ms} ms`);
    assert.ok(s.blocked(answer(r)), `${s.name}: ${r.stdout}`);
    assert.match(r.stdout, /did not answer within 13000 ms of the hook's start/, s.name);
  })));

test('every shim: a slow hook process, then a child that never loads, refuse before the hook timeout', (t) => unlessLoaded(t, () =>
  everyShim(t, { CB_SYN: 'ok', CB_SYN_PARENT_MS: '10000', CB_SYN_START_MS: '25000' }, (s, r) => {
    assert.ok(r.ms < HOOK_MS, `${s.name} took ${r.ms} ms`);
    assert.ok(s.blocked(answer(r)), `${s.name}: ${r.stdout}`);
    assert.match(r.stdout, /did not answer within 13000 ms of the hook's start/, s.name);
  })));

test('a shim without the start mark keeps the single bound from the spawn', async (t) => {
  const d = mkdtempSync(join(tmpdir(), 'cb-shim-limits-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const quick = join(d, 'quick.mjs'), slow = join(d, 'slow.mjs');
  writeFileSync(quick, "process.stdout.write('{}');\n");
  writeFileSync(slow, "const t = Date.now(); while (Date.now() - t < 5000);\nprocess.stdout.write('{}');\n");
  const { runGuarded } = await import('../kit/guard/core.mjs');
  const block = (reason: string) => ({ decision: 'block', reason });
  assert.deepEqual(await runGuarded(quick, '{}', block, {}), {});
  const out = await runGuarded(slow, '{}', block, { CB_GUARD_BOUND_MS: '700' }) as { decision?: string; reason?: string };
  assert.equal(out.decision, 'block');
  assert.match(out.reason ?? '', /did not answer within 700 ms,/);
});
