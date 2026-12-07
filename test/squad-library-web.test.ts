// #6922: the web squad editor reads the role library (cb.role_library, squad_options.library), not the seven built-in
// names: added roles are listed, seats are counted and named by scope and letter, the one-lead and build-review rules go
// by capability, and history lines name a role the library no longer has. With no library set, the built-ins as before.
// Pure: no database.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkSquad, diffSquads, libraryRoles, longSessionName, patchRole, patchSeat, roleLabel, seatCount, seatKeyLabel, seatKeys, setRoleLibrary,
  setRoleOn, summarizeSquad, type LibRole, type Squad,
} from '../web/src/lib/squad.ts';
import { wantList } from '../cli/squad-up.ts';
import { setLibrary, BUILTIN_LIBRARY } from '../cli/roles.ts';

afterEach(() => { setRoleLibrary(null); setLibrary(BUILTIN_LIBRARY); });

const B = (name: string, caps: string[], scope: LibRole['scope'], letter: string | null, model: string | null): LibRole =>
  ({ name, caps, scope, letter, model, agent: null, builtin: true });
const LIB: LibRole[] = [
  B('lead', ['lead', 'merge', 'write'], 'single', null, 'opus'), B('architect', ['design', 'steer', 'write'], 'project', 'A', 'opus'),
  B('owner', ['design', 'write'], 'area', 'O', 'opus'), B('builder', ['build', 'write'], 'repo', 'B', 'sonnet'),
  B('reviewer', ['review'], 'repo', 'R', 'opus'), B('qa', ['qa'], 'project', 'Q', 'sonnet'), B('investigator', ['research'], 'project', 'I', 'opus'),
  { name: 'tester', caps: ['qa'], scope: 'project', letter: 'T', model: 'gpt-x', agent: 'codex', builtin: false },
  { name: 'maker', caps: ['build', 'write'], scope: 'repo', letter: 'M', model: 'sonnet', agent: null, builtin: false },
  { name: 'checker', caps: ['review'], scope: 'repo', letter: 'K', model: 'opus', agent: null, builtin: false },
  { name: 'boss', caps: ['lead', 'merge'], scope: 'single', letter: null, model: 'opus', agent: null, builtin: false },
];
const opts = { agents: [{ agent: 'claude', main: true }, { agent: 'codex', main: true }] };
const one = (): Squad => ({ machines: { pc: { herdr: null, repo: 'C:/src/demo', board: 'C:/board' } }, roles: { lead: { count: 1, model: 'opus', machine: 'pc' } }, areas: [] });
const multi = (): Squad => ({
  machines: { pc: { herdr: null, board: 'C:/board' } },
  repos: { api: { home: true, paths: { pc: 'C:/src/api' } }, web: { paths: { pc: 'C:/src/web' } } },
  roles: { lead: { count: 1, model: 'opus', machine: 'pc' } }, areas: [],
});

test('the editor lists the library in its order; with none set, the seven built-ins', () => {
  assert.deepEqual(libraryRoles().map((r) => r.name), ['lead', 'architect', 'owner', 'builder', 'reviewer', 'qa', 'investigator']);
  setRoleLibrary(LIB);
  assert.deepEqual(libraryRoles().map((r) => r.name).slice(-4), ['tester', 'maker', 'checker', 'boss']);
  assert.equal(roleLabel('tester'), 'Tester');
  assert.equal(roleLabel('builder'), 'Builders');
});

test('an added role turns on by its scope, with its library model, and its seats are named like the CLI names them', () => {
  setRoleLibrary(LIB); setLibrary(LIB as any);
  let sq = setRoleOn(multi(), 'maker', true, {});
  assert.deepEqual(sq.roles.maker, { count: { api: 1 }, model: 'sonnet', machine: 'pc' }, 'a repo role starts with a seat in the home repo');
  sq = setRoleOn(sq, 'tester', true, {});
  assert.equal(sq.roles.tester!.model, 'gpt-x', 'the library model, which fits its library agent');
  assert.deepEqual(seatKeys(sq, 'maker'), ['api:1']);
  assert.equal(seatCount(sq, 'tester'), 1);
  assert.equal(seatKeyLabel(sq, 'maker', 'api:1'), 'Maker 1 in api');
  assert.equal(seatKeyLabel(sq, 'boss', '1'), 'Lead');
  // the same seat names as cli/squad-up.ts wantList, so the length check matches what squad up starts
  sq.roles.checker = { count: { api: 1, web: 2 }, model: 'opus', machine: 'pc' };
  const cli = wantList('p', sq as any).map((w) => w.name);
  assert.ok(cli.includes('p-T1@pc') && cli.includes('p-web-K2@pc'), cli.join(' '));
  sq.roles.checker = { count: { api: 1, ['w'.repeat(30)]: 1 }, model: 'opus', machine: 'pc' };
  sq.repos![('w'.repeat(30))] = { paths: { pc: 'C:/src/w' } };
  assert.match(longSessionName(sq, 'p') ?? '', /^p-w{30}-K1@pc$/);
});

