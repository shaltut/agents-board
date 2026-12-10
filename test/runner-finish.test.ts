// The runner's job_finish call against a fake board (no DB): which errors are a refusal and which are a retry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { finish, handBack, rootMatches, type Result } from '../cli/runner-job.ts';

const pgError = (code: string, message: string) => Object.assign(new Error(message), { name: 'PostgresError', code });
// a stand-in for the board: records each cb.job_finish call's arguments, answers from a script
function fakeBoard(script: (Error | boolean)[]) {
  const calls: unknown[][] = [];
  const board = async (fn: string, a: Record<string, unknown>) => {
    assert.equal(fn, 'job_finish');
    calls.push([a.id, a.runner, a.state, a.exit_code, a.summary, a.claim_no]);
    const next = script.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return { board, calls };
}
const R: Result = { state: 'failed', exit_code: 3, summary: '1 passed, 1 failed. Failing: breaks' };
const CLAIMED = 1;

test('a looks-like refusal is resent once with the summary withheld, the exit code kept', async () => {
  const { board, calls } = fakeBoard([pgError('P0001', 'the summary looks like an email; the board keeps no such text'), true]);
  assert.equal(await finish(board, 'pc', 7, CLAIMED, R, () => {}, 0), 'done');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], [7, 'pc', 'failed', 3, 'summary withheld: see cb job log 7', CLAIMED]);
});

test('a board that is busy or restarting is retried, not a refusal: summary and exit code kept', async () => {
  const { board, calls } = fakeBoard([pgError('53300', 'sorry, too many clients already'), pgError('57P01', 'terminating connection due to administrator command'), true]);
  assert.equal(await finish(board, 'pc', 7, CLAIMED, R, () => {}, 0), 'done');
  assert.equal(calls.length, 3);
  for (const c of calls) assert.deepEqual(c, [7, 'pc', 'failed', 3, R.summary, CLAIMED]);
});

test('an error the board will keep giving (function missing, no permission) is given up on, not retried forever', async () => {
  const { board, calls } = fakeBoard([pgError('42883', 'function cb.job_finish does not exist'), true]);
  const said: string[] = [];
  assert.equal(await finish(board, 'pc', 7, CLAIMED, R, (m) => said.push(m), 0), 'gave-up');
  assert.equal(calls.length, 1);
  assert.equal(said.length, 1);
});

test('a job that already ended on the board (cancelled just before) is gone, not given up', async () => {
  const { board, calls } = fakeBoard([false]);
  const said: string[] = [];
  assert.equal(await finish(board, 'pc', 7, CLAIMED, R, (m) => said.push(m), 0), 'gone');
  assert.equal(calls.length, 1);
  assert.deepEqual(said, []);
});

test('a network error is retried', async () => {
  const { board, calls } = fakeBoard([Object.assign(new Error('read ECONNRESET'), { name: 'Error' }), true]);
  assert.equal(await finish(board, 'pc', 7, CLAIMED, R, () => {}, 0), 'done');
  assert.equal(calls.length, 2);
});

test('a POSIX root matches on the program or, behind a shebang, the script', () => {
  assert.equal(rootMatches('node /x/pnpm i', 'pnpm'), true);
  assert.equal(rootMatches('/usr/bin/pnpm i', 'pnpm'), true);
  assert.equal(rootMatches('node x.js', 'pnpm'), false);
  assert.equal(rootMatches('less /x/pnpm', 'pnpm'), false);
});

// #6368: a job whose DB lane's port is taken goes back to the queue (job_requeue); anything but 'queued' ends it as an error as before
test('handBack: queued means the job is back in the queue; cap, gone, a refusal or an old board mean the caller ends it', async () => {
  const msg = 'DB lane 2 cannot start its test stack: host port 55442 is already in use';
  const R2: Result = { state: 'error', exit_code: null, summary: msg, requeue: { lane: 2, port: '55442' } };
  const run = async (answer: string | Error) => {
    const calls: [string, Record<string, unknown>][] = [];
    const said: string[] = [];
    const board = async (fn: string, a: Record<string, unknown>) => { calls.push([fn, a]); if (answer instanceof Error) throw answer; return answer; };
    return { back: await handBack(board, 'pc', 5, 1, R2, (m) => said.push(m)), calls, said };
  };
  const q = await run('queued');
  assert.equal(q.back, true);
  assert.deepEqual(q.calls, [['job_requeue', { id: 5, runner: 'pc', reason: msg, claim_no: 1 }]]);
  assert.match(q.said.join('\n'), /job #5.*back in the queue/);
  for (const a of ['cap', 'gone']) assert.equal((await run(a)).back, false, a);
  const cap = await run('cap');
  assert.match(cap.said.join('\n'), /handed back 3 times|cap/);
  const refused = await run(pgError('P0001', 'the reason looks like an email; the board keeps no such text'));
  assert.equal(refused.back, false);
  const old = await run(Object.assign(new Error('function cb.job_requeue does not exist'), { name: 'PostgresError', code: '42883' }));
  assert.equal(old.back, false);
  assert.match(old.said.join('\n'), /job_requeue/);
});

// #6745: a job handed back because Docker is down waits in the queue with a reason that says so, and no lane is set aside
test('handBack: a Docker hand-back tells the board why the job waits and sets no lane aside', async () => {
  const R3: Result = { state: 'error', exit_code: null, summary: 'error: Docker is not running on the runner machine. Start Docker there, then run the job again', requeue: { docker: true } };
  const calls: [string, Record<string, unknown>][] = [];
  const said: string[] = [];
  const board = async (fn: string, a: Record<string, unknown>) => { calls.push([fn, a]); return 'queued'; };
  assert.equal(await handBack(board, 'pc', 9, 1, R3, (m) => said.push(m)), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]![0], 'job_requeue');
  assert.equal(calls[0]![1].claim_no, 1);
  assert.match(String(calls[0]![1].reason), /Docker was not running on the runner machine.*waits in the queue/);
  assert.match(said.join('\n'), /job #9.*back in the queue/);
  assert.doesNotMatch(said.join('\n'), /lane/);
});
