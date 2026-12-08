// The Codex adapter (#4002 phase 2): launch argv and env, model checks, herdr-backed deliver/isAlive/close, quota text, specs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { codexAdapter, codexModelProblem, createCodexAdapter } from '../cli/agents/codex.ts';
import { dismissedMenu, refusalNotice, rewriteMenu } from './fixtures/codex-rewrite-menu.ts';
import { READ_ONLY_ROLES } from '../kit/guard/core.mjs';
import { HANDLED_TOOLS, parseCodexInput, runCodexShim } from '../kit/guard/shim-codex.mjs';
import { ADAPTERS, defaultModelFor, getAdapter } from '../cli/agents/index.ts';
import type { LaunchInput, SeatHandle } from '../cli/agents/types.ts';
import { NO_PROMPT_ENV } from '../cli/agents/env.ts';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Call = [string | null, string[], number | undefined];
const recorder = (res: { status: number | null; stderr?: string; error?: Error } = { status: 0 }) => {
  const calls: Call[] = [];
  return { calls, run: (m: string | null, a: string[], t?: number) => { calls.push([m, a, t]); return res; } };
};
const seat = (extra: Partial<SeatHandle> = {}): SeatHandle => ({ machine: 'testbox', pane: 'p1', herdrName: 'demo-b1-m', agent: 'codex', ...extra });
const input = (extra: Partial<LaunchInput> = {}): LaunchInput =>
  ({ name: 'demo-B1@m', role: 'builder', repo: 'main', agent: 'codex', model: 'gpt-5.1-codex', board: 'C:/w/board', cwd: 'C:/w/x', ...extra });

test('registry: codex resolves to the codex adapter; its default model is null (cb._role_model gives none for non-Claude)', () => {
  assert.equal(ADAPTERS.codex, codexAdapter);
  assert.throws(() => getAdapter('codex', { env: {} }), /agent "codex" cannot start a seat with MCP off/); // installed (#4585), behind its MCP gate
  assert.equal(getAdapter('codex', { env: { CB_MCP_GATE_OK: 'codex' } }), ADAPTERS.codex);
  assert.equal(codexAdapter.kind, 'codex');
  assert.equal(codexAdapter.relayStart, 'pane-prestart');
  for (const r of ['builder', 'lead', 'reviewer']) assert.equal(defaultModelFor('codex', r), null);
});

test('buildLaunch: --no-daemon first, model, never ask, no sandbox for a builder (Q3023), exact argv', () => {
  assert.deepEqual(codexAdapter.buildLaunch(input({ env: { CB_ROLE: 'builder', CB_AGENT: 'codex' } })), {
    kind: 'codex',
    args: ['--no-daemon', '-m', 'gpt-5.1-codex', '-a', 'never', '--dangerously-bypass-hook-trust', '-s', 'danger-full-access',
      '--disable', 'unified_exec_tty',
      '-c', "shell_environment_policy.exclude=['GITHUB_PERSONAL_ACCESS_TOKEN','CLAUDE_CODE_*','ANTHROPIC_*','CLAUDECODE']",
      '--disable', 'plugins', '--disable', 'apps', '--disable', 'skill_mcp_dependency_install',
      '-c', 'check_for_update_on_startup=false',
      '-c', "project_doc_fallback_filenames=['CLAUDE.md']"],
    env: { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true', EDITOR: 'true', VISUAL: 'true', PAGER: 'cat', GIT_PAGER: 'cat', GH_PAGER: 'cat', MANPAGER: 'cat', GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', CB_ROLE: 'builder', CB_AGENT: 'codex' },
    prestart: { args: [] },
  });
});

test('mcpOff (#4392): plugin, connector and skill-install MCP off per run; config.toml servers are an install gate', () => {
  const m = codexAdapter.mcpOff('C:/w/board');
  assert.deepEqual([m.args, m.env], [['--disable', 'plugins', '--disable', 'apps', '--disable', 'skill_mcp_dependency_install'], {}]);
  assert.match(codexAdapter.mcpGate ?? '', /\[mcp_servers\]/);
  assert.match(codexAdapter.mcpGate ?? '', /merges/);
  for (const role of ['builder', 'reviewer']) {
    const a = codexAdapter.buildLaunch(input({ role })).args.join('\u0000');
    assert.ok(a.includes(m.args.join('\u0000')), role);
  }
});

