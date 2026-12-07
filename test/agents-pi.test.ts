// The Pi adapter (#4964 slice 2): launch argv and env, model and effort checks, herdr-backed deliver/isAlive/close,
// prestart guard/version/settings checks (fail closed by name), and cb doctor/models compatibility. Pure: no DB.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PI_DEFAULT_SESSION_DIR, PI_EXTENSION_PATH, PI_MODEL, PI_TOOLS, PI_VERSION,
  checkPiModel, createPiAdapter, herdrRunner, piAdapter,
} from '../cli/agents/pi.ts';
import { execFile } from 'node:child_process';
import { ADAPTERS, AGENT_KINDS, INSTALLED, defaultModelFor, getAdapter, isAgentKind } from '../cli/agents/index.ts';
import { EFFORTS } from '../cli/agents/effort.ts';
import { NO_PROMPT_ENV } from '../cli/agents/env.ts';
import { PI_PROJECT_FILES, piRefusal, seatRefusal } from '../cli/agents/seat-prestart.ts';
import { launchFor, startOne, type Launch, type Runner } from '../cli/squad-up.ts';
import { herdrNameForPane, namelessDead } from '../cli/relay-seat.ts';
import { agentFlagsReport, launchFlags } from '../cli/agent-flags.ts';
import { LIST_ARGS, parseModels } from '../cli/models.ts';
import type { LaunchInput, SeatHandle } from '../cli/agents/types.ts';

type Call = [string | null, string[], number | undefined];
const recorder = (res: { status: number | null; stdout?: string; stderr?: string; error?: Error } = { status: 0 }) => {
  const calls: Call[] = [];
  return { calls, run: (m: string | null, a: string[], t?: number) => { calls.push([m, a, t]); return res; } };
};
const seat = (extra: Partial<SeatHandle> = {}): SeatHandle => ({ machine: 'testbox', pane: 'p1', herdrName: 'demo-b1-m', agent: 'pi', ...extra });
const input = (extra: Partial<LaunchInput> = {}): LaunchInput =>
  ({ name: 'demo-B1@m', role: 'builder', repo: 'main', agent: 'pi', model: 'anthropic/claude-sonnet-4-5', board: 'C:/w/board', cwd: 'C:/w/x', ...extra });

test('registry: pi resolves to piAdapter, is installed, needs no CB_MCP_GATE_OK, and has no default model', () => {
  assert.ok(AGENT_KINDS.includes('pi'));
  assert.ok(INSTALLED.has('pi'));
  assert.equal(isAgentKind('pi'), true);
  assert.equal(ADAPTERS.pi, piAdapter);
  assert.equal(getAdapter('pi', { env: {} }), piAdapter);
  assert.throws(() => getAdapter('pi', { installed: new Set(['claude'] as const), env: {} }), /agent "pi" is not installed yet/);
  assert.equal(piAdapter.kind, 'pi');
  assert.equal(piAdapter.relayStart, 'pane-prestart');
  assert.equal(piAdapter.mcpGate, null);
  for (const r of ['builder', 'lead', 'reviewer', 'qa']) assert.equal(defaultModelFor('pi', r), null);
});

test('buildLaunch: exact argv, no-prompt + offline env, Claude-only env stripped, prestart required', () => {
  const spec = piAdapter.buildLaunch(input({
    effort: 'high',
    env: {
      GITHUB_PERSONAL_ACCESS_TOKEN: 'drop',
      CLAUDE_CODE_MESSAGING_SOCKET: 'drop',
      ANTHROPIC_API_KEY: 'drop',
      anthropic_auth_token: 'drop',
      CLAUDECODE: '1',
      CB_ROLE: 'builder',
      CB_AGENT: 'pi',
      CB_PROTECTED_BRANCHES: 'main',
    },
  }));
  assert.equal(spec.kind, 'pi');
  assert.deepEqual(spec.args, [
    '--no-mcp',
    '-e', PI_EXTENSION_PATH,
    '--no-approve', '--no-skills', '--no-prompt-templates',
    '--tools', PI_TOOLS,
    '--session-dir', PI_DEFAULT_SESSION_DIR,
    '--model', 'anthropic/claude-sonnet-4-5',
    '--thinking', 'high',
  ]);
  assert.ok(!spec.args.includes('-ne') && !spec.args.includes('--no-extensions'), 'no -ne so global extensions (key rotation, Q3277) load');
  assert.equal('PI_CODING_AGENT_DIR' in spec.env, false, 'production launch uses the owner\'s default ~/.pi/agent (Q3277)');
  assert.deepEqual(spec.env, {
    ...NO_PROMPT_ENV,
    CB_ROLE: 'builder',
    CB_AGENT: 'pi',
    CB_PROTECTED_BRANCHES: 'main',
    PI_OFFLINE: '1',
  });
  assert.deepEqual(spec.prestart, { args: [] });
  assert.ok(!spec.args.includes('powershell') && !PI_TOOLS.split(',').includes('powershell'), 'powershell is never enabled');
});

