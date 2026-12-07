// #6701: a role whose seats all spend one quota pool gets a warning with a suggested mix. Pure: no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mixWarnings, quotaPool } from '../cli/squad-mix.ts';
import { squadShow } from '../cli/squad-show.ts';
import { squadUp, type Runner } from '../cli/squad-up.ts';

const machines = { shaltoot: { herdr: null, repo: 'C:/r', board: 'C:/b' } };
const sq = (roles: any) => ({ machines, roles: { lead: { model: 'opus', machine: 'shaltoot' }, ...roles }, areas: [] }) as any;

test('the quota pool: a CLI login for claude, codex and agy; the provider for provider/model agents, shared between them', () => {
  assert.equal(quotaPool({ agent: 'agy', model: 'gemini-3-pro' }), 'agy');
  assert.equal(quotaPool({ agent: 'claude', model: 'opus' }), 'claude');
  assert.equal(quotaPool({ agent: 'opencode', model: 'anthropic/claude-x' }), 'provider anthropic');
  assert.equal(quotaPool({ agent: 'pi', model: 'anthropic/claude-y' }), 'provider anthropic');
  assert.equal(quotaPool({ agent: 'opencode2', model: 'openai/gpt-z' }), 'provider openai');
});

test('12 reviewers on agy with no fallback: one warning naming the role, how many seats of how many, the pool, and how to mix', () => {
  const w = mixWarnings(sq({ reviewer: { count: 12, agent: 'agy', model: 'gemini-3-pro', machine: 'shaltoot' } }));
  assert.equal(w.length, 1);
  assert.match(w[0], /^⚠ reviewer: 12 of 12 seats run on agy with no fallback off it, so one agy quota stops 12 reviewers at once\. Mix: put about half of them on another agent or provider \(a seat override: roles\.reviewer\.seats\.<seat> agent and model, or Project settings\), and give the rest a fallback there/);
});

test('one seat with a way out does not silence the others: 12 agy reviewers, 1 with a codex fallback, warn 11 of 12', () => {
  const w = mixWarnings(sq({ reviewer: { count: 12, agent: 'agy', model: 'gemini-3-pro', machine: 'shaltoot', seats: { 12: { fallback: [{ agent: 'codex', model: 'gpt-5.5' }] } } } }), true);
  assert.equal(w.length, 1);
  assert.match(w[0], /^⚠ reviewer: 11 of 12 seats run on agy with no fallback off it, so one agy quota stops 11 reviewers at once\. Mix:/);
  // a seat already on another agent does not count either: 3 of 4 agy seats have no way out
  assert.match(mixWarnings(sq({ reviewer: { count: 4, agent: 'agy', model: 'g', machine: 'shaltoot', seats: { 4: { agent: 'codex', model: 'gpt-5.5' } } } }))[0],
    /^⚠ reviewer: 3 of 4 seats run on agy with no fallback off it, so one agy quota stops 3 reviewers at once\./);
});

test('with automatic backup on, a fallback on another pool is a way out (the supervisor moves a quota-stopped seat to it); one on the same pool is none', () => {
  // all-claude builders whose seats fall back to codex: quiet
  assert.deepEqual(mixWarnings(sq({ builder: { count: 3, model: 'sonnet', machine: 'shaltoot', fallback: [{ agent: 'codex', model: 'gpt-5.5' }] } }), true), []);
  // 12 agy reviewers, every one with a codex fallback: quiet
  assert.deepEqual(mixWarnings(sq({ reviewer: { count: 12, agent: 'agy', model: 'g', machine: 'shaltoot', fallback: [{ agent: 'codex', model: 'gpt-5.5' }] } }), true), []);
  // of 2 builders one has its own fallback off claude: one seat left without a way out is not two
  assert.deepEqual(mixWarnings(sq({ builder: { count: 2, model: 'sonnet', machine: 'shaltoot', seats: { 2: { fallback: [{ agent: 'opencode', model: 'openai/gpt-4' }] } } } }), true), []);
  // all-agy reviewers whose only fallback is another agy model: the same quota, so still no way out
  const w = mixWarnings(sq({ reviewer: { count: 12, agent: 'agy', model: 'gemini-3-pro', machine: 'shaltoot', fallback: [{ agent: 'agy', model: 'gemini-3-flash' }] } }), true);
  assert.equal(w.length, 1);
  assert.match(w[0], /^⚠ reviewer: 12 of 12 seats run on agy with no fallback off it/);
});

