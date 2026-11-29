// #4934 (#3222 S3 done-when): how a CLI suite runs cb. By default it is this checkout's cb on the test database. With
// CB_TEST_TRANSPORT=api it is a copy of the code (fixtures/hook-install.ts) that has a board address and a machine key,
// against the board's server on a thread of this process (fixtures/board-thread.ts). The copy's own database address
// leads nowhere and the run's CB_DATABASE_URL is not handed to it, so a cb that went to a database instead fails: a
// command that passes in API mode went over the API. A runner job takes no environment, so test/<suite>-api-mode.test.ts
// sets the switch and imports the suite. A suite takes freshDb and runCb from here.
import { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { freshDb as wipe, TEST_URL } from './helpers.ts';
import { hookInstall, SYNTHETIC_KEY } from './fixtures/hook-install.ts';

export const API = process.env.CB_TEST_TRANSPORT === 'api';
const WAIT_MS = 120_000;

/** The options of a test about something only a database connection has. The reason shows beside the skip. */
export const dbOnly = (why: string) => ({ skip: API ? `database only: ${why}` : false });

/** A key opens one machine, so API mode holds one for each machine the suites write as. */
const MACHINES = ['test', 'mac', 'macbook', 'pc', 'vps', 'shaltoot', 'testbox', 'm', 'x'];
/** Nothing listens on port 1 of this machine. */
const NOBODY = 'http://127.0.0.1:1';

/** A key file as cb key install writes it: the key, then the only board it is sent to (#4929). */
function writeKeyFile(dir: string, key: string, board: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'machine.key'), `${key}\n${new URL(board).origin}\n`);
}

async function overApi() {
  process.env.CB_API_RATE = '100000'; // a suite is one busy key, not a seat
  const board = new Worker(new URL('./fixtures/board-thread.ts', import.meta.url));
  const port = await new Promise<number>((ok, no) => { board.once('message', ok); board.once('error', no); });
  const install = await hookInstall(after);
  const url = `http://127.0.0.1:${port}`;
  // a call before the first wipe still needs a key file to read; these two open nothing
  for (const machine of MACHINES) writeKeyFile(join(install.keys, machine), SYNTHETIC_KEY, url);
  writeKeyFile(join(install.keys, 'refused'), SYNTHETIC_KEY, NOBODY);
  after(async () => {
    await board.terminate();
    assert.equal(install.fallbacks(), 0, 'a cb in API mode went to a database');
  });
  return { install, url };
}
const api = API ? await overApi() : null;

/** A board that refuses, in this run's kind. */
export const REFUSED: Record<string, string> = api ? { CB_BOARD_URL: NOBODY, CB_KEY_DIR: join(api.install.keys, 'refused') }
  : { CB_DATABASE_URL: 'postgres://cb@127.0.0.1:1/claude_board_test_refused' };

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
    writeKeyFile(join(api!.install.keys, machine), key, api!.url);
  }
  await sql`delete from cb.events where id > ${last}`;
}

/** The machine in the name a call writes as (--as, cb iam's, else the one given), else the pane's. A worker key writes
 *  only as a name of its machine, so a suite that pins CB_MACHINE takes it from here. */
export function machineFor(args: string[], name: string | undefined, pane: string) {
  const as = args.indexOf('--as');
  const writes = as >= 0 ? args[as + 1] : args[0] === 'iam' ? args[1] : name;
  return (writes?.split('@')[1] || pane).toLowerCase();
}

/** What a call's cb gets: W1@test with no pane unless env says otherwise, and in API mode the board and the key of
 *  its machine (CB_MACHINE, else machineFor). */
function envOf(args: string[], env: Record<string, string>) {
  const asked = { CB_ACTOR: 'W1@test', HERDR_PANE_ID: '', ...env };
  if (!api) return { ...process.env, CB_DATABASE_URL: TEST_URL, ...asked };
  // it would send cb to a database: the test would pass without the API
  assert.ok(!env.CB_DATABASE_URL, 'a database address in API mode: mark the test dbOnly, or use REFUSED');
  const machine = env.CB_MACHINE?.toLowerCase() || machineFor(args, asked.CB_ACTOR, 'test');
  assert.ok(MACHINES.includes(machine), `no key for machine "${machine}": add it to MACHINES in test/cb-run.ts`);
  return { CB_BOARD_URL: api.url, CB_MACHINE: machine, CB_KEY_DIR: join(api.install.keys, machine), ...asked };
}

const answered = (code: number | null, out: string, err: string) => ({ code, out: out.trim(), err: err.trim() });

/** Runs cb and waits for it. */
export function runCb(args: string[], env: Record<string, string> = {}, input?: string) {
  const r = api ? api.install.cbSync(args, envOf(args, env) as Record<string, string>, input, WAIT_MS)
    : spawnSync('node', ['cli/cb.ts', ...args], { encoding: 'utf8', input, timeout: WAIT_MS, env: envOf(args, env) });
  return answered(r.status, r.stdout, r.stderr);
}

/** The same without stopping this thread, for a test that has to act while cb runs. */
export async function runCbAsync(args: string[], env: Record<string, string> = {}) {
  if (api) {
    const r = await api.install.cb(args, envOf(args, env) as Record<string, string>);
    return answered(r.status, r.out, r.err);
  }
  return new Promise<ReturnType<typeof answered>>((ok) => {
    const c = spawn('node', ['cli/cb.ts', ...args], { env: envOf(args, env), timeout: WAIT_MS });
    let out = '', err = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    c.on('close', (code) => ok(answered(code, out, err)));
  });
}
