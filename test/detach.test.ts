// #5799: agy runs each run_command in a Windows job object that kills every process in it when the command ends, so a
// relay `cb relay` started there died with the tool call. cli/detach.ts starts it outside that job, or says it cannot,
// or says it could not check. Pure: no DB. Windows only (a job object); the POSIX path is Node's detached spawn.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { quoteWinArg, startDetached } from '../cli/detach.ts';

const win = process.platform === 'win32';
const dir = mkdtempSync(join(tmpdir(), 'cb-detach-'));
const started: number[] = [];
after(() => {
  for (const pid of started) try { process.kill(pid); } catch {}
  rmSync(dir, { recursive: true, force: true });
});
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function childEnv(file: string) {
  for (let i = 0; i < 40 && !existsSync(file); i++) await wait(100);
  return readFileSync(file, 'utf8');
}

type Job = 'agy' | 'breakaway' | 'silent';
/** Runs job-launch.mjs <mode> inside a kill-on-close job (agy: nothing may leave; breakaway: a child may ask to leave;
 *  silent: every child leaves, as a herdr pane's job), closes the job, and returns what the launcher wrote. */
function inJob(mode: 'plain' | 'outside', job: Job) {
  const out = join(dir, `${mode}-${job}.out`), envFile = join(dir, `${mode}-${job}.env`);
  const cmd = [process.execPath, resolve('test/fixtures/job-launch.mjs'), mode, out, envFile].map(quoteWinArg).join(' ');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', resolve('test/fixtures/in-job.ps1'),
    '-CommandLine', cmd, ...(job === 'breakaway' ? ['-Breakaway'] : job === 'silent' ? ['-Silent'] : [])],
    { encoding: 'utf8', timeout: 120_000, windowsHide: true });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.equal(r.stdout.trim(), '0', `launcher exit: ${r.stdout}\n${r.stderr}`);
  const res = JSON.parse(readFileSync(out, 'utf8'));
  if (res.pid) started.push(res.pid);
  return { ...res, envFile };
}

test('quoteWinArg: a CreateProcess command line that splits back into the same words', () => {
  assert.equal(quoteWinArg('C:\\Program Files\\nodejs\\node.exe'), '"C:\\Program Files\\nodejs\\node.exe"');
  assert.equal(quoteWinArg('plain'), 'plain');
  assert.equal(quoteWinArg(''), '""');
  assert.equal(quoteWinArg('a "b"'), '"a \\"b\\""');
  assert.equal(quoteWinArg('C:\\dir with space\\'), '"C:\\dir with space\\\\"');
  assert.equal(quoteWinArg('setTimeout(() => {}, 60000)'), '"setTimeout(() => {}, 60000)"');
});

test('the bug: a detached Node child started in a kill-on-close job dies when the job closes', { skip: !win }, async () => {
  const r = inJob('plain', 'breakaway');
  await wait(500);
  assert.equal(alive(r.pid), false, 'Node detached does not break away from the job (libuv never sets CREATE_BREAKAWAY_FROM_JOB)');
});

test('startDetached in a job every child leaves (a herdr pane): the plain start, no breakaway, the child outlives it', { skip: !win }, async () => {
  const r = inJob('outside', 'silent');
  assert.equal(r.how, 'plain', JSON.stringify(r));
  assert.equal(r.unchecked, undefined);
  await wait(500);
  assert.equal(alive(r.pid), true);
  assert.equal(await childEnv(r.envFile), 'undefined', 'CB_DETACH_COMMAND is not passed on to the child');
});

test('startDetached in a job that lets a child ask to leave: started outside it, outlives the job', { skip: !win }, async () => {
  const r = inJob('outside', 'breakaway');
  assert.equal(r.how, 'breakaway', JSON.stringify(r));
  await wait(500);
  assert.equal(alive(r.pid), true, 'started outside the job');
  assert.equal(await childEnv(r.envFile), 'undefined');
});

test('startDetached in a job like agy\'s (kill on close, nothing may leave): refused, nothing started to die with it', { skip: !win }, () => {
  const r = inJob('outside', 'agy');
  assert.equal(r.pid, undefined);
  assert.match(r.refused, /job/);
});

test('startDetached when PowerShell cannot run: the plain start, with the cause, never silent', { skip: !win }, async () => {
  const r = startDetached(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { ...process.env, PATH: dirname(process.execPath) });
  if (r.pid) started.push(r.pid);
  assert.ok(r.pid && r.pid > 0, JSON.stringify(r));
  assert.match(r.unchecked ?? '', /PowerShell/);
  assert.match(r.unchecked ?? '', /ENOENT/);
});

test('#5846: startDetached of a program that is not there: a failed start, not worded as a job refusal', { skip: !win }, () => {
  const r = startDetached(join(dir, 'no-such-program.exe'), [], process.env);
  assert.equal(r.pid, undefined, JSON.stringify(r));
  assert.equal(r.refused, undefined, 'not a job refusal');
  assert.equal(r.unchecked, undefined);
  assert.match(r.failed ?? '', /could not start it: CreateProcess error 2\b/);
});