test('buildLaunch: empty model omits --model, absent effort omits --thinking, --session-dir is always the default outside the repo', () => {
  const spec = piAdapter.buildLaunch(input({ model: '', effort: undefined, env: { PI_CODING_AGENT_SESSION_DIR: '/tmp/ignored' } }));
  assert.ok(!spec.args.includes('--model'));
  assert.ok(!spec.args.includes('--thinking'));
  assert.equal(spec.args[spec.args.indexOf('--session-dir') + 1], PI_DEFAULT_SESSION_DIR);
});

test('model checks: provider/model required; bare Claude aliases and malformed names throw', () => {
  for (const ok of ['', 'anthropic/claude-sonnet-4-5', 'openai/gpt-5.4', 'openrouter/anthropic/claude-3.5-sonnet:free', 'google-gemini-cli/gemini-2.5-pro']) {
    assert.doesNotThrow(() => checkPiModel(ok), ok);
    if (ok) assert.ok(PI_MODEL.test(ok), ok);
  }
  for (const bad of ['opus', 'sonnet', 'haiku', 'fable', 'claude-sonnet-4-5', 'bad provider/m', 'Anthropic/m', 'a/', '/m', 'a/b;rm']) {
    assert.throws(() => piAdapter.buildLaunch(input({ model: bad })), /provider\/model|Claude alias/i, bad);
  }
});

test('effort checks: off through max accepted, anything else rejected by name', () => {
  assert.deepEqual(EFFORTS.pi, ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  for (const e of EFFORTS.pi!) {
    const a = piAdapter.buildLaunch(input({ effort: e })).args;
    assert.equal(a[a.indexOf('--thinking') + 1], e);
  }
  for (const bad of ['ultra', 'High', 'high --no-mcp']) {
    assert.throws(() => piAdapter.buildLaunch(input({ effort: bad })), /pi seat demo-B1@m: effort must be one of/);
  }
});

test('mcpOff: --no-mcp turns built-in MCP off per run, so mcpGate is null (global extensions stay on per Q3277)', () => {
  const m = piAdapter.mcpOff('C:/w/board');
  assert.deepEqual([m.args, m.env, piAdapter.mcpGate], [['--no-mcp'], {}, null]);
  assert.ok(m.note.length > 10);
});

test('deliver, isAlive, readStatus, close, quota: herdr-backed like codex/agy; close sends /quit; quota stays off', async () => {
  const { calls, run } = recorder();
  const a = createPiAdapter(run);
  await a.deliver(seat({ herdr: 'macbook' }), 'hello pi');
  assert.deepEqual(calls, [['macbook', ['agent', 'prompt', 'demo-b1-m', 'hello pi', '--wait', '--until', 'working', '--until', 'blocked', '--timeout', '10000'], 15_000]]);

  const fail = recorder({ status: 1, stderr: 'agent_blocked' });
  await assert.rejects(createPiAdapter(fail.run).deliver(seat(), 'SECRET-BODY'), (e: Error) =>
    /agent_blocked/.test(e.message) && !/SECRET-BODY/.test(e.message));
  await assert.rejects(a.deliver(seat({ herdrName: undefined }), 'x'), /no herdr name/);

  assert.equal(await createPiAdapter(recorder({ status: 0 }).run).isAlive(seat()), true);
  assert.equal(await createPiAdapter(recorder({ status: 1, stderr: 'agent_not_found' }).run).isAlive(seat()), false);
  assert.equal(await createPiAdapter(recorder({ status: 1, stderr: 'transient' }).run).isAlive(seat()), true);
  assert.equal(await createPiAdapter(recorder({ status: 0 }).run).isAlive(seat({ herdrName: undefined })), false);

  assert.deepEqual(await a.readStatus(seat(), { agent_status: 'idle' }), { state: 'idle', safeToClose: true });
  assert.deepEqual(await a.readStatus(seat(), { agent_status: 'done' }), { state: 'done', safeToClose: true });
  assert.deepEqual(await a.readStatus(seat(), { agent_status: 'working' }), { state: 'working', safeToClose: false });
  assert.deepEqual(await a.readStatus(seat(), null), { state: 'unknown', safeToClose: false });

  const closeRec = recorder();
  assert.equal(await createPiAdapter(closeRec.run).close(seat({ herdr: 'macbook' }), closeRec.run), 'sent');
  assert.deepEqual(closeRec.calls[0]?.slice(0, 2), ['macbook', ['agent', 'prompt', 'demo-b1-m', '/quit']]);
  assert.equal(await a.close(seat({ herdrName: undefined }), closeRec.run), 'failed');
  assert.equal(await a.close(seat(), () => ({ status: 1 })), 'failed');

  assert.equal(a.detectQuotaStop(seat(), null, 'out of credits'), null);
  assert.equal(a.atQuotaBanner('out of credits'), false);
});

test('#5158: Pi waits for activity; stalled or timed-out pastes are unconfirmed, never pasted twice', async () => {
  // under one part's cap (#6667: a longer text goes in parts, test/herdr-prompt.test.ts)
  const text = '[Agents Board]\nMessage from builder: ' + 'synthetic body '.repeat(700) + '\nAct on this when needed.';
  for (const routing of [null, 'macbook']) for (const reason of ['stalled', 'timeout'] as const) {
    const calls: Call[] = [];
    const run: Runner = (m, args, ms) => {
      calls.push([m, args, ms]);
      assert.equal(args[1], 'prompt', 'no Enter, re-paste or other live operation after uncertainty');
      // Herdr without --wait reports only the write; --wait exposes the missing activity.
      return args.includes('--wait') ? { status: 1, stderr: JSON.stringify({ error: { code: reason === 'stalled' ? 'agent_prompt_stalled' : 'timeout' } }) }
        : { status: 0 };
    };
    const result = await createPiAdapter(run).deliver(seat({ herdr: routing }), text);
    assert.deepEqual(result, { unconfirmed: reason });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], routing);
    assert.equal(calls[0][1][3], text, 'multi-line/long board text stays intact');
  }
  const timed = recorder({ status: null, error: Object.assign(new Error('spawn timed out'), { code: 'ETIMEDOUT' }) });
  assert.deepEqual(await createPiAdapter(timed.run).deliver(seat(), text), { unconfirmed: 'timeout' });
  assert.equal(timed.calls.length, 1);
});

