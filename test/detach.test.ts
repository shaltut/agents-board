// #5799: agy runs each run_command in a Windows job object that kills every process in it when the command ends, so a
// relay `cb relay` started there died with the tool call. cli/detach.ts starts it outside that job, or says it cannot.
// Pure: no DB. Windows only (a job object); the POSIX path is Node's detached spawn, unchanged.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { quoteWinArg } from '../cli/detach.ts';

const win = process.platform === 'win32';
const dir = mkdtempSync(join(tmpdir(), 'cb-detach-'));
const started: number[] = [];
after(() => {
  for (const pid of started) try { process.kill(pid); } catch {}
  rmSync(dir, { recursive: true, force: true });
});
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Runs job-launch.mjs <mode> inside a kill-on-close job, closes the job, and returns what the launcher wrote. */
function inJob(mode: 'plain' | 'outside', breakaway: boolean) {
  const pidFile = join(dir, `${mode}-${breakaway}.out`);
  const cmd = [process.execPath, resolve('test/fixtures/job-launch.mjs'), mode, pidFile].map(quoteWinArg).join(' ');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', resolve('test/fixtures/in-job.ps1'),
    '-CommandLine', cmd, ...(breakaway ? ['-Breakaway'] : [])], { encoding: 'utf8', timeout: 120_000, windowsHide: true });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.equal(r.stdout.trim(), '0', `launcher exit: ${r.stdout}\n${r.stderr}`);
  return readFileSync(pidFile, 'utf8');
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
  const pid = Number(inJob('plain', true));
  started.push(pid);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(alive(pid), false, 'Node detached does not break away from the job (libuv never sets CREATE_BREAKAWAY_FROM_JOB)');
});

test('startDetached: a job that lets processes break away: the child outlives the job', { skip: !win }, async () => {
  const r = JSON.parse(inJob('outside', true));
  assert.ok(r.pid > 0, JSON.stringify(r));
  started.push(r.pid);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(alive(r.pid), true, 'started outside the job');
});

test('startDetached: a kill-on-close job that forbids breaking away: refused, nothing started to die with it', { skip: !win }, () => {
  const r = JSON.parse(inJob('outside', false));
  assert.equal(r.pid, undefined);
  assert.match(r.refused, /job/);
});
