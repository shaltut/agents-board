// #5799: `cb relay` run by a seat whose tool runs each command in a kill-on-close Windows job (agy's run_command). Before,
// the relay died when the command ended and the seat had no relay. Now it outlives the job, or, in a job that does not
// let a process leave, nothing starts and cb relay says what to run from outside. Windows only; fake herdr, no live one.
import { freshDb, TEST_URL } from './helpers.ts';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bridgeFiles, seatKey, seatLockHolder } from '../cli/bridge.ts';
import { quoteWinArg } from '../cli/detach.ts';

const win = process.platform === 'win32';
const dir = mkdtempSync(join(tmpdir(), 'cb-relay-job-'));
const panes: string[] = [];
let sql: Awaited<ReturnType<typeof freshDb>> | undefined;
after(async () => {
  for (const pane of panes) {
    const key = seatKey('testbox', pane), lock = join(tmpdir(), `cb-relay-${key}.pid`);
    const pid = seatLockHolder(lock);
    if (pid) try { process.kill(pid); } catch {}
    await new Promise((r) => setTimeout(r, 300));
    for (const ext of ['pid', 'log', 'held', 'refused', 'receipt', 'restart']) rmSync(join(tmpdir(), `cb-relay-${key}.${ext}`), { force: true });
    rmSync(bridgeFiles(key).info, { force: true });
  }
  rmSync(dir, { recursive: true, force: true });
  await sql?.end();
});
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** cb relay --agent pi for pane, run inside a kill-on-close job that closes when cb returns. */
function cbRelayInJob(pane: string, breakaway: boolean) {
  const mode = join(dir, 'mode'), calls = join(dir, 'calls'), out = join(dir, `${pane}.out`);
  writeFileSync(mode, 'ok');
  // the job's command: cmd runs cb and keeps its stderr in a file (the job's process has no console of its own)
  const cbLine = [process.execPath, resolve('cli/cb.ts'), 'relay', '--agent', 'pi'].map(quoteWinArg).join(' ');
  const env = { ...process.env, CB_DATABASE_URL: TEST_URL, CB_BOARD_URL: '', CB_MACHINE: 'testbox', HERDR_PANE_ID: pane, CB_AGENT: 'pi',
    CB_ACTOR: '', CLAUDE_CODE_MESSAGING_SOCKET: '', CLAUDE_CODE_MESSAGING_TOKEN: '', CB_TEST_PI_MODE: mode, CB_TEST_PI_CALLS: calls,
    NODE_OPTIONS: `--import ${pathToFileURL(resolve('test/fixtures/pi-herdr.mjs')).href}` };
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', resolve('test/fixtures/in-job.ps1'),
    '-CommandLine', `cmd.exe /d /s /c "${cbLine} > ${quoteWinArg(`${out}.stdout`)} 2> ${quoteWinArg(out)}"`, ...(breakaway ? ['-Breakaway'] : [])],
    { encoding: 'utf8', timeout: 180_000, windowsHide: true, env });
  let err = '', stdout = ''; try { err = readFileSync(out, 'utf8'); } catch {} try { stdout = readFileSync(`${out}.stdout`, 'utf8'); } catch {}
  return { code: Number(r.stdout.trim()), err, stdout, raw: `${r.stdout}\n${r.stderr}` };
}

test('#5799: cb relay in a job that lets a process leave: the relay outlives the command', { skip: !win, timeout: 180_000 }, async () => {
  sql = await freshDb();
  const pane = `job-ok-${process.pid}`; panes.push(pane);
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.iam('testbox', ${pane}, 'W1@testbox', 'demo', 'builder', null, null, null, 'pi')`;
  const r = cbRelayInJob(pane, true);
  assert.equal(r.code, 0, `${r.err}\n${r.raw}`);
  const lock = join(tmpdir(), `cb-relay-${seatKey('testbox', pane)}.pid`);
  let held = 0;
  for (let i = 0; i < 60 && !held; i++) { await wait(500); held = seatLockHolder(lock); }
  assert.ok(held > 0, 'a relay holds the seat after the job closed');
  await wait(3000);
  assert.equal(seatLockHolder(lock), held, 'and is still alive');
});

test('#5799: cb relay in a kill-on-close job that does not let a process leave: refused, with the command to run outside', { skip: !win, timeout: 180_000 }, async () => {
  sql ??= await freshDb();
  const pane = `job-no-${process.pid}`; panes.push(pane);
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.iam('testbox', ${pane}, 'W2@testbox', 'demo', 'builder', null, null, null, 'pi')`;
  const r = cbRelayInJob(pane, false);
  assert.equal(r.code, 1, `${r.err}\n${r.raw}`);
  assert.match(r.err, /relay was not started/);
  assert.match(r.err, new RegExp(`relay\\.ts" --pane "${pane}" --agent pi`));
  assert.doesNotMatch(r.err, /relay on/);
  await wait(1500);
  assert.equal(seatLockHolder(join(tmpdir(), `cb-relay-${seatKey('testbox', pane)}.pid`)), 0, 'no relay that will die with the command');
});