test('#5158: an already-working Pi accepts a steer without waiting for idle or requiring a new turn', async () => {
  const calls: Call[] = [];
  const run: Runner = (m, args, ms) => {
    calls.push([m, args, ms]);
    // Herdr can satisfy working immediately for a steer; waiting for idle would wait for the whole current turn.
    assert.ok(args.includes('--wait'));
    assert.deepEqual(args.slice(5, 9), ['--until', 'working', '--until', 'blocked']);
    assert.ok(!args.includes('idle'));
    return { status: 0, stdout: JSON.stringify({ result: { agent: { agent_status: 'working' } } }) };
  };
  assert.equal(await createPiAdapter(run).deliver(seat(), 'synthetic steer'), undefined);
  assert.equal(calls.length, 1);
});

test('#5158: only herdr stall/timeout codes are unconfirmed; other refusals still throw', async () => {
  const stdout = recorder({ status: 1, stdout: JSON.stringify({ error: { code: 'agent_prompt_stalled' } }) });
  assert.deepEqual(await createPiAdapter(stdout.run).deliver(seat(), 'synthetic body'), { unconfirmed: 'stalled' });
  const other = recorder({ status: 1, stderr: 'invalid option: timeout' });
  await assert.rejects(createPiAdapter(other.run).deliver(seat(), 'synthetic body'), /herdr agent prompt failed/);
  assert.equal(other.calls.length, 1);
});

test('#5168: herdr log lines around stall/timeout JSON never turn an uncertain submission into a retry', async () => {
  for (const code of ['agent_prompt_stalled', 'timeout']) for (const stream of ['stderr', 'stdout']) {
    for (const output of [
      `herdr: waiting for connection\n${JSON.stringify({ error: { code } })}\n`,
      `${JSON.stringify({ error: { code } }, null, 2)}\r\nherdr: connection closed\r\n`,
    ]) {
      const rec = recorder({ status: 1, [stream]: output });
      assert.deepEqual(await createPiAdapter(rec.run).deliver(seat(), 'synthetic body'),
        { unconfirmed: code === 'timeout' ? 'timeout' : 'stalled' }, `${stream}: ${output}`);
      assert.equal(rec.calls.length, 1, 'only one submission');
    }
  }
});

test('relay-seat: pi is HERDR_NAMED so a nameless pi relay reads dead and herdrNameForPane matches kind pi', () => {
  assert.equal(namelessDead('pi', undefined), true);
  assert.equal(namelessDead('pi', 'demo-b1-pc'), false);
  const list = { result: { agents: [{ name: 'demo-b1-pc', pane_id: 'w2:p3', agent: 'pi' }] } };
  assert.equal(herdrNameForPane(list, 'w2:p3', 'pi'), 'demo-b1-pc');
  assert.equal(herdrNameForPane(list, 'w2:p3', 'codex'), null);
});

