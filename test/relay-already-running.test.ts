// #6856: cb relay --agent for a pane whose relay already runs says so (pid) and exits 0, on any platform. Before, inside a
// Windows job it refused with "start it from outside" though the relay was live. No database: the check is the lock file.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { seatKey } from '../cli/bridge.ts';

const pane = `already-${process.pid}`;
const lock = join(tmpdir(), `cb-relay-${seatKey('testbox', pane)}.pid`);
after(() => rmSync(lock, { force: true }));

test('#6856: a fresh lock held by a live process: exit 0, names the pid, starts nothing', () => {
  writeFileSync(lock, String(process.pid)); // this process stands for the running relay
  const r = spawnSync(process.execPath, [resolve('cli/relay.ts'), '--pane', pane, '--agent', 'pi'],
    { encoding: 'utf8', timeout: 30_000, env: { ...process.env, CB_MACHINE: 'testbox', CB_AGENT: 'pi' } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, new RegExp(`relay already running \\(pid ${process.pid}, live\\)`));
});