test('#6856: cb relay in a job that lets nothing leave, for a seat whose relay already runs: exit 0, the same relay, no refusal', { skip: !win, timeout: 180_000 }, async () => {
  sql ??= await freshDb();
  const pane = `job-live-${process.pid}`; panes.push(pane);
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.iam('testbox', ${pane}, 'W4@testbox', 'demo', 'builder', null, null, null, 'pi')`;
  assert.equal(cbRelayInJob(pane, true).code, 0, 'the first relay starts outside its job');
  const lock = join(tmpdir(), `cb-relay-${seatKey('testbox', pane)}.pid`);
  let held = 0;
  for (let i = 0; i < 60 && !held; i++) { await wait(500); held = seatLockHolder(lock); }
  assert.ok(held > 0, 'a relay holds the seat');
  const r = cbRelayInJob(pane, false); // a job that lets nothing leave would refuse a start; there is nothing to start
  assert.equal(r.code, 0, `${r.err}\n${r.raw}`);
  assert.doesNotMatch(r.err, /relay was not started/);
  assert.match(r.stdout, new RegExp(`relay already running \\(pid ${held}, live\\)`), 'cb relay names the running relay');
  assert.equal(seatLockHolder(lock), held, 'the running relay is the one that holds the seat');
});

test('#5799: cb relay where PowerShell cannot answer: the relay starts, and cb says it could not check, with the outside command', { skip: !win, timeout: 180_000 }, async () => {
  sql ??= await freshDb();
  const pane = `job-unchecked-${process.pid}`; panes.push(pane);
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.iam('testbox', ${pane}, 'W3@testbox', 'demo', 'builder', null, null, null, 'pi')`;
  const mode = join(dir, 'mode'), calls = join(dir, 'calls');
  writeFileSync(mode, 'ok');
  // PATH holds only node's folder: powershell.exe is not found
  const r = spawnSync(process.execPath, [resolve('cli/cb.ts'), 'relay', '--agent', 'pi'], { encoding: 'utf8', timeout: 120_000, windowsHide: true,
    env: { ...process.env, PATH: dirname(process.execPath), CB_DATABASE_URL: TEST_URL, CB_BOARD_URL: '', CB_MACHINE: 'testbox', HERDR_PANE_ID: pane,
      CB_AGENT: 'pi', CB_ACTOR: '', CLAUDE_CODE_MESSAGING_SOCKET: '', CLAUDE_CODE_MESSAGING_TOKEN: '', CB_TEST_PI_MODE: mode, CB_TEST_PI_CALLS: calls,
      NODE_OPTIONS: `--import ${pathToFileURL(resolve('test/fixtures/pi-herdr.mjs')).href}` } });
  assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /relay started, but cb could not check/);
  assert.match(r.stderr, /PowerShell could not run: ENOENT/);
  assert.match(r.stderr, new RegExp(`relay\\.ts" --pane "${pane}" --agent pi`));
  const key = seatKey('testbox', pane);
  let held = 0;
  for (let i = 0; i < 60 && !held; i++) { await wait(500); held = seatLockHolder(join(tmpdir(), `cb-relay-${key}.pid`)); }
  assert.ok(held > 0, 'the relay runs');
  assert.match(readFileSync(join(tmpdir(), `cb-relay-${key}.log`), 'utf8'), /start unchecked: PowerShell could not run: ENOENT/);
});

test("#5846: a relay that refuses its agent, started inside a job like agy's: the board cannot be told, and its log says so", { skip: !win, timeout: 180_000 }, async () => {
  const pane = `job-refused-${process.pid}`; panes.push(pane);
  const out = join(dir, `${pane}.out`);
  // codex with CB_MCP_GATE_OK empty: the relay refuses it (relay-refusal.test.ts) and starts a child to tell the board
  const line = [process.execPath, resolve('cli/relay.ts'), '--pane', pane, '--agent', 'codex'].map(quoteWinArg).join(' ');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', resolve('test/fixtures/in-job.ps1'),
    '-CommandLine', `cmd.exe /d /s /c "${line} 2> ${quoteWinArg(out)}"`], { encoding: 'utf8', timeout: 180_000, windowsHide: true,
    env: { ...process.env, CB_DATABASE_URL: TEST_URL, CB_BOARD_URL: '', CB_MACHINE: 'testbox', CB_MCP_GATE_OK: '', CB_AGENT: '',
      CLAUDE_CODE_MESSAGING_SOCKET: '', CLAUDE_CODE_MESSAGING_TOKEN: '', CLAUDE_CODE_SESSION_ID: '' } });
  assert.equal(r.stdout.trim(), '1', `relay exit: ${r.stdout} ${r.stderr}`);
  const log = readFileSync(join(tmpdir(), `cb-relay-${seatKey('testbox', pane)}.log`), 'utf8');
  assert.match(log, /not started: the MCP check for codex/);
  assert.match(log, /the board was not told: .*job/);
});