test('seats split over pools with one each, and a one-seat role, get no warning; each shared pool warns, reviewers first', () => {
  assert.deepEqual(mixWarnings(sq({ reviewer: { count: 2, agent: 'opencode', model: 'anthropic/a', machine: 'shaltoot', seats: { 2: { model: 'openai/b' } } } })), []);
  assert.deepEqual(mixWarnings(sq({ qa: { count: 1, model: 'opus', machine: 'shaltoot' } })), [], 'one seat, and the lead, are not a role to mix');
  const two = mixWarnings(sq({ builder: { count: 2, model: 'sonnet', machine: 'shaltoot' }, reviewer: { count: 2, agent: 'agy', model: 'g', machine: 'shaltoot' } }));
  assert.deepEqual(two.map((l) => l.split(':')[0]), ['⚠ reviewer', '⚠ builder']);
  // 6 on agy and 2 on codex, none with a fallback: both pools stop their seats, the bigger first
  assert.deepEqual(mixWarnings(sq({ reviewer: { count: 8, agent: 'agy', model: 'g', machine: 'shaltoot', seats: { 7: { agent: 'codex', model: 'c' }, 8: { agent: 'codex', model: 'c' } } } }))
    .map((l) => l.split(', so')[0]), ['⚠ reviewer: 6 of 8 seats run on agy with no fallback off it', '⚠ reviewer: 2 of 8 seats run on codex with no fallback off it']);
  // opencode on anthropic everywhere is one pool too
  assert.match(mixWarnings(sq({ reviewer: { count: 2, agent: 'opencode', model: 'anthropic/a', machine: 'shaltoot', seats: { 2: { model: 'anthropic/b' } } } }))[0], /2 of 2 seats run on provider anthropic with no fallback off it/);
});

test('squads with repos count every repo\'s seats of the role', () => {
  const repos = { api: { home: true, paths: { shaltoot: 'C:/a' } }, web: { home: false, paths: { shaltoot: 'C:/w' } } };
  const w = mixWarnings({ ...sq({ reviewer: { count: { api: 1, web: 1 }, agent: 'agy', model: 'g', machine: 'shaltoot' } }), repos });
  assert.match(w[0], /^⚠ reviewer: 2 of 2 seats run on agy/);
  // a fallback on the web seat leaves one seat without a way out: not two
  assert.deepEqual(mixWarnings({ ...sq({ reviewer: { count: { api: 1, web: 1 }, agent: 'agy', model: 'g', machine: 'shaltoot',
    seats: { 'web:1': { fallback: [{ agent: 'claude', model: 'opus' }] } } } }), repos }, true), []);
});

test('cb squad show ends with the warning; cb squad up prints it first and still plans every start (a warning, never a refusal)', async () => {
  const s = sq({ reviewer: { count: 2, agent: 'agy', model: 'g', machine: 'shaltoot' } });
  const shown = squadShow(s).split('\n');
  assert.match(shown.at(-1)!, /^⚠ reviewer: 2 of 2 seats run on agy/);
  const run: Runner = (_m, args) => (args[1] === 'get' ? { status: 1, stdout: '', stderr: 'agent_not_found' } : { status: 0, stdout: '{}', stderr: '' });
  const call = async (fn: string) => (fn === 'squad_get' ? s : fn === 'project_state_preview' ? { state: 'enabled' } : []);
  const out = (await squadUp('demo', true, call, run, null)).split('\n');
  assert.match(out[0], /^⚠ reviewer: 2 of 2 seats run on agy/);
  assert.ok(out.some((l) => /^start demo-R1@shaltoot \(reviewer, agy\/g\)/.test(l)) && out.some((l) => /^start demo-R2@shaltoot/.test(l)));
});

