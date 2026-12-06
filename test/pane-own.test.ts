// #6651: a seat whose shell holds another pane's HERDR_PANE_ID (seats swapped on a machine inherit one) binds the pane its own
// agent process runs in, never the env's. herdr's own Claude SessionStart hook reports the session onto $HERDR_PANE_ID, so a
// swapped seat's session shows on the stale pane: the session is a hint, the process id (pane process-info) decides. A hiccup
// never refuses a bind. Pure: herdr is a stand-in, no DB.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { seatKey } from '../cli/bridge.ts';
import { claudeEndpointPath } from '../cli/agents/claude.ts';
import { currentPane, ownPane, rememberPane, rememberedPane, selfFile } from '../cli/pane-follow.ts';
import { claudeAdapter } from '../cli/agents/claude.ts';
import { ADAPTERS } from '../cli/agents/index.ts';

const ME = '11111111-1111-4111-8111-111111111111', R = '22222222-2222-4222-8222-222222222222';
const OLD = '33333333-3333-4333-8333-333333333333', S2 = '44444444-4444-4444-8444-444444444444';
// no real processes: their remembered-pane files are this test's own
const PID = 3_000_000_000 + process.pid, RPID = 3_100_000_000 + process.pid, DEAD = 3_200_000_000 + process.pid;
after(() => { for (const p of [PID, RPID, DEAD]) rmSync(selfFile(p), { force: true }); });

type P = { pane_id: string; agent?: string; agent_session?: { value: string }; pids?: number[] };
function herdr(panes: P[], o: { listFails?: boolean; infoFails?: boolean | string[]; tick?: () => void } = {}) {
  const calls: string[] = [];
  const run = (_m: string | null, args: string[]) => {
    calls.push(args.join(' '));
    o.tick?.();
    if (args[0] === 'pane' && args[1] === 'list') {
      if (o.listFails) return { status: 1, stdout: '', stderr: 'server not running' };
      return { status: 0, stdout: JSON.stringify({ result: { panes: panes.map(({ pids: _p, ...p }) => p), type: 'pane_list' } }) };
    }
    if (args[0] === 'pane' && args[1] === 'process-info') {
      const p = panes.find((x) => x.pane_id === args[3]);
      if (o.infoFails === true || (Array.isArray(o.infoFails) && o.infoFails.includes(args[3]))) return { status: null, error: new Error('timeout') };
      if (!p) return { status: 1, stdout: '{"error":{"code":"pane_not_found"}}' };
      return { status: 0, stdout: JSON.stringify({ result: { process_info: { pane_id: p.pane_id, shell_pid: 1, foreground_processes: (p.pids ?? []).map((pid) => ({ pid, name: 'claude' })) } } }) };
    }
    return { status: 1, stdout: '', stderr: 'unexpected' };
  };
  return { run, calls };
}
const self = { pid: PID, session: ME };
const claude = (pane_id: string, session?: string, pids: number[] = []): P => ({ pane_id, agent: 'claude', ...(session ? { agent_session: { value: session } } : {}), pids });
const looked = (calls: string[]) => calls.filter((c) => c.startsWith('pane process-info')).map((c) => c.split(' ').pop());

test('the env pane that runs this agent process is kept: one pane list, one process lookup', () => {
  const h = herdr([claude('w5:p5', ME, [PID]), claude('w5:p6', S2, [9])]);
  assert.deepEqual(ownPane({ pane: 'w5:p5', kind: 'claude', self, run: h.run }), { pane: 'w5:p5' });
  assert.deepEqual(h.calls, ['pane list', 'pane process-info --pane w5:p5']);
});

test('the real bug: herdr\'s hook reported this session onto the stale env pane; the process ids find the pane, even one showing the previous occupant', () => {
  // w5:p5 runs R's process but shows ME (my herdr hook wrote it there); my own pane w3:p2 still shows its previous occupant
  const h = herdr([claude('w5:p5', ME, [RPID]), claude('w3:p2', OLD, [PID])]);
  assert.deepEqual(ownPane({ pane: 'w5:p5', kind: 'claude', self, run: h.run }), { pane: 'w3:p2', stale: 'w5:p5' });
  // an earlier swapped seat: the env pane shows a third session, mine shows the previous occupant's
  const e = herdr([claude('w5:p5', S2, [RPID]), claude('w3:p2', OLD, [PID])]);
  assert.deepEqual(ownPane({ pane: 'w5:p5', kind: 'claude', self, run: e.run }), { pane: 'w3:p2', stale: 'w5:p5' });
});