test('static specs: guardInstallSpec, userRulesFile, instructionMapping, trustSpec, disableAskSpec', () => {
  const g = piAdapter.guardInstallSpec('C:/w/board/', 'win32');
  assert.equal(g.targetPath, PI_EXTENSION_PATH);
  assert.equal(g.shimFile, 'C:/w/board/kit/guard/shim-pi.mjs');
  assert.equal(g.matchers.win32, '.*');
  assert.equal(piAdapter.userRulesFile('/h', {}), join('/h', '.pi', 'agent', 'AGENTS.md'));
  assert.equal(piAdapter.userRulesFile('/h', { PI_CODING_AGENT_DIR: '/custom/pi' }), join('/custom/pi', 'AGENTS.md'));
  assert.deepEqual(piAdapter.instructionMapping(input()).nativeFiles, ['AGENTS.md', 'CLAUDE.md', '~/.pi/agent/AGENTS.md']);
  assert.equal(piAdapter.trustSpec(['/r'], 'win32').preseed, undefined);
  assert.equal(piAdapter.disableAskSpec().mechanism, 'hook');
});

test('prestart: real checkout without slice 1 kit/guard Pi files refuses a Pi seat by name', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cb-pi-real-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { CB_ROLE: 'builder', CB_AGENT: 'pi' } as NodeJS.ProcessEnv;
  const why = seatRefusal('pi', 'pc', 'w1:p1', env, root, root, process.platform);
  assert.ok(why !== null, 'must refuse while the Pi guard is not installed');
  assert.match(why, /pi-extension\.js|shim-pi\.mjs|Pi guard/i);
});

const TEMPLATE = `// synthetic pi guard extension\nconst NODE = "__CB_NODE__";\nconst SHIM = "__CB_SHIM__";\nexport default function (pi) {\n  pi.on('tool_call', () => ({ block: true }));\n  pi.on('user_bash', () => ({ result: { exitCode: 1 } }));\n}\n`;
const SHIM_BYTES = '// synthetic shim-pi.mjs\n';
const CORE_BYTES = '// synthetic core.mjs\n';

function piWorld(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'cb-pi-prestart-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const kit = join(root, 'kit'), home = join(root, 'home'), guard = join(home, '.claude-board', 'guard'), piAgent = join(home, '.pi', 'agent'), ws = join(root, 'ws');
  for (const d of [kit, guard, piAgent, ws]) mkdirSync(d, { recursive: true });
  writeFileSync(join(kit, 'core.mjs'), CORE_BYTES);
  writeFileSync(join(kit, 'shim-pi.mjs'), SHIM_BYTES);
  writeFileSync(join(kit, 'pi-extension.js'), TEMPLATE);
  writeFileSync(join(guard, 'core.mjs'), CORE_BYTES);
  writeFileSync(join(guard, 'shim-pi.mjs'), SHIM_BYTES);
  const installedShim = join(guard, 'shim-pi.mjs');
  const installedExt = join(guard, 'pi-extension.js');
  writeFileSync(installedExt, TEMPLATE.replace('"__CB_NODE__"', JSON.stringify(process.execPath)).replace('"__CB_SHIM__"', JSON.stringify(installedShim)));
  const env = { CB_ROLE: 'builder', CB_AGENT: 'pi', PI_CODING_AGENT_DIR: piAgent } as NodeJS.ProcessEnv;
  const okVersion = () => ({ ok: true as const, version: PI_VERSION });
  // Real lstatSync inside the temp root; ignore the host OS's real ~/.agents/skills above tmpdir() on Windows.
  const rootPrefix = (process.platform === 'win32' ? root.toLowerCase() : root);
  const isolatedLstat = (p: string) => {
    const norm = process.platform === 'win32' ? p.toLowerCase() : p;
    if (norm !== rootPrefix && !norm.startsWith(rootPrefix + '\\') && !norm.startsWith(rootPrefix + '/')) {
      const e: any = new Error('ENOENT'); e.code = 'ENOENT'; throw e;
    }
    return lstatSync(p);
  };
  return { root, kit, home, guard, piAgent, ws, installedShim, installedExt, env, okVersion, isolatedLstat };
}