test('buildLaunch (Q3023, #4611): every role runs with no CLI sandbox, read-only roles too, and no network flag', () => {
  for (const role of ['reviewer', 'qa', 'investigator', 'lead', 'architect', 'owner', 'builder']) {
    const a = codexAdapter.buildLaunch(input({ role })).args;
    assert.equal(a[a.indexOf('-s') + 1], 'danger-full-access', role);
    assert.ok(!a.includes('read-only'), role);
    assert.ok(!a.some((x) => x.startsWith('sandbox_workspace_write')), role);
  }
});

test('#4611: a read-only seat is fenced by the guard, not a sandbox: its apply_patch, commit and push are blocked, cb runs', () => {
  const hook = (role: string, tool: string, input: unknown) => runCodexShim(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, cwd: '/w/demo' }), { CB_ROLE: role, CB_AGENT: 'codex' });
  for (const role of READ_ONLY_ROLES) {
    assert.match(JSON.stringify(hook(role, 'apply_patch', { input: ['*** Begin Patch', '*** Update File: a.ts', '@@', '-x', '+y', '*** End Patch'].join('\n') })), /deny/, role);
    assert.match(JSON.stringify(hook(role, 'Bash', { command: 'git commit -m x' })), /deny/, role);
    assert.match(JSON.stringify(hook(role, 'Bash', { command: 'git push origin fix/x' })), /deny/, role);
    assert.deepEqual(hook(role, 'Bash', { command: 'cb show 1' }), {}, role);
  }
});

// #4002 install gate (Ahmed, Q3004): untrusted hooks never run (Esc on Hooks need review goes on without them), so every
// Codex launch runs the installed hooks without the trust step; a seat whose hooks.json lacks the cb guard entry is refused
// by the prestart (test/seat-prestart.test.ts)
test('buildLaunch: never answers a dialog, always runs the installed hooks (no trust step to skip), no Claude flags', () => {
  const a = codexAdapter.buildLaunch(input()).args;
  assert.equal(a[0], '--no-daemon');
  assert.ok(a.includes('--dangerously-bypass-hook-trust'));
  for (const bad of ['--dangerously-bypass-approvals-and-sandbox', '--permission-mode', '--settings', '--approve-for-me', '-p'])
    assert.ok(!a.includes(bad), bad);
});

test('buildLaunch: GITHUB_PERSONAL_ACCESS_TOKEN, CLAUDE_CODE_*, ANTHROPIC_* and CLAUDECODE are dropped from the env (any case); others pass', () => {
  const env = codexAdapter.buildLaunch(input({ env: {
    GITHUB_PERSONAL_ACCESS_TOKEN: 'x', github_personal_access_token: 'x', CLAUDE_CODE_MESSAGING_SOCKET: 's', CLAUDE_CODE_MESSAGING_TOKEN: 't',
    ANTHROPIC_BASE_URL: 'u', anthropic_api_key: 'k', CLAUDECODE: '1',
    CLAUDE_CODE_ENTRYPOINT: 'e', CB_ROLE: 'builder', CB_PROTECTED_BRANCHES: 'main,develop', CLAUDE_BOARD_URL: 'keep' } })).env;
  assert.deepEqual(env, { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true', EDITOR: 'true', VISUAL: 'true', PAGER: 'cat', GIT_PAGER: 'cat', GH_PAGER: 'cat', MANPAGER: 'cat', GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', CB_ROLE: 'builder', CB_PROTECTED_BRANCHES: 'main,develop', CLAUDE_BOARD_URL: 'keep' });
  assert.deepEqual(codexAdapter.buildLaunch(input()).env, { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true', EDITOR: 'true', VISUAL: 'true', PAGER: 'cat', GIT_PAGER: 'cat', GH_PAGER: 'cat', MANPAGER: 'cat', GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' });
});