test('the env pane\'s owner keeps it, its herdr session overwritten by a swapped seat, even when process-info fails or times out', () => {
  const panes = [claude('w5:p5', ME, [RPID]), claude('w3:p2', OLD, [PID])];
  assert.deepEqual(ownPane({ pane: 'w5:p5', kind: 'claude', self: { pid: RPID, session: R }, run: herdr(panes).run }), { pane: 'w5:p5' });
  assert.deepEqual(ownPane({ pane: 'w5:p5', kind: 'claude', self: { pid: RPID, session: R }, run: herdr(panes, { infoFails: true }).run }), { pane: 'w5:p5' });
});

test('the search looks first at panes showing this session, then at panes of its kind, then at the rest', () => {
  const h = herdr([{ pane_id: 'w5:p5', pids: [42] }, { pane_id: 'w5:p8', pids: [] }, claude('w5:p6', S2, []), claude('w5:p7', ME, [PID])]);
  assert.deepEqual(ownPane({ pane: 'w5:p5', kind: 'claude', self, run: h.run }), { pane: 'w5:p7', stale: 'w5:p5' });
  assert.deepEqual(looked(h.calls), ['w5:p5', 'w5:p7']);
  const k = herdr([{ pane_id: 'w5:p5', pids: [42] }, { pane_id: 'w5:p8', pids: [PID] }, claude('w5:p6', S2, [])]);
  assert.deepEqual(ownPane({ pane: 'w5:p5', kind: 'claude', self, run: k.run }), { pane: 'w5:p8', stale: 'w5:p5' });
  assert.deepEqual(looked(k.calls), ['w5:p5', 'w5:p6', 'w5:p8']);
  // two panes showing this session (one resumed twice): the process ids decide
  const two = herdr([claude('w5:p5', S2, [42]), claude('w5:p6', ME, [7]), claude('w5:p7', ME, [PID])]);
  assert.deepEqual(ownPane({ pane: 'w5:p5', kind: 'claude', self, run: two.run }), { pane: 'w5:p7', stale: 'w5:p5' });
});

