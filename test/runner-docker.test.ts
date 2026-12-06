// #6745: the runner claims a DB job only while the Docker engine answers. The gate (cli/runner-docker.ts) with a fake probe, clock
// and timer: no board, database or Docker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dockerGate, dockerProbe } from '../cli/runner-docker.ts';

function rig(answers: boolean[]) {
  let t = 1_000_000;
  const said: string[] = [], told: boolean[] = [], timers: { at: number; f: () => void }[] = [];
  let probes = 0, wakes = 0;
  const gate = dockerGate({
    probe: async () => { probes++; const a = answers.shift(); if (a === undefined) throw new Error('no answer scripted'); return a; },
    say: (m) => said.push(m),
    tell: async (up) => { told.push(up); },
    wake: () => { wakes++; },
    now: () => t,
    timer: (f, ms) => { timers.push({ at: t + ms, f }); },
    okMs: 10_000,
    backoffMs: [5_000, 10_000, 20_000],
  });
  // moves the clock and fires the timers that are due, as Node would
  const advance = (ms: number) => {
    t += ms;
    for (const x of timers.splice(0).sort((a, b) => a.at - b.at)) if (x.at <= t) x.f(); else timers.push(x);
  };
  return { gate, said, told, timers, advance, probes: () => probes, wakes: () => wakes };
}
const flush = () => new Promise((r) => setImmediate(r));

test('an answer is kept for a few seconds: claims under load cost no probe each', async () => {
  const r = rig([true, true]);
  assert.equal(await r.gate.ok(), true);
  assert.equal(await r.gate.ok(), true);
  r.advance(9_000);
  assert.equal(await r.gate.ok(), true);
  assert.equal(r.probes(), 1);
  r.advance(2_000);
  assert.equal(await r.gate.ok(), true);
  assert.equal(r.probes(), 2, 'asked again once the answer is older than okMs');
  assert.deepEqual(r.said, [], 'Docker up from the start is not news');
  assert.deepEqual(r.told, []);
});

test('two claims at once share one probe', async () => {
  const r = rig([true]);
  const [a, b] = await Promise.all([r.gate.ok(), r.gate.ok()]);
  assert.deepEqual([a, b, r.probes()], [true, true, 1]);
});

test('Docker down: said once in the pane and once to the board, retried with backoff, and said again when it answers', async () => {
  const r = rig([false, false, false, false, true]);
  assert.equal(await r.gate.ok(), false);
  await flush();
  assert.equal(r.said.length, 1);
  assert.match(r.said[0]!, /DB lanes paused: Docker is not running/);
  assert.match(r.said[0]!, /other jobs still run/i);
  assert.deepEqual(r.told, [false]);
  // within the backoff window no probe runs, whatever asks
  r.advance(4_000);
  assert.equal(await r.gate.ok(), false);
  assert.equal(r.probes(), 1);
  // the retry timer wakes a claim pass when the window ends; each window is longer than the last, up to the cap
  assert.equal(r.wakes(), 0);
  r.advance(1_000);
  assert.equal(r.wakes(), 1);
  assert.equal(await r.gate.ok(), false);
  assert.equal(r.probes(), 2);
  r.advance(9_999);
  assert.equal(await r.gate.ok(), false);
  assert.equal(r.probes(), 2, 'the second window is 10 s');
  r.advance(1);
  assert.equal(await r.gate.ok(), false);
  r.advance(20_000);
  assert.equal(await r.gate.ok(), false);
  r.advance(20_000);
  assert.equal(r.wakes(), 4);
  assert.equal(r.probes(), 4);
  await flush();
  assert.equal(r.said.length, 1, 'still down is not said again');
  assert.deepEqual(r.told, [false]);
  // it answers: said once, told once, and the backoff starts over
  assert.equal(await r.gate.ok(), true);
  await flush();
  assert.equal(r.said.length, 2);
  assert.match(r.said[1]!, /Docker answers again/);
  assert.deepEqual(r.told, [false, true]);
  assert.equal(r.timers.length, 0, 'no retry is left pending once Docker is up');
});

test('a probe that throws counts as down', async () => {
  const r = rig([]);
  assert.equal(await r.gate.ok(), false);
  await flush();
  assert.deepEqual(r.told, [false]);
});

test('lost(): a job that found Docker gone closes the gate at once, without a probe; once only', async () => {
  const r = rig([true, true]);
  assert.equal(await r.gate.ok(), true);
  r.gate.lost();
  r.gate.lost();
  await flush();
  assert.equal(await r.gate.ok(), false, 'the cached "up" no longer holds');
  assert.equal(r.probes(), 1);
  assert.equal(r.said.length, 1);
  assert.deepEqual(r.told, [false]);
  assert.equal(r.timers.length, 1, 'one retry pending, not one per lost()');
  r.advance(5_000);
  assert.equal(await r.gate.ok(), true);
  await flush();
  assert.deepEqual(r.told, [false, true]);
});

test('a board that cannot take the news is said in the pane; the gate still works', async () => {
  const said: string[] = [];
  const gate = dockerGate({ probe: async () => false, say: (m) => said.push(m), tell: async () => { throw new Error('function cb.runner_docker does not exist'); },
    wake: () => {}, timer: () => {} });
  assert.equal(await gate.ok(), false);
  await flush();
  assert.match(said.join('\n'), /could not tell the board.*runner_docker does not exist/);
});

test('dockerProbe: exit 0 is up; a non-zero exit, a program that is not there, or a hang past its limit is down', async () => {
  assert.equal(await dockerProbe(['node', '-e', 'void 0'], 10_000)(), true);
  assert.equal(await dockerProbe(['node', '-e', 'process.exit(1)'], 10_000)(), false);
  assert.equal(await dockerProbe(['no-such-docker-xyz', 'info'], 10_000)(), false);
  const t = Date.now();
  assert.equal(await dockerProbe(['node', '-e', 'setTimeout(() => {}, 30000)'], 500)(), false);
  assert.ok(Date.now() - t < 15_000, 'the limit ends it');
});
