// #6233 review: who may drain the runner, and what `cb runner --drain` says when none runs. Real cb processes, no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drainFile } from '../cli/runner-drain.ts';

const CB = join(import.meta.dirname, '..', 'cli', 'cb.ts');
const drain = (home: string, config: string, env: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, [CB, 'runner', '--drain'], {
  env: { ...process.env, CB_ROLE: undefined, CB_AGENT: undefined, CB_RUNNER_HOME: home, CB_RUNNER_CONFIG: config, ...env }, encoding: 'utf8', timeout: 30_000,
});
const listening = () => new Promise<{ port: number; close: () => void }>((ok) => {
  const s = createServer().listen(0, '127.0.0.1', () => ok({ port: (s.address() as any).port, close: () => s.close() }));
});
const config = (dir: string, port: number) => { const f = join(dir, 'runner.json'); writeFileSync(f, JSON.stringify({ log: { host: '127.0.0.1', port } })); return f; };

test('cb runner --drain with no runner on the log port says so and writes no file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-drain-'));
  try {
    const r = drain(join(dir, 'home'), config(dir, 1)); // nothing listens on port 1
    assert.notEqual(r.status, 0);
    assert.match(r.stderr + r.stdout, /no runner runs here/);
    assert.equal(existsSync(drainFile(join(dir, 'home'))), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('cb runner --drain with a runner on the log port writes the drain file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-drain-'));
  const srv = await listening();
  try {
    const r = drain(join(dir, 'home'), config(dir, srv.port)); // spawnSync blocks this loop, but the kernel completes a connect to a listening socket
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /drain requested: the runner stops taking jobs, finishes the running ones and exits/);
    assert.equal(existsSync(drainFile(join(dir, 'home'))), true);
  } finally { srv.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('cb runner --drain is for the lead and the owner: any other role is refused with who may', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-drain-'));
  const srv = await listening();
  try {
    for (const role of ['builder', 'reviewer', 'qa', 'orchestrator']) {
      const home = join(dir, role);
      const r = drain(home, config(dir, srv.port), { CB_ROLE: role });
      assert.notEqual(r.status, 0, role);
      assert.match(r.stderr + r.stdout, /for the lead and the owner only/, role);
      assert.equal(existsSync(drainFile(home)), false, `${role}: no file`);
    }
    const lead = drain(join(dir, 'lead'), config(dir, srv.port), { CB_ROLE: 'lead' });
    assert.equal(lead.status, 0, lead.stderr);
    assert.equal(existsSync(drainFile(join(dir, 'lead'))), true);
  } finally { srv.close(); rmSync(dir, { recursive: true, force: true }); }
});

// A real SIGINT to the `cb runner` parent (the console's Ctrl+C reaches the parent and the runner both). The parent used to die
// at once, and on Windows its spawnSync child with it: no drain. POSIX only: on Windows a signal sent with process.kill ends the
// target unconditionally, whatever it listens for, so this cannot be sent there (the reviewer's check used a real CTRL_C_EVENT).
test('a real SIGINT or SIGTERM to the cb runner parent does not end it while its runner child is draining', { skip: process.platform === 'win32' && 'a Windows process cannot be sent a catchable signal with process.kill' }, async () => {
  const { spawn } = await import('node:child_process');
  const { pathToFileURL } = await import('node:url');
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'cb-parent-'));
    const stop = join(dir, 'stop');
    const parent = spawn(process.execPath, [CB, 'runner'], {
      env: { ...process.env, CB_ROLE: undefined, NODE_OPTIONS: `--import ${pathToFileURL(join(import.meta.dirname, 'fixtures', 'runner-stub.mjs')).href}`, CB_TEST_RUNNER_STUB_STOP: stop },
      stdio: 'ignore',
    });
    const ended = new Promise<[number | null, string | null]>((ok) => parent.on('exit', (c, s) => ok([c, s])));
    try {
      for (let i = 0; !existsSync(stop + '.up'); i++) { assert.ok(i < 200, 'the runner child did not start'); await new Promise((ok) => setTimeout(ok, 50)); }
      parent.kill(signal);
      await new Promise((ok) => setTimeout(ok, 1_500));
      assert.equal(parent.exitCode, null, `${signal}: the parent is still there`);
      assert.equal(parent.signalCode, null, `${signal}: and was not ended by it`);
      writeFileSync(stop, ''); // the child leaves, as a drained runner does
      assert.deepEqual(await ended, [0, null], `${signal}: the parent leaves with the child's exit`);
    } finally {
      writeFileSync(stop, '');
      if (parent.exitCode === null && parent.signalCode === null) await Promise.race([ended, new Promise((ok) => setTimeout(ok, 3_000))]);
      parent.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
