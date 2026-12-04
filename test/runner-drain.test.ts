import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDrain, drainFile } from '../cli/runner-drain.ts';
import { settleOrphans } from '../cli/runner-settle.ts';

// #6233: a runner stopped to load a runner.json change or a release used to abort every running job ("runner restarted"), and
// the first start after it exited on "orphan cleanup unconfirmed" while the aborted jobs' processes were still dying.
// Pure parts only: the daemon itself runs on import (and a signal cannot be sent to a Windows child gracefully).

const rig = (running: { n: number }) => {
  const log: string[] = [];
  const drain = createDrain({
    running: () => running.n, abortAll: () => log.push('abort'), exit: (c) => log.push(`exit ${c}`), say: (m) => log.push(`say: ${m}`), begin: () => log.push('begin'),
  });
  return { drain, log };
};

test('a first signal with no job running exits at once, after it stops claiming', () => {
  const { drain, log } = rig({ n: 0 });
  assert.equal(drain.draining, false);
  drain.ask('SIGINT');
  assert.equal(drain.draining, true);
  assert.deepEqual(log.filter((l) => !l.startsWith('say')), ['begin', 'exit 0']);
});

test('a first signal with jobs running stops claiming and cancels nothing; the runner exits when the last job has ended', () => {
  const running = { n: 2 };
  const { drain, log } = rig(running);
  drain.ask('SIGINT');
  assert.deepEqual(log.filter((l) => !l.startsWith('say')), ['begin'], 'no abort, no exit while jobs run');
  assert.match(log.find((l) => l.startsWith('say'))!, /SIGINT: draining: no new jobs; 2 running job\(s\) finish first \(signal again to stop them now\)/);
  running.n = 1; drain.ended();
  assert.equal(log.includes('exit 0'), false, 'one job still runs');
  running.n = 0; drain.ended();
  assert.deepEqual(log.filter((l) => !l.startsWith('say')), ['begin', 'exit 0']);
});

test('a second signal stops the running jobs (as a first one did before) and the runner exits when they have ended', () => {
  const running = { n: 1 };
  const { drain, log } = rig(running);
  drain.ask('SIGINT');
  drain.ask('SIGINT');
  assert.deepEqual(log.filter((l) => !l.startsWith('say')), ['begin', 'abort']);
  drain.ask('SIGINT'); // a third does nothing more
  assert.equal(log.filter((l) => l === 'abort').length, 1);
  running.n = 0; drain.ended();
  assert.deepEqual(log.filter((l) => !l.startsWith('say')), ['begin', 'abort', 'exit 0']);
});

test('a request (the drain file) drains once and is no second signal: asking again does not abort', () => {
  const running = { n: 1 };
  const { drain, log } = rig(running);
  drain.request('drain requested');
  drain.request('drain requested');
  assert.deepEqual(log.filter((l) => !l.startsWith('say')), ['begin']);
  assert.equal(log.filter((l) => l.startsWith('say')).length, 1, 'said once');
  drain.ask('SIGINT'); // a person who then presses ctrl+c does stop the jobs
  assert.deepEqual(log.filter((l) => !l.startsWith('say')), ['begin', 'abort']);
});

test('settleOrphans: a record still unconfirmed is looked at again until it settles, not given up on at once', async () => {
  let calls = 0, left = true;
  const said: string[] = [];
  const r = await settleOrphans({
    reap: async () => { calls++; if (calls === 3) left = false; return calls === 1 ? 8 : 0; }, left: () => left,
    say: (m) => said.push(m), waitMs: 2_000, everyMs: 10,
  });
  assert.equal(calls, 3);
  assert.deepEqual(r, { reaped: 8, unsettled: false });
  assert.equal(said.filter((m) => /orphan cleanup unconfirmed/.test(m)).length, 1, 'said once, not at every look');
});

test('settleOrphans: a record that never settles ends the wait at the deadline, unsettled', async () => {
  let calls = 0;
  const t0 = Date.now();
  const r = await settleOrphans({ reap: async () => { calls++; return 0; }, left: () => true, say: () => {}, waitMs: 150, everyMs: 20 });
  assert.equal(r.unsettled, true);
  assert.ok(calls >= 3 && calls < 20, `looked ${calls} times`);
  assert.ok(Date.now() - t0 >= 150 && Date.now() - t0 < 2_000);
});

test('settleOrphans: nothing left after the first reap is no wait and no message', async () => {
  const said: string[] = [];
  const r = await settleOrphans({ reap: async () => 2, left: () => false, say: (m) => said.push(m), waitMs: 5_000, everyMs: 1_000 });
  assert.deepEqual(r, { reaped: 2, unsettled: false });
  assert.deepEqual(said, []);
});

test('cb runner --drain writes the drain file in the runner home and says what follows', async () => {
  const { mkdtempSync, existsSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const home = mkdtempSync(join(tmpdir(), 'cb-drain-'));
  try {
    const r = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'cli', 'cb.ts'), 'runner', '--drain'], {
      env: { ...process.env, CB_RUNNER_HOME: home }, encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /drain requested: the runner stops taking jobs, finishes the running ones and exits/);
    assert.equal(existsSync(drainFile(home)), true);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
