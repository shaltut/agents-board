// #5612: herdr pane move gives a pane a new id, but the shells in it keep the HERDR_PANE_ID they started with. A seat
// herdr reaches by name (codex, agy, pi) is found again: by the herdr name its relay kept, else by its folder. Pure: no DB.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentPane, locateSeat, paneNow, readWhere, recordMove, seatPane, whereFile, writeWhere, PANE_GONE_WHY } from '../cli/pane-follow.ts';
import { seatKey } from '../cli/bridge.ts';

const M = `pf-${process.pid}`;
const lockOf = (pane: string) => join(tmpdir(), `cb-relay-${seatKey(M, pane)}.pid`);
const made: string[] = [];
after(() => { for (const f of made) rmSync(f, { force: true }); });
const where = (pane: string, w: Parameters<typeof writeWhere>[2]) => { made.push(whereFile(M, pane)); writeWhere(M, pane, w); };
const liveLock = (pane: string) => { const f = lockOf(pane); made.push(f); writeFileSync(f, String(process.pid)); };

const list = { result: { agents: [
  { name: 'demo-b1', pane_id: 'wT:p2', agent: 'agy', cwd: 'E:\\w\\pc3' },
  { name: 'demo-b2', pane_id: 'wT:p3', agent: 'codex', cwd: 'E:\\w\\pc1' },
  { name: 'demo-b3', pane_id: 'wT:p4', agent: 'codex', cwd: 'E:\\w\\pc2' },
  { name: 'demo-l1', pane_id: 'wT:p5', agent: 'claude', cwd: 'E:\\w\\pc2' },
] } };

test('paneNow: herdr pane get answers with the pane as it is now; pane_not_found is gone; anything else unknown', () => {
  assert.deepEqual(paneNow({ status: 0, stdout: '{"result":{"pane":{"pane_id":"wG:p1"},"type":"pane_info"}}' }), { state: 'live', pane: 'wG:p1' });
  // real herdr 0.9.5: right after herdr pane move, the old id still answers, with the moved pane under its new id
  assert.deepEqual(paneNow({ status: 0, stdout: '{"result":{"pane":{"pane_id":"w1:p3"}}}' }), { state: 'live', pane: 'w1:p3' });
  assert.deepEqual(paneNow({ status: 0, stdout: 'not json' }), { state: 'live' });
  assert.deepEqual(paneNow({ status: 1, stdout: '{"error":{"code":"pane_not_found","message":"pane wR:pJ not found"}}', stderr: '' }), { state: 'gone' });
  assert.deepEqual(paneNow({ status: 1, stdout: '', stderr: '{"error":{"code":"pane_not_found"}}' }), { state: 'gone' });
  assert.deepEqual(paneNow({ status: 1, stdout: '', stderr: 'server not running' }), { state: 'unknown' });
  assert.deepEqual(paneNow({ status: null, error: new Error('spawn herdr ENOENT') }), { state: 'unknown' });
});

test('locateSeat: by herdr name and kind; with no name, the one agent of the kind in the seat folder', () => {
  assert.equal(locateSeat(list, { kind: 'agy', name: 'demo-b1' }), 'wT:p2');
  assert.equal(locateSeat(list, { kind: 'codex', name: 'demo-b1' }), null, 'a name of another kind is not this seat');
  assert.equal(locateSeat(list, { kind: 'codex', name: 'gone-one', cwd: 'E:\\w\\pc1' }), null, 'a known name that herdr no longer lists is never guessed from the folder');
  assert.equal(locateSeat(list, { kind: 'codex', cwd: 'E:\\w\\pc1' }), 'wT:p3');
  assert.equal(locateSeat(list, { kind: 'codex', cwd: 'e:/w/pc1/', platform: 'win32' }), 'wT:p3', 'Windows folders compare without case or slash style');
  assert.equal(locateSeat(list, { kind: 'codex', cwd: 'e:/w/pc1', platform: 'linux' }), null, 'POSIX folders compare exactly');
  assert.equal(locateSeat(list, { kind: 'codex', cwd: 'E:\\w\\pc2' }), 'wT:p4', 'a Claude agent in the same folder is not a codex seat');
  const two = { result: { agents: [...list.result.agents, { name: 'demo-b4', pane_id: 'wT:p6', agent: 'codex', cwd: 'E:\\w\\pc1' }] } };
  assert.equal(locateSeat(two, { kind: 'codex', cwd: 'E:\\w\\pc1' }), null, 'two candidates: no guess');
  assert.equal(locateSeat(null, { kind: 'codex', cwd: 'E:\\w\\pc1' }), null);
  assert.equal(locateSeat(list, { kind: 'codex' }), null);
});