test('piRefusal: passes only when guard extension, shim, core, version, project folder and settings all check out; fails closed by name otherwise', (t) => {
  const w = piWorld(t);
  const check = (o: { env?: NodeJS.ProcessEnv; cwd?: string; probeVersion?: () => { ok: true; version: string } | { ok: false; error: string } } = {}) =>
    piRefusal(o.env ?? w.env, o.cwd ?? w.ws, w.home, process.platform, { kit: w.kit, probeVersion: o.probeVersion ?? w.okVersion, lstat: w.isolatedLstat });

  assert.equal(check(), null, 'valid installed guard + version + clean settings passes');

  // project-local .pi files in the seat folder are refused (full Pi 1.7.0 trust-manager.js list; .pi/packages is not read by Pi)
  assert.deepEqual([...PI_PROJECT_FILES], ['settings.json', 'mcp.json', 'extensions', 'skills', 'prompts', 'themes', 'SYSTEM.md', 'APPEND_SYSTEM.md']);
  const localPi = join(w.ws, '.pi');
  mkdirSync(localPi, { recursive: true });
  for (const name of PI_PROJECT_FILES) {
    const p = join(localPi, name);
    if (name.includes('.')) writeFileSync(p, name.endsWith('.json') ? '{}' : 'prompt'); else mkdirSync(p);
    assert.match(check() ?? '', new RegExp(`project-local Pi files \\(\\.pi/${name.replace('.', '\\.')}\\)`), name);
    rmSync(p, { recursive: true, force: true });
  }
  mkdirSync(join(localPi, 'packages'));
  assert.equal(check(), null, '.pi/packages alone is never read by Pi 1.7.0');
  rmSync(join(localPi, 'packages'), { recursive: true, force: true });
  assert.equal(check(), null, 'empty .pi dir without trust-requiring entries passes');
  rmSync(localPi, { recursive: true, force: true });

  // wrong Pi version or missing binary
  assert.match(check({ probeVersion: () => ({ ok: true, version: '1.8.0' }) }) ?? '', /1\.8\.0.*1\.7\.0/);
  assert.match(check({ probeVersion: () => ({ ok: false, error: 'not found on PATH' }) }) ?? '', /pi.*not found on PATH|not installed/i);

  // Pi settings.json with shellCommandPrefix, shellPath, invalid JSON, or duplicate keys
  const settings = join(w.piAgent, 'settings.json');
  writeFileSync(settings, JSON.stringify({ theme: 'dark' }));
  assert.equal(check(), null, 'ordinary settings pass');
  writeFileSync(settings, JSON.stringify({ shellCommandPrefix: 'sh -c' }));
  assert.match(check() ?? '', /shellCommandPrefix/);
  writeFileSync(settings, JSON.stringify({ shellPath: '/bin/sh' }));
  assert.match(check() ?? '', /shellPath/);
  writeFileSync(settings, '{ bad json');
  assert.match(check() ?? '', /settings\.json.*invalid JSON|cannot parse/i);
  writeFileSync(settings, '{"theme":"a","theme":"b"}');
  assert.match(check() ?? '', /repeats the key "theme"/);
  rmSync(settings);
  assert.equal(check(), null);

  // tampered core.mjs
  writeFileSync(join(w.guard, 'core.mjs'), '// tampered\n');
  assert.match(check() ?? '', /shim-pi\.mjs|core\.mjs|does not match/i);
  writeFileSync(join(w.guard, 'core.mjs'), CORE_BYTES);
  assert.equal(check(), null);

  // tampered shim-pi.mjs
  writeFileSync(w.installedShim, '// tampered\n');
  assert.match(check() ?? '', /shim-pi\.mjs|core\.mjs|does not match/i);
  writeFileSync(w.installedShim, SHIM_BYTES);
  assert.equal(check(), null);

  // tampered pi-extension.js (even a comment added)
  writeFileSync(w.installedExt, TEMPLATE.replace('"__CB_NODE__"', JSON.stringify(process.execPath)).replace('"__CB_SHIM__"', JSON.stringify(w.installedShim)) + '// extra\n');
  assert.match(check() ?? '', /pi-extension\.js.*does not match/i);

  // missing pi-extension.js
  rmSync(w.installedExt);
  assert.match(check() ?? '', /no Pi guard extension.*pi-extension\.js/i);
});