test('refused only when every pane answered and none runs this process; one pane not answering keeps the env pane', () => {
  const h = herdr([claude('w5:p5', S2, [42]), claude('w5:p6', S2, [43]), { pane_id: 'w5:p8', pids: [44] }]);
  assert.throws(() => ownPane({ pane: 'w5:p5', kind: 'claude', self, run: h.run }),
    /HERDR_PANE_ID w5:p5 is another agent's pane.*herdr pane list.*HERDR_PANE_ID=<pane>/s);
  const hiccup = herdr([claude('w5:p5', S2, [42]), claude('w5:p6', S2, [43])], { infoFails: ['w5:p6'] });
  assert.deepEqual(ownPane({ pane: 'w5:p5', kind: 'claude', self, run: hiccup.run }), { pane: 'w5:p5' });
});

test('the whole check keeps to one deadline: past it, the env pane, never a refusal', () => {
  let now = 0;
  const panes = [claude('w5:p5', S2, [42]), ...Array.from({ length: 40 }, (_, i) => claude(`w6:p${i}`, S2, [100 + i]))];
  const h = herdr(panes, { tick: () => { now += 1000; } });
  assert.deepEqual(ownPane({ pane: 'w5:p5', kind: 'claude', self, run: h.run, budget: 6000, clock: () => now }), { pane: 'w5:p5' });
  assert.ok(h.calls.length <= 7, `${h.calls.length} herdr calls`);
  // each call gets only the time left
  const timeouts: number[] = [];
  let t = 0;
  ownPane({ pane: 'w5:p5', kind: 'claude', self, budget: 6000, clock: () => t,
    run: (m, a, timeout) => { timeouts.push(timeout ?? -1); t += 2500; return herdr(panes).run(m, a); } });
  assert.ok(timeouts.every((x) => x > 0 && x <= 6000), timeouts.join(','));
  assert.ok(timeouts[timeouts.length - 1] <= 1000, timeouts.join(','));
});

test('with no process id (session only), the session moves the seat only to the one other pane showing it, and never refuses', () => {
  const s = { session: ME };
  const kept = herdr([claude('w5:p5', ME), claude('w5:p7', S2)]);
  assert.deepEqual(ownPane({ pane: 'w5:p5', kind: 'claude', self: s, run: kept.run }), { pane: 'w5:p5' });
  assert.deepEqual(kept.calls, ['pane list']);
  assert.deepEqual(ownPane({ pane: 'w5:p5', kind: 'claude', self: s, run: herdr([claude('w5:p5', S2), claude('w5:p7', ME)]).run }), { pane: 'w5:p7', stale: 'w5:p5' });
  assert.deepEqual(ownPane({ pane: 'w5:p5', kind: 'claude', self: s, run: herdr([claude('w5:p5', S2), claude('w5:p7', OLD)]).run }), { pane: 'w5:p5' });
});

test('when herdr cannot tell (not answering, no identity, a pane it no longer lists that no pane answers for), the env pane stays as before', () => {
  assert.deepEqual(ownPane({ pane: 'w5:p5', kind: 'claude', self, run: herdr([], { listFails: true }).run }), { pane: 'w5:p5' });
  const none = herdr([claude('w5:p5', S2)]);
  assert.deepEqual(ownPane({ pane: 'w5:p5', kind: 'claude', self: null, run: none.run }), { pane: 'w5:p5' });
  assert.deepEqual(none.calls, [], 'no identity: herdr is not asked');
  assert.deepEqual(ownPane({ pane: 'w5:p9', kind: 'claude', self, run: herdr([claude('w5:p5', S2, [42])]).run }), { pane: 'w5:p9' }, 'gone, and no pane runs it: never refused');
  assert.deepEqual(ownPane({ pane: 'w5:p9', kind: 'claude', self, run: herdr([claude('w5:p5', S2, [42])], { infoFails: true }).run }), { pane: 'w5:p9' });
});

// #6777: B3@dev-vps's Claude held w5:p7, a pane herdr no longer listed; cb start, cb relay and cb iam bound it there, as the
// moved-pane rules that would find it again are for agents herdr reaches by name (not Claude)
test('an env pane herdr no longer lists: the pane that runs this agent process, marked stale (its row is not moved)', () => {
  const pid = `w7:p${process.pid}`;
  const h = herdr([claude('w5:p5', S2, [42]), claude(pid, OLD, [PID])]);
  assert.deepEqual(ownPane({ pane: 'w5:p7', kind: 'claude', self, run: h.run }), { pane: pid, stale: 'w5:p7' });
  assert.ok(!looked(h.calls).includes('w5:p7'), 'the gone pane is not asked about');
  assert.deepEqual(currentPane({ machine: `po-${process.pid}`, pane: 'w5:p7', kind: 'claude', cwd: '.', run: herdr([claude(pid, ME, [PID])]).run, self }), { pane: pid, stale: 'w5:p7' });
});

test('currentPane hands a Claude seat the pane its process runs in, marked stale rather than moved', () => {
  const h = herdr([claude('w5:p5', ME, [RPID]), claude('w5:p7', OLD, [PID])]);
  assert.deepEqual(currentPane({ machine: `po-${process.pid}`, pane: 'w5:p5', kind: 'claude', cwd: '.', run: h.run, self }), { pane: 'w5:p7', stale: 'w5:p5' });
});

test('a found pane is remembered for this agent process and session: later cb commands with the same stale env pane use it', () => {
  assert.equal(rememberedPane(self, 'w5:p5'), 'w5:p5', 'nothing remembered yet');
  rememberPane(self, 'w5:p5', 'w5:p7');
  assert.equal(rememberedPane(self, 'w5:p5'), 'w5:p7');
  if (process.platform !== 'win32') assert.equal(statSync(selfFile(PID)).mode & 0o777, 0o600);
  assert.equal(rememberedPane(self, 'w9:p1'), 'w9:p1', 'another env pane is not mapped');
  assert.equal(rememberedPane({ pid: PID + 1, session: ME }, 'w5:p5'), 'w5:p5', 'another agent process is not mapped');
  assert.equal(rememberedPane({ pid: PID, session: S2 }, 'w5:p5'), 'w5:p5', 'the same pid in another session (a reused pid) is not mapped');
  assert.equal(rememberedPane({ pid: PID }, 'w5:p5'), 'w5:p5', 'no session to match: not mapped');
  assert.equal(rememberedPane(null, 'w5:p5'), 'w5:p5');
  assert.equal(rememberedPane(self, ''), '', 'no pane in the env: none');
});

test('a file left by a dead process (no session in it) is not used, and remembering sweeps files of processes that are gone', () => {
  writeFileSync(selfFile(RPID), JSON.stringify({ env: 'w5:p5', pane: 'w9:p9' }));
  assert.equal(rememberedPane({ pid: RPID, session: ME }, 'w5:p5'), 'w5:p5');
  writeFileSync(selfFile(DEAD), JSON.stringify({ env: 'w5:p5', pane: 'w9:p9', session: ME }));
  rememberPane(self, 'w5:p5', 'w5:p7');
  assert.equal(existsSync(selfFile(DEAD)), false, 'a gone process\'s file is swept');
  assert.equal(existsSync(selfFile(PID)), true, 'the one just written stays');
});

// B3: the installed SessionStart hook is `node cli/relay.ts` with no --pane. It hands Claude's inbox to the pane this Claude's
// process runs in. A relay lock held by this test makes the relay it starts leave at once (one relay per seat), so nothing
// connects anywhere.
test('the relay launcher a SessionStart hook runs hands the inbox to the pane this Claude runs in, not the stale env pane', { timeout: 60_000 }, () => {
  const M = `own-${process.pid}`, stale = `st-${process.pid}`, mine = `mn-${process.pid}`, other = `ot-${process.pid}`;
  const files = [stale, mine, other].flatMap((p) => [claudeEndpointPath(M, p), join(tmpdir(), `cb-relay-${seatKey(M, p)}.pid`), join(tmpdir(), `cb-relay-${seatKey(M, p)}.log`)]);
  const hold = (p: string) => { const f = join(tmpdir(), `cb-relay-${seatKey(M, p)}.pid`); writeFileSync(f, String(process.pid)); utimesSync(f, new Date(), new Date()); };
  const launch = (panes: unknown[], pid: number) => spawnSync(process.execPath, ['cli/relay.ts'], { encoding: 'utf8', timeout: 30_000, env: {
    ...process.env, CB_MACHINE: M, CB_AGENT: 'claude', HERDR_PANE_ID: stale, CLAUDE_PID: String(pid), CLAUDE_CODE_SESSION_ID: ME,
    CLAUDE_CODE_MESSAGING_SOCKET: join(tmpdir(), `own-sock-${process.pid}`), CLAUDE_CODE_MESSAGING_TOKEN: 'test-only',
    CB_DATABASE_URL: 'postgres://cb@127.0.0.1:1/claude_board_test_none', CB_BOARD_URL: '', CB_TEST_PANES: JSON.stringify(panes),
    NODE_OPTIONS: `--import ${pathToFileURL(resolve('test/fixtures/own-herdr.mjs')).href}` } });
  try {
    for (const p of [stale, mine, other]) hold(p);
    // herdr's own hook reported this session onto the stale pane; this Claude runs in `mine`
    const r = launch([{ pane_id: stale, agent: 'claude', session: ME, pids: [RPID] }, { pane_id: mine, agent: 'claude', session: OLD, pids: [PID] }], PID);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(existsSync(claudeEndpointPath(M, mine)), true, 'the inbox goes to the pane this Claude runs in');
    assert.equal(existsSync(claudeEndpointPath(M, stale)), false, 'the stale pane\'s seat keeps its own inbox');
    rmSync(claudeEndpointPath(M, mine), { force: true });
    // the env pane's owner: kept
    assert.equal(launch([{ pane_id: stale, agent: 'claude', session: ME, pids: [RPID] }], RPID).status, 0);
    assert.equal(existsSync(claudeEndpointPath(M, stale)), true);
    rmSync(claudeEndpointPath(M, stale), { force: true });
    // the env pane runs another process and no pane runs this one: nothing is taken, and the hook still exits 0
    assert.equal(launch([{ pane_id: stale, agent: 'claude', session: S2, pids: [RPID] }, { pane_id: other, agent: 'claude', pids: [9] }], PID).status, 0);
    assert.equal([stale, mine, other].some((p) => existsSync(claudeEndpointPath(M, p))), false);
  } finally { for (const f of files) rmSync(f, { force: true }); }
});
test('the Claude adapter names its session and process from its own env; the other agents name none', () => {
  assert.deepEqual(claudeAdapter.selfInPane!({ CLAUDE_PID: '35040', CLAUDE_CODE_SESSION_ID: ME }), { pid: 35040, session: ME });
  assert.deepEqual(claudeAdapter.selfInPane!({ CLAUDE_PID: 'x', CLAUDE_CODE_SESSION_ID: 'not an id; rm -rf' }), null);
  assert.deepEqual(claudeAdapter.selfInPane!({ CLAUDE_CODE_SESSION_ID: ME }), { session: ME });
  for (const a of Object.values(ADAPTERS)) if (a.kind !== 'claude') assert.equal(a.selfInPane, undefined, a.kind);
});