test('where file: a round trip; a missing or broken file reads empty', () => {
  where('wA:p1', { name: 'demo-b2', from: ['wZ:p9'] });
  assert.deepEqual(readWhere(M, 'wA:p1'), { name: 'demo-b2', from: ['wZ:p9'] });
  assert.deepEqual(readWhere(M, 'wA:none'), {});
  made.push(whereFile(M, 'wA:bad')); writeFileSync(whereFile(M, 'wA:bad'), '{not json');
  assert.deepEqual(readWhere(M, 'wA:bad'), {});
});

test('seatPane: follows a move only to a live relay that names this pane as where it came from', () => {
  where('wB:p1', { name: 'demo-b2', moved: 'wC:p1' });
  assert.equal(seatPane(M, 'wB:p1'), 'wB:p1', 'no relay holds the new pane: the env pane stays');
  liveLock('wC:p1');
  assert.equal(seatPane(M, 'wB:p1'), 'wB:p1', 'the new pane does not say it came from here');
  where('wC:p1', { name: 'demo-b2', from: ['wB:p1'] });
  assert.equal(seatPane(M, 'wB:p1'), 'wC:p1');
  // a second move: wC -> wD
  where('wC:p1', { name: 'demo-b2', from: ['wB:p1'], moved: 'wD:p1' });
  where('wD:p1', { name: 'demo-b2', from: ['wB:p1', 'wC:p1'] });
  liveLock('wD:p1');
  assert.equal(seatPane(M, 'wB:p1'), 'wD:p1');
  // a stale lock (a relay that died: herdr restarted, the machine rebooted) is not followed
  const old = new Date(Date.now() - 60_000); utimesSync(lockOf('wD:p1'), old, old);
  assert.equal(seatPane(M, 'wB:p1'), 'wC:p1');
  // a loop never hangs
  where('wE:p1', { moved: 'wF:p1', from: ['wF:p1'] }); where('wF:p1', { moved: 'wE:p1', from: ['wE:p1'] });
  liveLock('wE:p1'); liveLock('wF:p1');
  assert.ok(['wE:p1', 'wF:p1'].includes(seatPane(M, 'wE:p1')));
  assert.equal(seatPane(M, ''), '');
});

type Call = string[];
// as real herdr 0.9.5: a pane id in gone is not found (after a herdr restart); one in moved still answers, with the pane's
// new id (right after herdr pane move); any other is live under its own id
const fakeRun = (gone: Set<string>, agents: unknown = list, moved: Record<string, string> = {}) => {
  const calls: Call[] = [];
  const run = (_m: string | null, args: string[]) => {
    calls.push(args);
    if (args[0] === 'pane' && args[1] === 'get') return gone.has(args[2]!)
      ? { status: 1, stdout: `{"error":{"code":"pane_not_found","message":"pane ${args[2]} not found"}}`, stderr: '' }
      : { status: 0, stdout: JSON.stringify({ result: { pane: { pane_id: moved[args[2]!] ?? args[2] } } }), stderr: '' };
    if (args[0] === 'agent' && args[1] === 'list') return { status: 0, stdout: JSON.stringify(agents), stderr: '' };
    throw new Error(`unexpected herdr call ${args.join(' ')}`);
  };
  return { run, calls };
};