test('buildLaunch: an empty model leaves -m out (Codex uses its own default); Claude names and bad names throw', () => {
  const a = codexAdapter.buildLaunch(input({ model: '' })).args;
  assert.ok(!a.includes('-m'));
  for (const m of ['opus', 'sonnet', 'haiku', 'fable', 'Opus', 'FABLE']) assert.throws(() => codexAdapter.buildLaunch(input({ model: m })), /Claude model name/, m);
  for (const m of ['openai/gpt-5', 'gpt 5', '-gpt', 'gpt;rm', 'x'.repeat(65)]) assert.throws(() => codexAdapter.buildLaunch(input({ model: m })), /not a Codex model name/, m);
  assert.equal(codexModelProblem('gpt-5.1-codex'), null);
  assert.equal(codexModelProblem('o4-mini'), null);
  assert.equal(codexModelProblem(''), null);
});

test('deliver: herdr agent prompt on the seat machine with the text, 15 s cap; the text is never in an error', async () => {
  const { calls, run } = recorder();
  await createCodexAdapter(run).deliver(seat({ herdr: 'macbook' }), 'line one\nline two');
  assert.deepEqual(calls, [['macbook', ['agent', 'prompt', 'demo-b1-m', 'line one\nline two'], 15_000]]);
  const fail = recorder({ status: 1, stderr: 'agent_blocked: a dialog is open' });
  await assert.rejects(createCodexAdapter(fail.run).deliver(seat(), 'SECRET-BODY'), (e: Error) => /agent_blocked/.test(e.message) && !/SECRET-BODY/.test(e.message));
  const boom = recorder({ status: null, error: new Error('spawn herdr ENOENT') });
  await assert.rejects(createCodexAdapter(boom.run).deliver(seat(), 'x'), /ENOENT/);
  await assert.rejects(createCodexAdapter(run).deliver(seat({ herdrName: undefined }), 'x'), /no herdr name/);
});

test('isAlive: exit 0 live, agent_not_found dead, anything else counts as alive, no herdr name dead', async () => {
  const r = (res: { status: number | null; stderr?: string; error?: Error }) => createCodexAdapter(recorder(res).run);
  assert.equal(await r({ status: 0 }).isAlive(seat()), true);
  assert.equal(await r({ status: 1, stderr: 'error: agent_not_found' }).isAlive(seat()), false);
  assert.equal(await r({ status: 1, stderr: 'something else' }).isAlive(seat()), true);
  assert.equal(await r({ status: null, error: new Error('timeout') }).isAlive(seat()), true);
  assert.equal(await r({ status: 0 }).isAlive(seat({ herdrName: undefined })), false);
  const { calls, run } = recorder();
  await createCodexAdapter(run).isAlive(seat({ herdr: 'vps2' }));
  assert.deepEqual(calls, [['vps2', ['agent', 'get', 'demo-b1-m'], 10_000]]);
});

test('readStatus: idle and done are safe to close; working, blocked (a dialog), unknown are not', async () => {
  for (const [s, state, safe] of [['idle', 'idle', true], ['done', 'done', true], ['working', 'working', false], ['blocked', 'blocked', false], ['weird', 'unknown', false]] as const)
    assert.deepEqual(await codexAdapter.readStatus(seat(), { agent_status: s }), { state, safeToClose: safe }, s);
  assert.deepEqual(await codexAdapter.readStatus(seat(), null), { state: 'unknown', safeToClose: false });
});

test('#7186: an open refusal menu overrides done or idle until the normal prompt returns', async () => {
  for (const agent_status of ['done', 'idle']) {
    const status = (screen: string) => codexAdapter.readStatus(seat(), { agent_status }, screen);
    for (const screen of [rewriteMenu, refusalNotice]) {
      const opened = await status(screen);
      assert.equal(opened.state, 'blocked');
      assert.equal(opened.safeToClose, false);
    }
    const quoted = '› Explain this screen:\n' + refusalNotice.replace(/^/gm, '  ');
    for (const normal of [dismissedMenu, quoted, refusalNotice + '\n• Done.', rewriteMenu + '\n› New request', rewriteMenu.replace('ⓘ This content can’t be shown', 'Choose a model')]) {
      assert.deepEqual(await status(normal), { state: agent_status, safeToClose: true });
    }
  }
});