test('piRefusal (#5001): case variants, .pi junction, dangling junction, symlinked settings.json, ancestor .agents/skills, and named EACCES/EPERM refusals', (t) => {
  const w = piWorld(t);
  const deepWs = join(w.root, 'parent', 'sub', 'ws');
  mkdirSync(deepWs, { recursive: true });
  const check = (o: Parameters<typeof piRefusal>[4] & { cwd?: string; env?: NodeJS.ProcessEnv } = {}) =>
    piRefusal(o.env ?? w.env, o.cwd ?? deepWs, w.home, process.platform, { kit: w.kit, probeVersion: w.okVersion, lstat: w.isolatedLstat, ...o });

  assert.equal(check(), null, 'clean nested seat folder passes');

  // case variants of .pi project files
  const localPi = join(deepWs, '.pi');
  mkdirSync(localPi, { recursive: true });
  for (const variant of ['SETTINGS.JSON', 'System.md', 'Append_System.md', 'Skills', 'Extensions']) {
    const p = join(localPi, variant);
    if (variant.includes('.')) writeFileSync(p, '{}'); else mkdirSync(p);
    const why = check() ?? '';
    assert.match(why, /project-local Pi files.*remove \.pi\/.*clean worktree/i, `case variant ${variant}`);
    rmSync(p, { recursive: true, force: true });
  }
  rmSync(localPi, { recursive: true, force: true });

  // case-variant readdir branch (covers case-sensitive Linux/macOS where exact lstat returns ENOENT, plus readdir EACCES)
  const enoent = () => { const e: any = new Error('ENOENT'); e.code = 'ENOENT'; return e; };
  const errCode = (code: string) => { const e: any = new Error(code); e.code = code; return e; };
  const onlyPiDir = (p: string) => { if (p === localPi) return { isSymbolicLink: () => false }; throw enoent(); };
  assert.match(
    check({ lstat: onlyPiDir, readdir: () => ['System.md'] }) ?? '',
    /project-local Pi files \(\.pi\/System\.md\): remove \.pi\/System\.md.*clean worktree/,
    'readdir catches case variant on case-sensitive FS',
  );
  assert.match(
    check({ lstat: onlyPiDir, readdir: () => { throw errCode('EACCES'); } }) ?? '',
    /cannot read project \.pi folder \(EACCES\): fix the permissions.*clean worktree/,
    'readdir EACCES refuses by name with next step',
  );

  // .pi junction to an external folder holding a trust-requiring file
  const targetDir = join(w.root, 'ext-pi-target');
  mkdirSync(targetDir, { recursive: true });
  writeFileSync(join(targetDir, 'SYSTEM.md'), 'override');
  symlinkSync(targetDir, localPi, process.platform === 'win32' ? 'junction' : 'dir');
  assert.match(check() ?? '', /project-local Pi files \(\.pi\/SYSTEM\.md\): remove \.pi\/SYSTEM\.md.*clean worktree/i, '.pi junction to folder with SYSTEM.md');
  rmSync(localPi, { recursive: true, force: true });

  // dangling .pi junction (points to a target that does not exist)
  const missingTarget = join(w.root, 'does-not-exist-target');
  symlinkSync(missingTarget, localPi, process.platform === 'win32' ? 'junction' : 'dir');
  assert.match(check() ?? '', /unusable \.pi link.*remove the broken \.pi link.*clean worktree/i, 'dangling .pi junction');
  rmSync(localPi, { recursive: true, force: true });

  // symlinked settings.json (real target and dangling target; skip only if OS blocks file symlinks without privilege)
  mkdirSync(localPi, { recursive: true });
  const externalSettings = join(w.root, 'outside-settings.json');
  writeFileSync(externalSettings, '{}');
  let fileSymlinkOk = true;
  try { symlinkSync(externalSettings, join(localPi, 'settings.json'), 'file'); } catch (e: any) {
    if (e?.code === 'EPERM' || e?.code === 'EACCES') fileSymlinkOk = false; else throw e;
  }
  if (fileSymlinkOk) {
    assert.match(check() ?? '', /project-local Pi files \(\.pi\/settings\.json\): remove \.pi\/settings\.json/, 'symlinked settings.json');
    rmSync(join(localPi, 'settings.json'), { force: true });
    symlinkSync(join(w.root, 'missing-settings.json'), join(localPi, 'settings.json'), 'file');
    assert.match(check() ?? '', /project-local Pi files \(\.pi\/settings\.json\): remove \.pi\/settings\.json/, 'dangling symlinked settings.json');
    rmSync(join(localPi, 'settings.json'), { force: true });
  }
  rmSync(localPi, { recursive: true, force: true });

  // ancestor .agents/skills (refused in cwd or parent; .agents/hooks.json alone is allowed; ~/.agents/skills is trusted and ignored)
  mkdirSync(join(deepWs, '.agents'), { recursive: true });
  writeFileSync(join(deepWs, '.agents', 'hooks.json'), '{}');
  assert.equal(check(), null, 'agy .agents/hooks.json without skills stays allowed');
  mkdirSync(join(deepWs, '.agents', 'skills'));
  assert.match(check() ?? '', /\.agents\/skills.*: move .* or start the seat elsewhere/, 'cwd .agents/skills refused with next step');
  rmSync(join(deepWs, '.agents', 'skills'), { recursive: true, force: true });

  mkdirSync(join(w.root, 'parent', '.agents', 'skills'), { recursive: true });
  assert.match(check() ?? '', /\.agents\/skills.*: move .* or start the seat elsewhere/, 'ancestor .agents/skills refused with next step');
  rmSync(join(w.root, 'parent', '.agents'), { recursive: true, force: true });

  // user's own (HOME || home)/.agents/skills is ignored even when cwd is under home (matches Pi trust-manager.js:158)
  const underHome = join(w.home, 'work', 'repo');
  mkdirSync(underHome, { recursive: true });
  mkdirSync(join(w.home, '.agents', 'skills'), { recursive: true });
  assert.equal(check({ cwd: underHome }), null, 'home/.agents/skills is trusted user resource');
  assert.equal(check({ cwd: w.home }), null, 'home/.agents/skills ignored when cwd is home');
  const altHome = join(w.root, 'alt-home');
  const underAltHome = join(altHome, 'repo');
  mkdirSync(join(altHome, '.agents', 'skills'), { recursive: true });
  mkdirSync(underAltHome, { recursive: true });
  assert.equal(check({ cwd: underAltHome, env: { ...w.env, HOME: altHome } }), null, 'env.HOME/.agents/skills is trusted when HOME is set');
  assert.match(check({ cwd: underHome, env: { ...w.env, HOME: altHome } }) ?? '', /\.agents\/skills.*: move /, 'homedir/.agents/skills is refused when HOME points elsewhere');

  // lstat errors other than ENOENT/ENOTDIR (EACCES/EPERM) must refuse by name with next step, never throw
  assert.match(
    check({ lstat: (p) => { if (p === localPi) throw errCode('EACCES'); throw enoent(); } }) ?? '',
    /EACCES.*fix the permissions.*clean worktree/,
    'EACCES on .pi refuses by name with next step',
  );
  mkdirSync(localPi, { recursive: true });
  assert.match(
    check({ lstat: (p) => { if (p.endsWith('settings.json')) throw errCode('EPERM'); return { isSymbolicLink: () => false }; } }) ?? '',
    /EPERM.*fix the permissions.*clean worktree/,
    'EPERM on .pi/settings.json refuses by name with next step',
  );
  rmSync(localPi, { recursive: true, force: true });
  assert.match(
    check({ lstat: (p) => { if (p.endsWith('skills')) throw errCode('EACCES'); throw enoent(); } }) ?? '',
    /EACCES.*fix the permissions.*elsewhere/,
    'EACCES on ancestor .agents/skills refuses by name with next step',
  );
});