test('rules by capability: one lead-capable role; a repo a build role counts in needs a review role there; unknown names are refused', () => {
  setRoleLibrary(LIB);
  const where = (sq: Squad) => checkSquad(sq, 'p', opts).map((p) => p.text);
  const two = one(); two.roles.boss = { count: 1, model: 'opus', machine: 'pc' };
  assert.ok(where(two).includes('A squad has one lead.'), where(two).join(' | '));
  const sq = multi(); sq.roles.maker = { count: { api: 1, web: 1 }, model: 'sonnet', machine: 'pc' }; sq.roles.checker = { count: { api: 1 }, model: 'opus', machine: 'pc' };
  assert.ok(where(sq).some((t) => /Repo web has builders but no reviewers/.test(t)), where(sq).join(' | '));
  sq.roles.checker.count = { api: 1, web: 1 };
  assert.deepEqual(where(sq), []);
  const odd = one(); (odd.roles as any).ghost = { count: 1, model: 'opus', machine: 'pc' };
  assert.ok(where(odd).some((t) => /ghost is not in the role library/.test(t)), where(odd).join(' | '));
});

test('choosing Claude for a role whose library agent is another keeps agent claude in the document', () => {
  setRoleLibrary(LIB);
  const sq = setRoleOn(one(), 'tester', true, {});
  const c = patchRole(sq, 'tester', { agent: 'claude' }, {});
  assert.equal(c.roles.tester!.agent, 'claude', 'cb.squad_set would put the library agent back for a missing key');
  assert.equal(patchRole(setRoleOn(one(), 'qa', true, { qa: 'sonnet' }), 'qa', { agent: 'claude' }, { qa: 'sonnet' }).roles.qa!.agent, undefined);
});

test('history lines name every role the squad lists, one the library no longer has included', () => {
  setRoleLibrary(LIB);
  const a = one(), b = one();
  b.roles.tester = { count: 2, model: 'gpt-x', agent: 'codex', machine: 'pc' };
  (b.roles as any).gone = { count: 1, model: 'opus', machine: 'pc' };
  assert.ok(summarizeSquad(b).some((l) => l.startsWith('Tester: 2 seats')), summarizeSquad(b).join(' | '));
  assert.ok(summarizeSquad(b).some((l) => l.startsWith('gone: 1 seat')), summarizeSquad(b).join(' | '));
  assert.ok(diffSquads(a, b).some((l) => /Tester/.test(l)), diffSquads(a, b).join(' | '));
});

test('choosing Claude for a built-in whose library agent is another gives a Claude model, not the library one', () => {
  const lib = LIB.map((r) => (r.name === 'qa' ? { ...r, agent: 'codex', model: 'gpt-x' } : r));
  setRoleLibrary(lib);
  const defaults = { qa: 'gpt-x' }; // squad_options.default_models gives the library pair's model since #6854 slice 4a
  const sq = setRoleOn(one(), 'qa', true, defaults);
  const c = patchRole(sq, 'qa', { agent: 'claude' }, defaults);
  assert.deepEqual([c.roles.qa!.agent, c.roles.qa!.model], ['claude', 'opus']);
  assert.deepEqual(checkSquad(c, 'p', opts).map((x) => x.text), []);
  const seat = patchSeat(sq, 'qa', '1', { agent: 'claude' }, defaults);
  assert.deepEqual(seat.roles.qa!.seats, { '1': { agent: 'claude', model: 'opus' } });
  // a claude built-in keeps its default as before
  setRoleLibrary(LIB);
  assert.equal(patchRole(patchRole(setRoleOn(one(), 'qa', true, { qa: 'sonnet' }), 'qa', { agent: 'codex' }, { qa: 'sonnet' }), 'qa', { agent: 'claude' }, { qa: 'sonnet' }).roles.qa!.model, 'sonnet');
});
