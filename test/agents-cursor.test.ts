// The Cursor CLI (Grok build) adapter (#6639): launch argv and env, model and effort checks, herdr-backed
// deliver/isAlive/close, the trust preseed for ~/.grok/trusted_folders.toml, and the MCP gate. Pure: no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CURSOR_BIN, CURSOR_VERSION, createCursorAdapter, cursorAdapter, cursorModelProblem, grokPreseed } from '../cli/agents/cursor.ts';
import { ADAPTERS, AGENT_KINDS, INSTALLED, defaultModelFor, getAdapter, isAgentKind } from '../cli/agents/index.ts';
import { EFFORTS } from '../cli/agents/effort.ts';
import { NO_PROMPT_ENV } from '../cli/agents/env.ts';
import { launchFlags } from '../cli/agent-flags.ts';
import type { LaunchInput, SeatHandle } from '../cli/agents/types.ts';

type Call = [string | null, string[], number | undefined];
const recorder = (res: { status: number | null; stdout?: string; stderr?: string; error?: Error } = { status: 0 }) => {
  const calls: Call[] = [];
  return { calls, run: (m: string | null, a: string[], t?: number) => { calls.push([m, a, t]); return res; } };
};
const seat = (extra: Partial<SeatHandle> = {}): SeatHandle => ({ machine: 'testbox', pane: 'p1', herdrName: 'demo-b1-m', agent: 'cursor', ...extra });
const input = (extra: Partial<LaunchInput> = {}): LaunchInput =>
  ({ name: 'demo-B1@m', role: 'builder', repo: 'main', agent: 'cursor', model: 'grok-4.7', board: '/w/board', cwd: '/w/x', ...extra });

test('registry: cursor resolves to cursorAdapter, is installed, needs CB_MCP_GATE_OK, and has no default model', () => {
  assert.ok(AGENT_KINDS.includes('cursor'));
  assert.ok(INSTALLED.has('cursor'));
  assert.equal(isAgentKind('cursor'), true);
  assert.equal(ADAPTERS.cursor, cursorAdapter);
  assert.equal(getAdapter('cursor', { env: { CB_MCP_GATE_OK: 'cursor' } }), cursorAdapter);
  assert.throws(() => getAdapter('cursor', { env: {} }), /agent "cursor" cannot start a seat with MCP off for one run/);
  assert.equal(cursorAdapter.kind, 'cursor');
  assert.equal(cursorAdapter.relayStart, 'pane-prestart');
  for (const r of ['builder', 'lead', 'reviewer']) assert.equal(defaultModelFor('cursor', r), null);
  assert.equal(CURSOR_BIN, 'grok');
  assert.match(CURSOR_VERSION, /^\d+\.\d+\.\d+$/);
});

test('buildLaunch: herdr kind grok, exact argv, env turns off Claude-file hooks and MCP, the update check, and Claude-only names', () => {
  const spec = cursorAdapter.buildLaunch(input({ effort: 'high', env: { CB_ROLE: 'builder', CB_AGENT: 'cursor', ANTHROPIC_API_KEY: 'drop', CLAUDECODE: '1' } }));
  assert.equal(spec.kind, 'grok');
  assert.deepEqual(spec.args, ['--always-approve', '--no-subagents', '--no-plan', '--no-memory', '-m', 'grok-4.7', '--reasoning-effort', 'high']);
  assert.deepEqual(spec.env, {
    ...NO_PROMPT_ENV, CB_ROLE: 'builder', CB_AGENT: 'cursor',
    GROK_DISABLE_AUTOUPDATER: '1', GROK_CLAUDE_HOOKS_ENABLED: '0', GROK_CURSOR_HOOKS_ENABLED: '0',
    GROK_CLAUDE_MCPS_ENABLED: '0', GROK_CURSOR_MCPS_ENABLED: '0',
  });
  assert.deepEqual(spec.prestart, { args: [] });
  const bare = cursorAdapter.buildLaunch(input({ model: '', effort: undefined })).args;
  assert.ok(!bare.includes('-m') && !bare.includes('--reasoning-effort'));
});