test('squad-up: launchFor and startOne launch a Pi seat with herdr --kind pi, --agent pi, and --effort', () => {
  const squad: any = {
    machines: { pc: { herdr: null, repo: 'C:/src/demo', board: 'C:/board' } },
    roles: { builder: { count: 1, agent: 'pi', model: 'anthropic/claude-sonnet-4-5', effort: 'high', machine: 'pc' } },
    areas: [],
  };
  const l = launchFor('demo', squad, { name: 'demo-B1@pc', role: 'builder', repo: 'main', seatKey: '1' });
  assert.equal(l.agent, 'pi');
  assert.equal(l.env.CB_AGENT, 'pi');
  assert.match(l.prompt, /--model anthropic\/claude-sonnet-4-5 --effort high --agent pi, then cb role builder, then cb next$/);

  const calls: string[][] = [];
  const run: Runner = (_m, args) => {
    calls.push(args);
    const [a, b] = args;
    if (a === 'workspace' && b === 'list') return { status: 0, stdout: JSON.stringify({ workspaces: [{ label: l.workspace, workspace_id: 'w1' }] }) };
    if (a === 'tab' && b === 'create') return { status: 0, stdout: JSON.stringify({ result: { pane: { pane_id: 'w1:p1' } } }) };
    if (a === 'pane' && b === 'process-info') return { status: 0, stdout: JSON.stringify({ result: { process_info: { foreground_processes: [{ argv0: 'pwsh', name: 'pwsh' }] } } }) };
    if (a === 'pane' && b === 'wait-output') {
      const re = args[args.indexOf('--regex') + 1]!;
      const nonce = /:([0-9a-f]+)/.exec(re)![1]!;
      return { status: 0, stdout: JSON.stringify({ result: { matched_line: `cb-seat-ready:${nonce}` } }) };
    }
    return { status: 0, stdout: JSON.stringify({ result: { type: 'ok' } }) };
  };
  const r = startOne(l as Launch, run, () => {});
  assert.equal(r.ok, true, r.line);
  const start = calls.find((c) => c[0] === 'agent' && c[1] === 'start')!;
  assert.equal(start[start.indexOf('--kind') + 1], 'pi');
  const afterDash = start.slice(start.indexOf('--') + 1);
  assert.ok(!afterDash.includes('-ne') && afterDash.includes('--no-mcp') && afterDash.includes('-e') && afterDash.includes('--thinking'));
});

