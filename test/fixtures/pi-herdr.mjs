// #5158: the relay's herdr only; never invokes herdr or Pi. Submissions without --wait appear successful, while a
// waited submission reports the configured activity result. Other child programs (git for code identity) are real.
import cp from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const real = cp.spawnSync;
cp.spawnSync = (command, args, opts) => {
  if (command !== 'herdr') return real(command, args, opts);
  const success = (value) => ({ status: 0, stdout: JSON.stringify(value), stderr: '' });
  const name = 'synthetic-pi';
  if (args[0] === 'agent' && args[1] === 'list')
    return success({ result: { agents: [{ name, pane_id: process.env.HERDR_PANE_ID, agent: 'pi' }] } });
  if (args[0] === 'agent' && args[1] === 'get') return success({ result: { agent: { agent_status: 'idle' } } });
  if (args[0] === 'agent' && args[1] === 'prompt' && args[2] === name) {
    appendFileSync(process.env.CB_TEST_PI_CALLS, JSON.stringify(args) + '\n');
    const mode = readFileSync(process.env.CB_TEST_PI_MODE, 'utf8').trim();
    if (args.includes('--wait') && mode !== 'ok')
      return { status: 1, stdout: '', stderr: JSON.stringify({ error: { code: mode === 'stalled' ? 'agent_prompt_stalled' : 'timeout' } }) };
    return success({});
  }
  throw new Error('unexpected fake herdr call: ' + args.slice(0, 2).join(' '));
};
syncBuiltinESMExports();