test('model and effort checks: Grok model ids pass; Claude aliases and malformed names throw; efforts are Grok\'s levels', () => {
  for (const ok of ['', 'grok-4.7', 'auto-smart', 'claude-opus-5-5', 'gpt-6.2-sol', 'composer-2.5']) assert.equal(cursorModelProblem(ok), null, ok);
  for (const bad of ['opus', 'Sonnet', 'grok 4', 'a;b', '-m', 'x'.repeat(65)]) {
    assert.throws(() => cursorAdapter.buildLaunch(input({ model: bad })), /cursor seat demo-B1@m: /, bad);
  }
  assert.deepEqual(EFFORTS.cursor, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.throws(() => cursorAdapter.buildLaunch(input({ effort: 'ultra' })), /cursor seat demo-B1@m: effort must be one of/);
});

test('deliver, isAlive, readStatus, close: through herdr; close sends /quit; the message never reaches an error', async () => {
  const { calls, run } = recorder();
  const a = createCursorAdapter(run);
  await a.deliver(seat({ herdr: 'worker2' }), 'hello grok');
  assert.deepEqual(calls, [['worker2', ['agent', 'prompt', 'demo-b1-m', 'hello grok'], 15_000]]);
  await assert.rejects(createCursorAdapter(recorder({ status: 1, stderr: 'agent_blocked' }).run).deliver(seat(), 'SECRET-BODY'),
    (e: Error) => /agent_blocked/.test(e.message) && !/SECRET-BODY/.test(e.message));
  await assert.rejects(a.deliver(seat({ herdrName: undefined }), 'x'), /no herdr name/);
  assert.equal(await createCursorAdapter(recorder({ status: 0 }).run).isAlive(seat()), true);
  assert.equal(await createCursorAdapter(recorder({ status: 1, stderr: 'agent_not_found' }).run).isAlive(seat()), false);
  assert.equal(await createCursorAdapter(recorder({ status: 0 }).run).isAlive(seat({ herdrName: undefined })), false);
  assert.deepEqual(await a.readStatus(seat(), { agent_status: 'idle' }), { state: 'idle', safeToClose: true });
  assert.deepEqual(await a.readStatus(seat(), { agent_status: 'blocked' }), { state: 'blocked', safeToClose: false });
  assert.deepEqual(await a.readStatus(seat(), null), { state: 'unknown', safeToClose: false });
  const c = recorder();
  assert.equal(await a.close(seat({ herdr: 'worker2' }), c.run), 'sent');
  assert.deepEqual(c.calls[0]?.slice(0, 2), ['worker2', ['agent', 'prompt', 'demo-b1-m', '/quit']]);
  assert.equal(await a.close(seat(), () => ({ status: 1 })), 'failed');
  assert.equal(a.detectQuotaStop(seat(), null, 'usage limit reached'), null);
  assert.equal(a.atQuotaBanner('usage limit reached'), false);
});

test('guard spec, rules file, instructions, trust and ask: the hook file the installer writes, Claude\'s user rules read natively', () => {
  const g = cursorAdapter.guardInstallSpec('/w/board/', 'linux');
  assert.equal(g.targetPath, '/etc/grok/managed_config.toml'); // root-owned, enforced (Ahmed's Q4041)
  assert.equal(g.shimFile, '/w/board/kit/guard/shim-cursor.mjs');
  assert.deepEqual(g.matchers, { win32: '.*', darwin: '.*', linux: '.*' });
  assert.equal(cursorAdapter.userRulesFile('/home/u', {}), null);
  assert.ok(cursorAdapter.instructionMapping(input()).nativeFiles.includes('AGENTS.md'));
  const t = cursorAdapter.trustSpec(['/w/x'], 'linux');
  assert.equal(t.preseedPath, '~/.grok/trusted_folders.toml');
  assert.deepEqual(t.extraArgs, []);
  assert.deepEqual(cursorAdapter.disableAskSpec(), { toolName: 'AskQuestion', mechanism: 'hook', target: 'kit/guard/shim-cursor.mjs' });
  const m = cursorAdapter.mcpOff('/w/board');
  assert.deepEqual(m.env, { GROK_CLAUDE_MCPS_ENABLED: '0', GROK_CURSOR_MCPS_ENABLED: '0' });
  assert.match(cursorAdapter.mcpGate ?? '', /grok mcp list/);
});

test('grokPreseed: reads and adds [folders."<path>"] trusted = true, keeps the rest, never overrides a no', () => {
  const p = grokPreseed('linux', () => 1796473492000);
  assert.equal(p.file, '.grok/trusted_folders.toml');
  assert.equal(p.state('', '/w/x'), 'absent');
  const one = p.add('', '/w/x/');
  assert.equal(one, '[folders."/w/x"]\ntrusted = true\ndecided_at = 1796473492\n');
  assert.equal(p.state(one, '/w/x'), 'trusted');
  assert.equal(p.add(one, '/w/x'), one, 'a second add changes nothing');
  const other = '[folders."/srv/a"]\ntrusted = true\ndecided_at = 1\n';
  const two = p.add(other, '/w/y');
  assert.ok(two.startsWith(other) && p.state(two, '/w/y') === 'trusted' && p.state(two, '/srv/a') === 'trusted');
  const no = '[folders."/w/x"]\ntrusted = false\ndecided_at = 1\n';
  assert.equal(p.state(no, '/w/x'), 'untrusted');
  assert.throws(() => p.add(no, '/w/x'), /by hand/);
  // an entry with no trusted line is someone's hand edit: left alone, never claimed trusted
  assert.equal(p.state('[folders."/w/x"]\ndecided_at = 1\n', '/w/x'), 'other');
  assert.throws(() => p.add('', '/w/"x'), /quote/);
  // a parent folder's entry is not this folder's
  assert.equal(p.state(other, '/srv/a/b'), 'absent');
});

test('cb doctor reads the grok binary\'s flags for a cursor seat', () => {
  const f = launchFlags('cursor', '/w/board', '/w/x');
  assert.equal(f.error, undefined);
  for (const flag of ['--always-approve', '--no-subagents', '--no-plan', '--no-memory', '-m', '--reasoning-effort']) assert.ok(f.flags.includes(flag), flag);
  assert.equal(f.env.GROK_DISABLE_AUTOUPDATER, '1');
});
