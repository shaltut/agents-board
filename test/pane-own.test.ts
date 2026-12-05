// #6651: a seat whose shell holds another pane's HERDR_PANE_ID (seats swapped on a machine inherit one) binds the pane herdr shows
// this agent session in, never the env's. herdr pane list says each pane's agent session; pane process-info its processes. A pane
// that is plainly another session's, with no pane of this one found, is refused in words. Pure: herdr is a stand-in, no DB.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { currentPane, ownPane, rememberPane, rememberedPane, selfFile } from '../cli/pane-follow.ts';
import { claudeAdapter } from '../cli/agents/claude.ts';
import { ADAPTERS } from '../cli/agents/index.ts';

const ME = '11111111-1111-4111-8111-111111111111', OTHER = '22222222-2222-4222-8222-222222222222';
const PID = 3_000_000_000 + process.pid; // no real process: its remembered-pane file is this test's own
after(() => rmSync(selfFile(PID), { force: true }));

type P = { pane_id: string; agent?: string; agent_session?: { value: string }; pids?: number[] };
function herdr(panes: P[], o: { listFails?: boolean; infoFails?: boolean } = {}) {
  const calls: string[] = [];
  const run = (_m: string | null, args: string[]) => {
    calls.push(args.join(' '));
    if (args[0] === 'pane' && args[1] === 'list') {
      if (o.listFails) return { status: 1, stdout: '', stderr: 'server not running' };
      return { status: 0, stdout: JSON.stringify({ result: { panes: panes.map(({ pids: _p, ...p }) => p), type: 'pane_list' } }) };
    }
    if (args[0] === 'pane' && args[1] === 'process-info') {
      const p = panes.find((x) => x.pane_id === args[3]);
      if (o.infoFails) return { status: null, error: new Error('timeout') };
      if (!p) return { status: 1, stdout: '{"error":{"code":"pane_not_found"}}' };
      return { status: 0, stdout: JSON.stringify({ result: { process_info: { pane_id: p.pane_id, shell_pid: 1, foreground_processes: (p.pids ?? []).map((pid) => ({ pid, name: 'claude' })) } } }) };
    }
    return { status: 1, stdout: '', stderr: 'unexpected' };
  };
  return { run, calls };
}
const self = { pid: PID, session: ME };
const claude = (pane_id: string, session?: string, pids: number[] = []): P => ({ pane_id, agent: 'claude', ...(session ? { agent_session: { value: session } } : {}), pids });

test('the env pane that herdr shows running this session is kept, after one pane list and no process lookup', () => {
  const h = herdr([claude('w5:p5', ME), claude('w5:p6', OTHER)]);
  assert.deepEqual(ownPane({ pane: 'w5:p5', kind: 'claude', self, run: h.run }), { pane: 'w5:p5' });
  assert.deepEqual(h.calls, ['pane list']);
});

test('an env pane that runs another session gives way to the one pane herdr shows running this session', () => {
  const h = herdr([claude('w5:p5', OTHER), claude('w5:p7', ME)]);
  assert.deepEqual(ownPane({ pane: 'w5:p5', kind: 'claude', self, run: h.run }), { pane: 'w5:p7', stale: 'w5:p5' });
});

test('with no session reported yet (a session just starting), the process ids decide', () => {
  const kept = herdr([claude('w5:p5', undefined, [PID]), claude('w5:p7')]);
  assert.deepEqual(ownPane({ pane: 'w5:p5', kind: 'claude', self, run: kept.run }), { pane: 'w5:p5' });
  const found = herdr([{ pane_id: 'w5:p5', pids: [42] }, claude('w5:p6', OTHER, [PID]), claude('w5:p7', undefined, [PID]), { pane_id: 'w5:p8', pids: [PID] }]);
  assert.deepEqual(ownPane({ pane: 'w5:p5', kind: 'claude', self, run: found.run }), { pane: 'w5:p7', stale: 'w5:p5' });
  assert.ok(!found.calls.includes('pane process-info --pane w5:p6'), 'a pane running another session is not looked into');
  assert.ok(!found.calls.includes('pane process-info --pane w5:p8'), 'a pane running another kind of agent is not looked into');
});

