// The runner's job_finish call against a fake board (no DB): which errors are a refusal and which are a retry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { finish, rootMatches, type Result } from '../cli/runner-job.ts';

const pgError = (code: string, message: string) => Object.assign(new Error(message), { name: 'PostgresError', code });
// a stand-in for the board: records each cb.job_finish call's arguments, answers from a script
function fakeBoard(script: (Error | boolean)[]) {
  const calls: unknown[][] = [];
  const board = async (fn: string, a: Record<string, unknown>) => {
    assert.equal(fn, 'job_finish');
    calls.push([a.id, a.runner, a.state, a.exit_code, a.summary]);
    const next = script.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return { board, calls };
}
const R: Result = { state: 'failed', exit_code: 3, summary: '1 passed, 1 failed. Failing: breaks' };

test('a looks-like refusal is resent once with the summary withheld, the exit code kept', async () => {
  const { board, calls } = fakeBoard([pgError('P0001', 'the summary looks like an email; the board keeps no such text'), true]);
  assert.equal(await finish(board, 'pc', 7, R, () => {}, 0), 'done');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], [7, 'pc', 'failed', 3, 'summary withheld: see cb job log 7']);
});

test('a board that is busy or restarting is retried, not a refusal: summary and exit code kept', async () => {
  const { board, calls } = fakeBoard([pgError('53300', 'sorry, too many clients already'), pgError('57P01', 'terminating connection due to administrator command'), true]);
  assert.equal(await finish(board, 'pc', 7, R, () => {}, 0), 'done');
  assert.equal(calls.length, 3);
  for (const c of calls) assert.deepEqual(c, [7, 'pc', 'failed', 3, R.summary]);
});

test('an error the board will keep giving (function missing, no permission) is given up on, not retried forever', async () => {
  const { board, calls } = fakeBoard([pgError('42883', 'function cb.job_finish does not exist'), true]);
  const said: string[] = [];
  assert.equal(await finish(board, 'pc', 7, R, (m) => said.push(m), 0), 'gave-up');
  assert.equal(calls.length, 1);
  assert.equal(said.length, 1);
});

test('a job that already ended on the board (cancelled just before) is gone, not given up', async () => {
  const { board, calls } = fakeBoard([false]);
  const said: string[] = [];
  assert.equal(await finish(board, 'pc', 7, R, (m) => said.push(m), 0), 'gone');
  assert.equal(calls.length, 1);
  assert.deepEqual(said, []);
});

test('a network error is retried', async () => {
  const { board, calls } = fakeBoard([Object.assign(new Error('read ECONNRESET'), { name: 'Error' }), true]);
  assert.equal(await finish(board, 'pc', 7, R, () => {}, 0), 'done');
  assert.equal(calls.length, 2);
});

test('a POSIX root matches on the program or, behind a shebang, the script', () => {
  assert.equal(rootMatches('node /x/pnpm i', 'pnpm'), true);
  assert.equal(rootMatches('/usr/bin/pnpm i', 'pnpm'), true);
  assert.equal(rootMatches('node x.js', 'pnpm'), false);
  assert.equal(rootMatches('less /x/pnpm', 'pnpm'), false);
});

// #6430: a job the runner did not run because its branch moved on ends through job_supersede, with the reason; the same retry rules
test('a superseded job ends through job_supersede with its reason, and a looks-like refusal withholds it as for job_finish', async () => {
  const seen: [string, Record<string, unknown>][] = [];
  const script: (Error | boolean)[] = [pgError('P0001', 'the reason looks like an email; the board keeps no such text'), true];
  const board = async (fn: string, a: Record<string, unknown>) => { seen.push([fn, a]); const n = script.shift(); if (n instanceof Error) throw n; return n; };
  const sup: Result = { state: 'error', exit_code: null, summary: 'superseded: branch feat is now at abc1234', superseded: true };
  assert.equal(await finish(board, 'pc', 9, sup, () => {}, 0), 'done');
  assert.deepEqual(seen.map(([fn]) => fn), ['job_supersede', 'job_supersede']);
  assert.deepEqual(seen[0]![1], { id: 9, runner: 'pc', reason: 'superseded: branch feat is now at abc1234' });
  assert.equal(seen[1]![1].reason, 'summary withheld: see cb job log 9');
});