test('currentPane: a live env pane is used as it is; Claude and OpenCode seats are never re-resolved', () => {
  const f = fakeRun(new Set());
  assert.deepEqual(currentPane({ machine: M, pane: 'wG:p1', kind: 'codex', cwd: 'E:\\w\\pc1', run: f.run }), { pane: 'wG:p1' });
  const g = fakeRun(new Set(['wG:p2']));
  assert.deepEqual(currentPane({ machine: M, pane: 'wG:p2', kind: 'claude', cwd: 'E:\\w\\pc2', run: g.run }), { pane: 'wG:p2' });
  assert.deepEqual(currentPane({ machine: M, pane: 'wG:p2', kind: 'opencode', cwd: 'E:\\w\\pc2', run: g.run }), { pane: 'wG:p2' });
  assert.equal(g.calls.length, 0, 'their delivery never goes through the pane id: no herdr call');
});

test('currentPane: an env pane herdr moved resolves to its new id at once, with no name or folder needed (review of PR 398, blocker 1)', () => {
  const f = fakeRun(new Set(), list, { 'w2:p3': 'w1:p3' });
  assert.deepEqual(currentPane({ machine: M, pane: 'w2:p3', kind: 'codex', cwd: 'C:\nowhere', run: f.run }), { pane: 'w1:p3', moved: 'w2:p3' });
  assert.deepEqual(f.calls, [['pane', 'get', 'w2:p3']], 'one herdr call');
});

test('currentPane: a gone env pane resolves by the herdr name its relay kept, else by the seat folder', () => {
  where('wH:p1', { name: 'demo-b1' });
  const f = fakeRun(new Set(['wH:p1']));
  assert.deepEqual(currentPane({ machine: M, pane: 'wH:p1', kind: 'agy', cwd: 'C:\\elsewhere', run: f.run }), { pane: 'wT:p2', moved: 'wH:p1' });
  const g = fakeRun(new Set(['wH:p2']));
  assert.deepEqual(currentPane({ machine: M, pane: 'wH:p2', kind: 'codex', cwd: 'E:\\w\\pc2', run: g.run }), { pane: 'wT:p4', moved: 'wH:p2' });
});

test('currentPane: a gone env pane that matches no seat is refused with what to do', () => {
  const f = fakeRun(new Set(['wR:pJ']));
  assert.throws(() => currentPane({ machine: M, pane: 'wR:pJ', kind: 'codex', cwd: 'C:\\nowhere', run: f.run }),
    (e: any) => /wR:pJ/.test(e.message) && /herdr agent list/.test(e.message) && /HERDR_PANE_ID/.test(e.message));
});

test('currentPane: herdr that cannot answer leaves the env pane (no refusal on a herdr hiccup)', () => {
  const run = () => ({ status: 1, stdout: '', stderr: 'connection refused' });
  assert.deepEqual(currentPane({ machine: M, pane: 'wI:p1', kind: 'codex', cwd: 'E:\\w\\pc1', run }), { pane: 'wI:p1' });
});

test('recordMove: the old pane points on, the new one keeps the name and every pane it came from', () => {
  where('wJ:p1', { name: 'demo-b2', from: ['wJ:p0'] });
  made.push(whereFile(M, 'wJ:p2'));
  recordMove(M, 'wJ:p1', 'wJ:p2');
  assert.deepEqual(readWhere(M, 'wJ:p1'), { name: 'demo-b2', from: ['wJ:p0'], moved: 'wJ:p2' });
  assert.deepEqual(readWhere(M, 'wJ:p2'), { name: 'demo-b2', from: ['wJ:p0', 'wJ:p1'] });
  liveLock('wJ:p2');
  assert.equal(seatPane(M, 'wJ:p0'), 'wJ:p0', 'wJ:p0 has no pointer of its own');
  assert.equal(seatPane(M, 'wJ:p1'), 'wJ:p2');
});

test('PANE_GONE_WHY fits the board\'s 120-character relay exit line and says how to recover', () => {
  const why = PANE_GONE_WHY('agy', 'wR:pJ');
  assert.ok(why.length <= 120, `${why.length}: ${why}`);
  assert.match(why, /wR:pJ/);
  assert.match(why, /HERDR_PANE_ID/);
  assert.match(why, /cb relay --restart/);
});