test('two panes showing this session (a resumed session in two panes): the process ids decide between them', () => {
  const h = herdr([claude('w5:p5', OTHER), claude('w5:p6', ME, [7]), claude('w5:p7', ME, [PID])]);
  assert.deepEqual(ownPane({ pane: 'w5:p5', kind: 'claude', self, run: h.run }), { pane: 'w5:p7', stale: 'w5:p5' });
});

test('an env pane that is plainly another session\'s, with no pane of this session found, is refused with what to do', () => {
  const h = herdr([claude('w5:p5', OTHER, [42]), claude('w5:p6', OTHER)]);
  assert.throws(() => ownPane({ pane: 'w5:p5', kind: 'claude', self, run: h.run }),
    /HERDR_PANE_ID w5:p5 is another agent's pane.*herdr pane list.*HERDR_PANE_ID=<pane>/s);
  // no session known at all, and the pane's processes lack this one
  const bare = herdr([{ pane_id: 'w5:p5', pids: [42] }]);
  assert.throws(() => ownPane({ pane: 'w5:p5', kind: 'claude', self: { pid: PID }, run: bare.run }), /is another agent's pane/);
});

test('when herdr cannot tell (not answering, no identity, a pane it no longer lists), the env pane stays as before', () => {
  assert.deepEqual(ownPane({ pane: 'w5:p5', kind: 'claude', self, run: herdr([], { listFails: true }).run }), { pane: 'w5:p5' });
  const none = herdr([claude('w5:p5', OTHER)]);
  assert.deepEqual(ownPane({ pane: 'w5:p5', kind: 'claude', self: null, run: none.run }), { pane: 'w5:p5' });
  assert.deepEqual(none.calls, [], 'no identity: herdr is not asked');
  // no session match and the process lookup does not answer: never refused on a hiccup
  assert.deepEqual(ownPane({ pane: 'w5:p5', kind: 'claude', self: { pid: PID }, run: herdr([claude('w5:p5')], { infoFails: true }).run }), { pane: 'w5:p5' });
  // the env pane is gone from herdr and nothing shows this session: kept (cb's moved-pane rules handle a gone pane)
  assert.deepEqual(ownPane({ pane: 'w5:p9', kind: 'claude', self, run: herdr([claude('w5:p5', OTHER)]).run }), { pane: 'w5:p9' });
});

test('currentPane hands a Claude seat the pane herdr shows it in, marked stale rather than moved', () => {
  const h = herdr([claude('w5:p5', OTHER), claude('w5:p7', ME)]);
  assert.deepEqual(currentPane({ machine: `po-${process.pid}`, pane: 'w5:p5', kind: 'claude', cwd: '.', run: h.run, self }), { pane: 'w5:p7', stale: 'w5:p5' });
});

test('a found pane is remembered for this agent process: later cb commands with the same stale env pane use it', () => {
  assert.equal(rememberedPane(self, 'w5:p5'), 'w5:p5', 'nothing remembered yet');
  rememberPane(self, 'w5:p5', 'w5:p7');
  assert.equal(rememberedPane(self, 'w5:p5'), 'w5:p7');
  assert.equal(rememberedPane(self, 'w9:p1'), 'w9:p1', 'another env pane is not mapped');
  assert.equal(rememberedPane({ pid: PID + 1 }, 'w5:p5'), 'w5:p5', 'another agent process is not mapped');
  assert.equal(rememberedPane(null, 'w5:p5'), 'w5:p5');
  assert.equal(rememberedPane(self, ''), '', 'no pane in the env: none');
});

test('the Claude adapter names its session and process from its own env; the other agents name none', () => {
  assert.deepEqual(claudeAdapter.selfInPane!({ CLAUDE_PID: '35040', CLAUDE_CODE_SESSION_ID: ME }), { pid: 35040, session: ME });
  assert.deepEqual(claudeAdapter.selfInPane!({ CLAUDE_PID: 'x', CLAUDE_CODE_SESSION_ID: 'not an id; rm -rf' }), null);
  assert.deepEqual(claudeAdapter.selfInPane!({ CLAUDE_CODE_SESSION_ID: ME }), { session: ME });
  for (const a of Object.values(ADAPTERS)) if (a.kind !== 'claude') assert.equal(a.selfInPane, undefined, a.kind);
});
