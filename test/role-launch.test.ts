// #6854 slice 3: squad up and the supervisor name, start and fence a seat from its role's library row (scope, letter,
// capabilities), not from a fixed list. Every launch sets CB_CAPS, so the guard reads the library's capabilities, not its
// own built-in table (a built-in Ahmed edited would otherwise keep its old rights). Pure: no database.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { wantList, launchFor } from '../cli/squad-up.ts';
import { setLibrary, BUILTIN_LIBRARY, capsEnv, settingsRole } from '../cli/roles.ts';
import { claudeAdapter } from '../cli/agents/claude.ts';

delete process.env.CB_MCP_GATE_OK;
afterEach(() => setLibrary(BUILTIN_LIBRARY));

const LIB = [...BUILTIN_LIBRARY,
  { name: 'boss', caps: ['lead', 'merge', 'write'], scope: 'single', letter: null, model: 'opus', builtin: false },
  { name: 'steward', caps: ['design', 'write'], scope: 'area', letter: 'S', model: null, builtin: false },
  { name: 'maker', caps: ['build', 'write'], scope: 'repo', letter: 'M', model: 'sonnet', builtin: false },
  { name: 'tester', caps: ['qa'], scope: 'project', letter: 'T', model: 'sonnet', builtin: false },
  { name: 'watcher', caps: [], scope: 'project', letter: 'W', model: null, builtin: false },
] as const;
const mach = { herdr: 'macbook', repo: '/w/demo', board: '/w/board' };

test('wantList names seats by the library: single leads are orch@, area roles per area, repo roles per repo, the rest numbered', () => {
  setLibrary(LIB as any);
  const squad: any = { machines: { mac: mach }, areas: ['claims'],
    roles: { boss: { count: 1, machine: 'mac' }, tester: { count: 2, machine: 'mac' }, steward: { machine: 'mac' }, maker: { count: 1, machine: 'mac' } } };
  assert.deepEqual(wantList('demo', squad).map((w) => [w.name, w.role, w.seatKey]), [
    ['orch@mac', 'boss', '1'], ['demo-S-claims@mac', 'steward', 'claims'], ['demo-M1@mac', 'maker', '1'],
    ['demo-T1@mac', 'tester', '1'], ['demo-T2@mac', 'tester', '2'],
  ]);
});

test('a launch carries CB_CAPS from the library (none for a role with none) and the settings file its capabilities pick', () => {
  setLibrary(LIB as any);
  const squad: any = { machines: { mac: mach }, areas: [], roles: { lead: { count: 1, machine: 'mac' }, tester: { count: 1, machine: 'mac' }, watcher: { count: 1, machine: 'mac' }, maker: { count: 1, machine: 'mac' } } };
  const by = Object.fromEntries(wantList('demo', squad).map((w) => [w.role, launchFor('demo', squad, w)]));
  assert.deepEqual(by.tester.env, { CB_ROLE: 'tester', CB_CAPS: 'qa', CB_AGENT: 'claude' });
  assert.equal(by.watcher.env.CB_CAPS, 'none');
  assert.equal(by.lead.env.CB_CAPS, 'lead,merge,write,move,ask');
  assert.equal(by.tester.settings, '/w/board/kit/permissions/reviewer.json');
  assert.equal(by.maker.settings, '/w/board/kit/permissions/builder.json');
  assert.equal(by.lead.settings, '/w/board/kit/permissions/lead.json');
  const spec = claudeAdapter.buildLaunch({ ...by.tester, cwd: '/w/demo' } as any);
  assert.ok(spec.args.includes('/w/board/kit/permissions/reviewer.json'), 'the claude adapter uses the capability settings file');
});

test('settings by capabilities: merge is lead.json, write is builder.json, neither is reviewer.json; built-ins as before', () => {
  for (const [r, f] of [['lead', 'lead'], ['architect', 'builder'], ['owner', 'builder'], ['builder', 'builder'], ['reviewer', 'reviewer'], ['qa', 'reviewer'], ['investigator', 'reviewer']])
    assert.equal(settingsRole(r), f, r);
  assert.equal(capsEnv('reviewer'), 'review,move,ask');
});

test('a role not in the library is refused by name at launch', () => {
  assert.throws(() => capsEnv('wizard'), /role wizard is not in the role library/);
  const squad: any = { machines: { mac: mach }, areas: [], roles: { wizard: { count: 1, machine: 'mac' } } };
  assert.throws(() => wantList('demo', squad), /role wizard is not in the role library/);
});

test('an edited built-in launches with its edited capabilities', () => {
  setLibrary(BUILTIN_LIBRARY.map((r) => (r.name === 'reviewer' ? { ...r, caps: ['review', 'write'] } : r)) as any);
  assert.equal(capsEnv('reviewer'), 'review,write');
  assert.equal(settingsRole('reviewer'), 'builder');
});

test('the supervisor starts a custom role\'s seat for the work waiting under its name, with its capabilities', async () => {
  const { planTick } = await import('../cli/supervise-plan.ts');
  setLibrary(LIB as any);
  const squad: any = { machines: { mac: mach }, areas: ['claims'], supervise: true,
    roles: { lead: { count: 1, machine: 'mac' }, tester: { count: 2, machine: 'mac' }, steward: { machine: 'mac' } } };
  const state: any = { project: 'demo', squad, supervised: true, sessions: [],
    waiting: { builder: { main: 0 }, reviewer: { main: 0 }, qa: 0, investigator: 0, architect: 0, owner: {}, tester: 1, steward: { claims: 1 } } };
  const plan = planTick({ state, herdrLive: new Set(), herdrStatus: {}, herdrDown: new Set(), launched: new Set(), macLive: 0, startsLeft: 3, failedAt: new Map(), now: Date.now() });
  assert.deepEqual(plan.start.map((l) => [l.name, l.env.CB_CAPS]).sort(), [['demo-S-claims@mac', 'design,write'], ['demo-T1@mac', 'qa']]);
});
