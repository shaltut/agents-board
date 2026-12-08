// #6897: a worktree's private test cluster that nobody uses is stopped, instead of running until someone remembers
// `node db/setup.ts --test --stop` (36 clusters, 216 processes, one night). Pure: every probe is injected, no Postgres.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clusterReport, reapIdle, type ClusterProbe } from '../db/pg.ts';

const MIN = 60_000;
const NOW = Date.parse('2026-12-07T12:00:00Z');
// root = the checkout that asks; main = the board's own checkout (its 5434 dev cluster is never touched)
const trees = ['C:/w/main', 'C:/w/self', 'C:/w/a', 'C:/w/b', 'C:/w/c', 'C:/w/down'];
type Fake = { running?: boolean; clients?: number | null; usedMinAgo?: number; stopFails?: boolean };
function probe(by: Record<string, Fake>, stopped: string[] = []): ClusterProbe {
  const f = (t: string) => by[t.replace(/^.*\/w\//, '')] ?? {};
  return {
    worktrees: () => trees,
    isMain: (t) => t === 'C:/w/main',
    running: (t) => f(t).running ?? true,
    port: (t) => 15435 + trees.indexOf(t),
    clients: (t) => (f(t).clients === undefined ? 0 : f(t).clients!),
    lastUsed: (t) => NOW - (f(t).usedMinAgo ?? 0) * MIN,
    stop: (t) => { stopped.push(t); return !f(t).stopFails; },
  };
}

test('clusterReport lists running worktree clusters with their idle minutes, never the main checkout or the caller', () => {
  const r = clusterReport('C:/w/self', probe({ a: { usedMinAgo: 90 }, b: { usedMinAgo: 5 }, c: { usedMinAgo: 200, clients: 2 }, down: { running: false } }), NOW);
  assert.deepEqual(r.map((x) => [x.tree, x.idleMin, x.clients]), [['C:/w/a', 90, 0], ['C:/w/b', 5, 0], ['C:/w/c', 0, 2]]);
});

test('a cluster whose clients cannot be counted counts as in use: never stopped on a guess', () => {
  const r = clusterReport('C:/w/self', probe({ a: { usedMinAgo: 999, clients: null } }), NOW);
  assert.equal(r.find((x) => x.tree === 'C:/w/a')!.idleMin, 0);
});

test('reapIdle stops what has no client and was last used at least the limit ago, and reports what it left', () => {
  const stopped: string[] = [];
  const r = reapIdle('C:/w/self', 30, probe({ a: { usedMinAgo: 90 }, b: { usedMinAgo: 29 }, c: { usedMinAgo: 500, clients: 1 }, down: { running: false } }, stopped), NOW);
  assert.deepEqual(stopped, ['C:/w/a']);
  assert.deepEqual(r.stopped, ['C:/w/a']);
  assert.deepEqual(r.kept.map((x) => x.tree), ['C:/w/b', 'C:/w/c']);
  assert.deepEqual(r.failed, []);
});

test('reapIdle with dryRun stops nothing; a stop that fails is named and the rest still go', () => {
  const stopped: string[] = [];
  const dry = reapIdle('C:/w/self', 30, probe({ a: { usedMinAgo: 90 } }, stopped), NOW, true);
  assert.deepEqual(stopped, []);
  assert.deepEqual(dry.stopped, ['C:/w/a']); // what it would stop
  const bad = reapIdle('C:/w/self', 30, probe({ a: { usedMinAgo: 90, stopFails: true }, b: { usedMinAgo: 90 } }, stopped), NOW);
  assert.deepEqual(bad.failed, ['C:/w/a']);
  assert.deepEqual(bad.stopped, ['C:/w/b']);
});

test('a limit under one minute is refused: it would stop a cluster a test run is about to use', () => {
  assert.throws(() => reapIdle('C:/w/self', 0, probe({}), NOW), /at least 1 minute/);
});
