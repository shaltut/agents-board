// #5158: the relay's herdr only; never invokes herdr or Pi. Submissions without --wait appear successful, while a
// waited submission reports the configured activity result. Other child programs (git for code identity) are real.
import cp from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

function answer(args) {
  const success = (value) => ({ status: 0, stdout: JSON.stringify(value), stderr: '' });
  const name = 'synthetic-pi';
  if (args[0] === 'agent' && args[1] === 'list')
    return success({ result: { agents: [{ name, pane_id: process.env.HERDR_PANE_ID, agent: 'pi' }] } });
  if (args[0] === 'agent' && args[1] === 'get') return success({ result: { agent: { agent_status: 'idle' } } });
  // cb relay's herePane (#5612): the pane is where it was
  if (args[0] === 'pane' && args[1] === 'get') return success({ result: { pane: { pane_id: args[2] } } });
  if (args[0] === 'agent' && args[1] === 'prompt' && args[2] === name) {
    appendFileSync(process.env.CB_TEST_PI_CALLS, JSON.stringify(args) + '\n');
    const mode = readFileSync(process.env.CB_TEST_PI_MODE, 'utf8').trim();
    if (mode === 'process-timeout' || mode === 'process-timeout-exit') return { status: null, stdout: '', stderr: '',
      error: Object.assign(new Error('Command failed: herdr agent prompt ' + args[3]),
        { killed: true, code: mode === 'process-timeout-exit' ? 1 : null, signal: 'SIGTERM' }) };
    if (args.includes('--wait') && mode !== 'ok')
      return { status: 1, stdout: '', stderr: JSON.stringify({ error: { code: mode === 'stalled' ? 'agent_prompt_stalled' : 'timeout' } }) };
    return success({});
  }
  throw new Error('unexpected fake herdr call: ' + args.slice(0, 2).join(' '));
}
const delay = (args) => args[1] === 'prompt' ? Number(process.env.CB_TEST_PI_DELAY_MS || 0) : 0;
const realSync = cp.spawnSync, realAsync = cp.execFile;
cp.spawnSync = (command, args, opts) => {
  if (command !== 'herdr') return realSync(command, args, opts);
  const result = answer(args);
  if (delay(args)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay(args));
  return result;
};
cp.execFile = (command, args, opts, callback) => {
  if (command !== 'herdr') return realAsync(command, args, opts, callback);
  const result = answer(args);
  setTimeout(() => callback(result.error ?? (result.status ? Object.assign(new Error('fake herdr exit'), { code: result.status, killed: false }) : null),
    result.stdout, result.stderr), delay(args));
  return { kill() {} };
};
syncBuiltinESMExports();