test('#5008: readStatus recognises Codex provider refusal from captured screen text and ignores prose or later normal output', async () => {
  const refusedScreens = [
    // exact Codex TUI refusal banner (straight and typographic apostrophe)
    "• Reviewing PR 248\n■ This content can't be shown.\n› Write tests for @filename\n  gpt-6.1-sol high · 82% left · ~/w/sq-board",
    "■ This content can’t be shown because it may violate our usage policies.\n› ",
    // repeated refusal on a plain follow-up ask in the poisoned conversation
    "› Please check PR 251\n■ This content can't be shown.\n› \n  gpt-6.1-sol high · 95% left · ~/w/sq-board",
    // bare column-0 or bullet-only refusal right above the prompt
    "This content can't be shown\n› ",
    "• This content can't be shown.\n› ",
    // cybersecurity Daybreak refusal wrapped across lines under ■
    "■ We've limited access to this content for safety reasons.\n  To work on cybersecurity tasks, apply for Daybreak.\n› ",
    // usage policy prompt refusal
    "■ Invalid prompt: your prompt was flagged as potentially violating our usage policy.\n› ",
  ];
  for (const screen of refusedScreens) {
    for (const s of ['idle', 'done', 'blocked'] as const) {
      assert.deepEqual(await codexAdapter.readStatus(seat(), { agent_status: s }, screen),
        { state: 'refused', safeToClose: false, detail: 'provider refusal' }, `${s}: ${screen}`);
    }
    // while actively working a turn, stale screen text is not read as refused
    assert.deepEqual(await codexAdapter.readStatus(seat(), { agent_status: 'working' }, screen),
      { state: 'working', safeToClose: false }, `working: ${screen}`);
  }
  const normalScreens = [
    // agent prose quoting the refusal words
    "• Added detection for \"This content can't be shown\" and apply for Daybreak refusals.\n› ",
    // earlier refusal followed by normal agent output
    "■ This content can't be shown.\n• Actually the next turn worked fine.\n› ",
    // quota stop or network error under ■ is not a provider refusal
    "■ You’ve hit your usage limit. Try again in 2 hours.\n› ",
    "■ stream disconnected before completion\n› ",
    // refusal text only inside the input prompt after an unrelated error
    "■ stream disconnected before completion\n› check apply for Daybreak\n",
    // multiline prompt continuation / boxed prompt / footer below the current prompt
    "• Earlier normal answer.\n› Please check this bug:\n  ■ This content can't be shown.\n  gpt-6.1-sol high · 95% left · ~/w/sq-board",
    "• Earlier normal answer.\n────────────────────\n› Please check this bug:\n  ■ This content can't be shown.\n────────────────────\n  gpt-6.1-sol high · 95% left",
    "• Earlier normal answer.\n› Please check this bug:\n  ■ This content can't be shown.\n  > quoted line\n  gpt-6.1-sol high · 95% left",
    "• Earlier normal answer.\n  > Please check this bug:\n    • quoted output line\n    ■ This content can't be shown.",
    "• Done.\n› \n  ■ This content can't be shown.",
    // refusal buried more than 3 lines above the prompt
    "■ This content can't be shown.\nline 1\nline 2\nline 3\nline 4\n› ",
    '',
  ];
  for (const screen of normalScreens) {
    assert.deepEqual(await codexAdapter.readStatus(seat(), { agent_status: 'idle' }, screen),
      { state: 'idle', safeToClose: true }, `normal: ${JSON.stringify(screen)}`);
  }
});

test('close: /exit through herdr agent prompt; failed without a name or on a non-zero exit', async () => {
  const { calls, run } = recorder();
  assert.equal(await codexAdapter.close(seat({ herdr: 'macbook' }), run), 'sent');
  assert.deepEqual(calls, [['macbook', ['agent', 'prompt', 'demo-b1-m', '/exit'], 30_000]]);
  assert.equal(await codexAdapter.close(seat({ herdrName: undefined }), run), 'failed');
  assert.equal(await codexAdapter.close(seat(), recorder({ status: 1 }).run), 'failed');
  assert.equal(await codexAdapter.close(seat(), recorder({ status: null, error: new Error('x') }).run), 'failed');
});

