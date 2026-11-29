// #4934 (#3222 S3 done-when): how a CLI suite runs cb. By default it is this checkout's cb on the test database. With
// CB_TEST_TRANSPORT=api it is a copy of the code (fixtures/hook-install.ts) that has a board address and a machine key,
// against the board's server on a thread of this process (fixtures/board-thread.ts). The copy's own database address
// leads nowhere and the run's CB_DATABASE_URL is not handed to it, so a cb that went to a database instead fails: a
// command that passes in API mode went over the API. A runner job takes no environment, so test/api-mode/<suite>.test.ts
// sets the switch and imports the suite. A suite takes freshDb and runCb from here.
import { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { freshDb as wipe, TEST_URL } from './helpers.ts';
import { hookInstall } from './fixtures/hook-install.ts';

export const API = process.env.CB_TEST_TRANSPORT === 'api';
const WAIT_MS = 120_000;

/** The options of a test about something only a database connection has. The reason shows beside the skip. */
export const dbOnly = (why: string) => ({ skip: API ? `database only: ${why}` : false });

/** A key opens one machine, so API mode holds one for each machine the suites write as. */
const MACHINES = ['test', 'mac', 'macbook', 'pc', 'vps', 'shaltoot', 'testbox', 'm'];

async function overApi() {
  process.env.CB_API_RATE = '100000'; // a suite is one busy key, not a seat
  const board = new Worker(new URL('./fixtures/board-thread.ts', import.meta.url));
  const port = await new Promise<number>((ok, no) => { board.once('message', ok); board.once('error', no); });
  const install = await hookInstall(after);
  after(async () => {
    await board.terminate();
    assert.equal(install.fallbacks(), 0, 'a cb in API mode went to a database');
  });
  return { install, url: `http://127.0.0.1:${port}` };
}
const api = API ? await overApi() : null;

/** A wiped test database (helpers.ts); in API mode with a new key for each machine, installed in the copy. */
export async function freshDb() {
  const sql = await wipe();
  if (api) await installKeys(sql);
  return sql;
}

async function installKeys(sql: any) {
  // issuing a key writes an event: take those out again, so a suite reads the events of its own test only
  const [{ last }] = await sql`select coalesce(max(id), 0) as last from cb.events`;
  for (const machine of MACHINES) {
    const [{ key }] = await sql`select cb.key_issue(${machine}, 'machine', null) as key`;
    mkdirSync(join(api!.install.keys, machine), { recursive: true });
    writeFileSync(join(api!.install.keys, machine, 'machine.key'), `${key}\n`);
  }
  await sql`delete from cb.events where id > ${last}`;
}

/** The machine whose key a call needs: CB_MACHINE, else the machine in the name it writes as. */
function machineOf(args: string[], env: Record<string, string>) {
  const as = args.indexOf('--as');
  const name = as >= 0 ? args[as + 1] : args[0] === 'iam' ? args[1] : env.CB_ACTOR;
  return (env.CB_MACHINE || name?.split('@')[1] || 'test').toLowerCase();
}

/** Runs cb and waits for it, as W1@test with no pane unless env says otherwise. */
export function runCb(args: string[], env: Record<string, string> = {}, input?: string) {
  const asked = { CB_ACTOR: 'W1@test', HERDR_PANE_ID: '', ...env };
  let r;
  if (api) {
    const machine = machineOf(args, asked);
    assert.ok(MACHINES.includes(machine), `no key for machine "${machine}": add it to MACHINES in test/cb-run.ts`);
    r = api.install.cbSync(args, { CB_BOARD_URL: api.url, CB_MACHINE: machine, CB_KEY_DIR: join(api.install.keys, machine), ...asked }, input, WAIT_MS);
  } else {
    r = spawnSync('node', ['cli/cb.ts', ...args], { encoding: 'utf8', input, timeout: WAIT_MS,
      env: { ...process.env, CB_DATABASE_URL: TEST_URL, ...asked } });
  }
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}
