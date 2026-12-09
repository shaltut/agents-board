// #7507: a seat whose pane changed agent (codex to agy, in the same pane) kept a relay of the old kind. Two readings stay pure here:
// a restart asked with another --agent hands over to that kind (the request carries it; the running relay's handoff reads it), and a pane
// that lists only an agent of another kind than the seat is bound with is named, never read as "agent not alive". Pure: no DB, no herdr.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cooperativeRestart, clearRestart, declineRestart, restartAgent } from '../cli/relay-restart.ts';
import { otherAgentInPane } from '../cli/relay-seat.ts';

const dir = () => mkdtempSync(join(tmpdir(), 'cb-kind-'));

test('#7507: a restart asked with another agent kind is handed over as that kind', async () => {
  const d = dir();
  try {
    const lock = join(d, 'lock'), file = join(d, 'restart');
    writeFileSync(lock, String(process.pid)); // the running relay: alive and fresh
    const asked = cooperativeRestart({ lock, file, pid: process.pid, agent: 'agy', relaunch: () => { throw new Error('must not launch'); }, log: () => {} });
    await new Promise((r) => setTimeout(r, 300));
    // the running relay reads it when it hands over (before it clears the request)
    assert.equal(restartAgent(file, process.pid, 'codex'), 'agy');
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).agent, 'agy');
    clearRestart(file, process.pid);
    assert.equal(await asked, true);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('#7507: a restart with no agent, a declined or cleared one, or a request for another relay keeps the relay\'s own kind', async () => {
  const d = dir();
  try {
    const file = join(d, 'restart');
    assert.equal(restartAgent(file, process.pid, 'codex'), 'codex', 'no request');
    writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now() }));
    assert.equal(restartAgent(file, process.pid, 'codex'), 'codex', 'a request that names no agent');
    writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now(), agent: 'agy' }));
    assert.equal(restartAgent(file, process.pid + 1, 'codex'), 'codex', 'a request for another relay');
    declineRestart(file, process.pid);
    assert.equal(restartAgent(file, process.pid, 'codex'), 'codex', 'a declined request');
    for (const bad of ['', 'Agy', '../x', 'a b', 'x'.repeat(40), 7, null]) {
      writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now(), agent: bad }));
      assert.equal(restartAgent(file, process.pid, 'codex'), 'codex', `an agent value that is no kind name: ${JSON.stringify(bad)}`);
    }
  } finally { rmSync(d, { recursive: true, force: true }); }
});

const list = (...agents: Array<{ name?: string; pane_id: string; agent: string }>) => ({ result: { agents } });

test('#7507: a pane that lists only an agent of another kind is named, with that kind', () => {
  assert.equal(otherAgentInPane(list({ name: 'r1-agy', pane_id: 'w1:p1', agent: 'agy' }), 'w1:p1', 'codex'), 'agy');
  assert.equal(otherAgentInPane(list({ pane_id: 'w1:p1', agent: 'claude' }), 'w1:p1', 'codex'), 'claude', 'an agent with no name counts too');
  assert.equal(otherAgentInPane({ agents: [{ name: 'x', pane_id: 'w1:p1', agent: 'agy' }] }, 'w1:p1', 'codex'), 'agy', 'the plain list shape');
});

test('#7507: no other kind is named when the pane holds the seat\'s own kind, nothing, or only another pane\'s agent', () => {
  assert.equal(otherAgentInPane(list({ name: 'a', pane_id: 'w1:p1', agent: 'codex' }, { name: 'b', pane_id: 'w1:p1', agent: 'agy' }), 'w1:p1', 'codex'), null, 'its own kind is there');
  assert.equal(otherAgentInPane(list({ pane_id: 'w1:p1', agent: 'codex' }), 'w1:p1', 'codex'), null, 'its own kind, unnamed');
  assert.equal(otherAgentInPane(list(), 'w1:p1', 'codex'), null);
  assert.equal(otherAgentInPane(list({ name: 'a', pane_id: 'w1:p2', agent: 'agy' }), 'w1:p1', 'codex'), null, 'another pane');
  assert.equal(otherAgentInPane(null, 'w1:p1', 'codex'), null);
  assert.equal(otherAgentInPane({ result: { agents: 'x' } }, 'w1:p1', 'codex'), null);
  assert.equal(otherAgentInPane(list({ name: 'a', pane_id: 'w1:p1', agent: 'grok' }), 'w1:p1', 'cursor'), null, 'cursor is herdr\'s grok');
});