test('detectQuotaStop: real Codex limit text is a quota stop; a normal tail is not', () => {
  const q = (tail?: string) => codexAdapter.detectQuotaStop(seat(), null, tail);
  const hit = "■ You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again in 2 hours 5 minutes.";
  assert.deepEqual(q(`gpt-5.1-codex · ~/w/x\n${hit}\n`), { kind: 'quota', raw: hit.slice(2), retryAfterSec: 2 * 3600 + 5 * 60 });
  assert.equal(q("You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits")?.kind, 'quota');
  assert.equal(q("You’ve hit your usage limit. Try again at 3:42 PM.")?.retryAfterSec, undefined);
  assert.equal(q('Your workspace is out of credits. Add credits to continue.')?.kind, 'quota');
  assert.deepEqual(q('Automatically switched to gpt-5.1-codex-mini due to usage limits.'), { kind: 'rate_limit', raw: 'Automatically switched to gpt-5.1-codex-mini due to usage limits' });
  assert.equal(q('exceeded retry limit, last status: 429 Too Many Requests')?.kind, 'rate_limit');
  assert.equal(q('I added a rate limit to the client and the tests pass.'), null);
  assert.equal(q(''), null);
  assert.equal(q(undefined), null);
});

test('guardInstallSpec: ~/.codex/hooks.json, shim-codex.mjs under the board, matcher per platform', () => {
  const g = codexAdapter.guardInstallSpec('C:/w/board//', 'win32');
  assert.equal(g.targetPath, '~/.codex/hooks.json');
  assert.equal(g.shimFile, 'C:/w/board/kit/guard/shim-codex.mjs');
  // #4609: a catch-all on every platform, so a tool Codex adds later still reaches the shim
  for (const p of ['win32', 'darwin', 'linux']) assert.equal(g.matchers[p], '.*', p);
  assert.match(g.notes, /Hooks need review/);
  assert.match(g.notes, /never edit that one/);
  assert.match(g.notes, /never guarded/);
});

test('matcher and shim agree: the catch-all sends every tool to the shim, which judges its own and calls the rest unknown', () => {
  const g = codexAdapter.guardInstallSpec('C:/w/board', 'win32');
  for (const [platform, m] of Object.entries(g.matchers)) {
    const re = new RegExp(`^(?:${m})$`);
    for (const t of [...HANDLED_TOOLS, 'mcp__x__y', 'spawn_agent', 'write_stdin']) assert.equal(re.test(t), true, `${platform} ${t}`);
  }
  for (const t of HANDLED_TOOLS) assert.equal(parseCodexInput(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: t, tool_input: { command: 'ls', path: 'a.png' } })).ok, true, t);
  for (const t of ['mcp__x__y', 'BashX', 'bash', 'shell', 'local_shell']) {
    const p = parseCodexInput(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: t, tool_input: { command: 'ls' } }));
    assert.equal(p.ok, false, t);
    assert.equal(p.unknown, true, `${t}: unknown (denied in a seat, allowed outside one)`);
  }
});


test('instructionMapping: AGENTS.md native, CLAUDE.md as the fallback filename, no env', () => {
  const m = codexAdapter.instructionMapping(input());
  assert.deepEqual(m.nativeFiles, ['AGENTS.md', '~/.codex/AGENTS.md']);
  assert.deepEqual(m.extraArgs, ['-c', "project_doc_fallback_filenames=['CLAUDE.md']"]);
  assert.deepEqual(m.env, {});
});

test('trustSpec: pre-empts Update available; names the folder trust dialog; hook trust is the launch flag, not a dialog', () => {
  const t = codexAdapter.trustSpec(['C:/w/x'], 'win32');
  assert.deepEqual(t.extraArgs, ['-c', 'check_for_update_on_startup=false']);
  assert.equal(t.preseedPath, '~/.codex/config.toml');
  assert.match(t.dialogHint, /Update available/);
  assert.match(t.dialogHint, /hook trust is bypassed/);
  assert.ok(!t.extraArgs.includes('--dangerously-bypass-hook-trust')); // buildLaunch adds it, once
});

test('disableAskSpec: request_user_input denied by the hook shim', () => {
  assert.deepEqual(codexAdapter.disableAskSpec(), { toolName: 'request_user_input', mechanism: 'hook', target: 'kit/guard/shim-codex.mjs' });
});