test('cb models: LIST_ARGS and parseModels parse pi --list-models table and thinking column', () => {
  assert.deepEqual(LIST_ARGS.pi, ['--list-models']);
  const table = [
    'Warning: something',
    'provider       model                context  max-out  thinking  images',
    'anthropic      claude-sonnet-4-5    200K     64K      yes       yes   ',
    'fake-provider  fake-model-a         128K     16.4K    no        no    ',
    'openrouter     anthropic/claude:1   200K     16K      yes       no    ',
    'No models available. Use /login to log into a provider',
  ].join('\n');
  assert.deepEqual(parseModels('pi', table), [
    { id: 'anthropic/claude-sonnet-4-5' },
    { id: 'fake-provider/fake-model-a', efforts: ['off'] },
    { id: 'openrouter/anthropic/claude:1' },
  ]);
  assert.deepEqual(parseModels('pi', 'No models available. Use /login\n'), []);
});

test('cb doctor: launchFlags for pi match Pi 1.7.0 --help', () => {
  const lf = launchFlags('pi', 'C:/board', 'C:/w');
  assert.equal(lf.error, undefined);
  for (const f of ['--no-mcp', '-e', '--no-approve', '--no-skills', '--no-prompt-templates', '--tools', '--session-dir', '--model', '--thinking']) {
    assert.ok(lf.flags.includes(f), f);
  }
  assert.ok(!lf.flags.includes('-ne'));
  const help = [
    '  --model <pattern>              Model pattern or ID',
    '  --session-dir <dir>            Directory for session storage',
    '  --tools, -t <tools>            Comma-separated allowlist',
    '  --thinking <level>             Set thinking level: off, minimal, low, medium, high, xhigh, max',
    '  --extension, -e <path>         Load an extension file',
    '  --no-extensions, -ne           Disable extension discovery',
    '  --no-mcp                       Disable built-in MCP support',
    '  --no-skills, -ns               Disable skills discovery',
    '  --no-prompt-templates, -np     Disable prompt template discovery',
    '  --no-approve, -na              Ignore project-local files',
  ].join('\n');
  const rep = agentFlagsReport({ root: 'C:/board', probe: (k) => (k === 'pi' ? { path: '/bin/pi', version: '1.7.0', help } : { path: null }) });
  assert.equal(rep.ok, true, rep.lines.join('\n'));
  assert.ok(rep.lines.some((l) => /agents: pi 1\.7\.0 lists all \d+ launch flags/.test(l)));
});

// #6702: Node's execFile throws at once (it does not call back) when the system refuses the command line: ENAMETOOLONG
// on Windows, E2BIG on Linux and macOS. Inside runHerdr's Promise that throw became a rejection with no code the relay
// knows, so refuseTooBig never ran and the seat tried the same push on every poll. The real thing, from a real spawn.
test('#6702 herdrRunner: a spawn the system refuses resolves {status: null, error: {code}}, without the text', async () => {
  const real = herdrRunner((_file, args, opts, cb) => execFile(process.execPath, ['-e', '', ...args], opts, cb));
  const huge = 'SECRET-' + 'x'.repeat(2_000_000); // over every platform's limit: 32767 chars, 128 KB per argument, 1 MB in all
  const r = await real(null, ['agent', 'prompt', 'demo-b1-m', huge]);
  assert.equal(r.status, null);
  const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
  assert.ok(code === 'E2BIG' || code === 'ENAMETOOLONG', String(code));
  assert.doesNotMatch(String(r.error?.message), /SECRET|xxxx/);
  // and a run that does start still works through the same wrapper
  assert.equal((await real(null, ['agent', 'get', 'demo-b1-m'])).status, 0);
});

test('#6702 deliver: herdr refused at spawn (the thrown shape) is undeliverable, so the relay stops retrying it', async () => {
  let thrown: unknown;
  try { execFile(process.execPath, ['-e', '', 'x'.repeat(2_000_000)], () => {}); } catch (e) { thrown = e; }
  assert.ok(thrown, 'this platform threw at spawn');
  const adapter = createPiAdapter(herdrRunner(() => { throw thrown; }));
  await assert.rejects(adapter.deliver(seat(), 'SECRET-BODY'),
    (e: any) => e.permanent === true && /E2BIG|ENAMETOOLONG/.test(e.message) && !/SECRET-BODY/.test(e.message));
});
