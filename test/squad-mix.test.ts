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

test('12 reviewers on agy with no fallback: one warning naming the role, the count and the pool, and how to mix', () => {
  const w = mixWarnings(sq({ reviewer: { count: 12, agent: 'agy', model: 'gemini-3-pro', machine: 'shaltoot' } }));
  assert.equal(w.length, 1);
  assert.match(w[0], /^⚠ reviewer: all 12 seats run on agy, so one agy quota stops every reviewer at once\. Mix: put about half of them on another agent or provider \(a seat override: roles\.reviewer\.seats\.<seat> agent and model, or Project settings\), and give the rest a fallback there/);
});

test('a fallback on another pool is a way out (the supervisor moves a quota-stopped seat to it): no warning; one on the same pool is none', () => {
  // all-claude builders whose seats fall back to codex: quiet
  assert.deepEqual(mixWarnings(sq({ builder: { count: 3, model: 'sonnet', machine: 'shaltoot', fallback: [{ agent: 'codex', model: 'gpt-5.5' }] } })), []);
  // a seat's own fallback counts as well as the role's
  assert.deepEqual(mixWarnings(sq({ builder: { count: 2, model: 'sonnet', machine: 'shaltoot', seats: { 2: { fallback: [{ agent: 'opencode', model: 'openai/gpt-4' }] } } } })), []);
  // all-agy reviewers whose only fallback is another agy model: the same quota, so still no way out
  const w = mixWarnings(sq({ reviewer: { count: 12, agent: 'agy', model: 'gemini-3-pro', machine: 'shaltoot', fallback: [{ agent: 'agy', model: 'gemini-3-flash' }] } }));
  assert.equal(w.length, 1);
  assert.match(w[0], /^⚠ reviewer: all 12 seats run on agy, so one agy quota stops every reviewer at once\. Mix: put about half of them on another agent or provider/);
});

test('a role already mixed, by a seat override or by provider, and a one-seat role get no warning; reviewers come first', () => {
  assert.deepEqual(mixWarnings(sq({ reviewer: { count: 4, agent: 'agy', model: 'g', machine: 'shaltoot', seats: { 4: { agent: 'codex', model: 'gpt-5.5' } } } })), []);
  assert.deepEqual(mixWarnings(sq({ reviewer: { count: 2, agent: 'opencode', model: 'anthropic/a', machine: 'shaltoot', seats: { 2: { model: 'openai/b' } } } })), []);
  assert.deepEqual(mixWarnings(sq({ qa: { count: 1, model: 'opus', machine: 'shaltoot' } })), [], 'one seat, and the lead, are not a role to mix');
  const two = mixWarnings(sq({ builder: { count: 2, model: 'sonnet', machine: 'shaltoot' }, reviewer: { count: 2, agent: 'agy', model: 'g', machine: 'shaltoot' } }));
  assert.deepEqual(two.map((l) => l.split(':')[0]), ['⚠ reviewer', '⚠ builder']);
  // opencode on anthropic everywhere is one pool too
  assert.match(mixWarnings(sq({ reviewer: { count: 2, agent: 'opencode', model: 'anthropic/a', machine: 'shaltoot', seats: { 2: { model: 'anthropic/b' } } } }))[0], /all 2 seats run on provider anthropic/);
});

test('squads with repos count every repo\'s seats of the role, named by their seat keys', () => {
  const repos = { api: { home: true, paths: { shaltoot: 'C:/a' } }, web: { home: false, paths: { shaltoot: 'C:/w' } } };
  const w = mixWarnings({ ...sq({ reviewer: { count: { api: 1, web: 1 }, agent: 'agy', model: 'g', machine: 'shaltoot' } }), repos });
  assert.match(w[0], /^⚠ reviewer: all 2 seats run on agy/);
  // a fallback on the web seat alone is a way out for the role
  assert.deepEqual(mixWarnings({ ...sq({ reviewer: { count: { api: 1, web: 1 }, agent: 'agy', model: 'g', machine: 'shaltoot',
    seats: { 'web:1': { fallback: [{ agent: 'claude', model: 'opus' }] } } } }), repos }), []);
});

test('cb squad show ends with the warning; cb squad up prints it first and still plans every start (a warning, never a refusal)', async () => {
  const s = sq({ reviewer: { count: 2, agent: 'agy', model: 'g', machine: 'shaltoot' } });
  const shown = squadShow(s).split('\n');
  assert.match(shown.at(-1)!, /^⚠ reviewer: all 2 seats run on agy/);
  const run: Runner = (_m, args) => (args[1] === 'get' ? { status: 1, stdout: '', stderr: 'agent_not_found' } : { status: 0, stdout: '{}', stderr: '' });
  const call = async (fn: string) => (fn === 'squad_get' ? s : fn === 'project_state_preview' ? { state: 'enabled' } : []);
  const out = (await squadUp('demo', true, call, run, null)).split('\n');
  assert.match(out[0], /^⚠ reviewer: all 2 seats run on agy/);
  assert.ok(out.some((l) => /^start demo-R1@shaltoot \(reviewer, agy\/g\)/.test(l)) && out.some((l) => /^start demo-R2@shaltoot/.test(l)));
});