// PR 104 review B3: an editor or pager another program opens (git commit with no -m, git rebase -i, git log, gh pr
// create, man) would wait in the terminal for write_stdin. Codex seats run their commands without a terminal, and every
// non-Claude seat's pane gets an editor that fails at once and a pager that only prints.
test('B3: Codex seats run exec without a terminal; codex, agy and opencode seats get the no-prompt editor and pager env', () => {
  const base = { name: 'x@m', role: 'builder', repo: 'main', model: '', board: '/b', cwd: '/w/x' };
  const NO_PROMPT = { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true', EDITOR: 'true', VISUAL: 'true', PAGER: 'cat', GIT_PAGER: 'cat', GH_PAGER: 'cat',
    MANPAGER: 'cat', GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' };
  const codex = ADAPTERS.codex.buildLaunch({ ...base, agent: 'codex', model: 'gpt-6.1-sol', env: { CB_ROLE: 'builder', CB_AGENT: 'codex' } } as LaunchInput);
  const at = codex.args.indexOf('unified_exec_tty');
  assert.ok(at > 0 && codex.args[at - 1] === '--disable', codex.args.join(' '));
  const agy = ADAPTERS.agy.buildLaunch({ ...base, agent: 'agy', env: { CB_ROLE: 'builder', CB_AGENT: 'agy' } } as LaunchInput);
  const opencode = ADAPTERS.opencode.buildLaunch({ ...base, agent: 'opencode', model: 'anthropic/claude-opus-5-5', env: { CB_ROLE: 'builder', CB_AGENT: 'opencode', CB_OPENCODE_PORT: '41234' } } as LaunchInput);
  for (const [kind, l] of [['codex', codex], ['agy', agy], ['opencode', opencode]] as const) {
    for (const [k, v] of Object.entries(NO_PROMPT)) assert.equal(l.env[k], v, `${kind} ${k}`);
    assert.equal(l.env.CB_AGENT, kind, `${kind} keeps the seat's own env`);
  }
  // a seat's own setting wins (a squad that sets EDITOR on purpose keeps it)
  assert.equal(ADAPTERS.codex.buildLaunch({ ...base, agent: 'codex', model: 'gpt-6.1-sol', env: { CB_ROLE: 'builder', CB_AGENT: 'codex', PAGER: 'less -F' } } as LaunchInput).env.PAGER, 'less -F');
});

// PR 104 r2 R2-B1: the editor is true, not false. A conflicted git rebase --continue opens the editor for the message and
// takes no -m, so false left a seat stuck mid-rebase; true keeps git's prepared message. A commit with no -m still fails
// (an empty message), so nothing waits for input either way. Real git, in a temp repo with no user config.
test('R2-B1: with the no-prompt env a conflicted git rebase --continue finishes, and git commit with no -m fails at once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'noprompt-'));
  const env = { ...process.env, ...NO_PROMPT_ENV, HOME: dir, XDG_CONFIG_HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x',
    GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' };
  const git = (...a: string[]) => spawnSync('git', a, { cwd: dir, env, encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    git('init', '-q', '-b', 'main');
    writeFileSync(join(dir, 'f'), 'base\n'); git('add', 'f'); git('commit', '-qm', 'base');
    git('checkout', '-qb', 'side'); writeFileSync(join(dir, 'f'), 'side\n'); git('commit', '-qam', 'side change');
    git('checkout', '-q', 'main'); writeFileSync(join(dir, 'f'), 'main\n'); git('commit', '-qam', 'main change');
    git('checkout', '-q', 'side');
    assert.notEqual(git('rebase', 'main').status, 0, 'the rebase stops on the conflict');
    writeFileSync(join(dir, 'f'), 'both\n'); git('add', 'f');
    const cont = git('rebase', '--continue');
    assert.equal(cont.status, 0, cont.stderr);
    assert.equal(git('log', '-1', '--format=%s').stdout.trim(), 'side change');
    writeFileSync(join(dir, 'g'), 'x\n'); git('add', 'g');
    const bare = git('commit');
    assert.notEqual(bare.status, 0, 'no -m: an empty message aborts the commit');
    assert.match(bare.stderr, /empty commit message/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