// rv463 S1: the supervisor moves a seat to its fallback only with automatic backup on in a supervised squad
// (cli/supervise.ts, state.supervised && state.auto_backup): otherwise a fallback is no way out, and the line says so
test('with automatic backup off (the default), a fallback is no way out: 12 agy reviewers with a codex fallback warn, and say why', () => {
  const s = sq({ reviewer: { count: 12, agent: 'agy', model: 'g', machine: 'shaltoot', fallback: [{ agent: 'codex', model: 'gpt-5.5' }] } });
  const off = mixWarnings(s);
  assert.equal(off.length, 1);
  assert.ok(off[0].startsWith('⚠ reviewer: 12 of 12 seats run on agy with no fallback off it in use, so one agy quota stops 12 reviewers at once. Their fallback is used only with automatic backup on in a supervised squad (Project settings), and it is off here. Mix: '), off[0]);
  assert.deepEqual(mixWarnings(s, true), [], 'backup on: every seat has a way out');
  // no fallback at all: the plain line, with no word about backup
  assert.doesNotMatch(mixWarnings(sq({ reviewer: { count: 2, agent: 'agy', model: 'g', machine: 'shaltoot' } }))[0], /backup|in use/);
  // squad show and squad up take the project's switch
  assert.match(squadShow(s), /12 of 12 seats run on agy/);
  assert.doesNotMatch(squadShow(s, true), /⚠/);
});

test('cb squad up reads the project\'s switch (squad_backup_on), and only a true counts', async () => {
  const s = sq({ reviewer: { count: 2, agent: 'agy', model: 'g', machine: 'shaltoot', fallback: [{ agent: 'codex', model: 'gpt-5.5' }] } });
  const run: Runner = (_m, args) => (args[1] === 'get' ? { status: 1, stdout: '', stderr: 'agent_not_found' } : { status: 0, stdout: '{}', stderr: '' });
  const up = async (on: unknown) => (await squadUp('demo', true, async (fn: string) => (fn === 'squad_get' ? s : fn === 'project_state_preview' ? { state: 'enabled' }
    : fn === 'squad_backup_on' ? (on instanceof Error ? Promise.reject(on) : on) : []), run, null)).split('\n')[0];
  assert.match(await up(false), /^⚠ reviewer: 2 of 2 seats run on agy/);
  assert.match(await up(new Error('no such function')), /^⚠ reviewer: 2 of 2/, 'a board without the function yet: fallbacks do not count');
  assert.match(await up([]), /^⚠ reviewer: 2 of 2/, 'only true counts');
  assert.match(await up(true), /^start /);
});

test('rv463 MEDIUM: a role from the library (#6854) is walked too, after the built-ins', async () => {
  const { setLibrary, BUILTIN_LIBRARY } = await import('../cli/roles.ts');
  setLibrary([...BUILTIN_LIBRARY, { name: 'security', caps: ['review'], scope: 'project', letter: 'S', model: 'opus' }]);
  try {
    const w = mixWarnings(sq({
      security: { count: 3, agent: 'agy', model: 'g', machine: 'shaltoot' },
      reviewer: { count: 2, agent: 'agy', model: 'g', machine: 'shaltoot' },
    }));
    assert.equal(w.length, 2);
    assert.match(w[0], /^⚠ reviewer: 2 of 2 seats run on agy/);
    assert.match(w[1], /^⚠ security: 3 of 3 seats run on agy with no fallback off it, so one agy quota stops 3 security seats at once\./);
    // one seat of a custom role is not a group
    assert.deepEqual(mixWarnings(sq({ security: { count: 1, agent: 'agy', model: 'g', machine: 'shaltoot' } })), []);
  } finally { setLibrary(null); }
});
