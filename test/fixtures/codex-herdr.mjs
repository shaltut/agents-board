// #6667: the relay's herdr for a Codex seat; never invokes herdr or Codex. `agent prompt` fails as Linux does when its
// text argument is over 128 KB (MAX_ARG_STRLEN: spawn E2BIG), and always while the mode file says e2big. Every prompt
// attempt is written to CB_TEST_CODEX_CALLS. Other child programs (git for code identity) are real.
import cp from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const NAME = 'synthetic-codex';
function answer(args) {
  const success = (value) => ({ status: 0, stdout: JSON.stringify(value), stderr: '' });
  if (args[0] === 'agent' && args[1] === 'list')
    return success({ result: { agents: [{ name: NAME, pane_id: process.env.HERDR_PANE_ID, agent: 'codex' }] } });
  if (args[0] === 'agent' && args[1] === 'get') return success({ result: { agent: { agent_status: 'idle' } } });
  if (args[0] === 'pane' && args[1] === 'get') return success({ result: { pane: { pane_id: args[2] } } });
  if (args[0] === 'agent' && args[1] === 'prompt' && args[2] === NAME) {
    const text = args[3], mode = readFileSync(process.env.CB_TEST_CODEX_MODE, 'utf8').trim();
    const big = mode === 'e2big' || Buffer.byteLength(text, 'utf8') > 128 * 1024;
    appendFileSync(process.env.CB_TEST_CODEX_CALLS, JSON.stringify({ ok: !big, bytes: Buffer.byteLength(text, 'utf8'), text }) + '\n');
    if (big) return { status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawnSync herdr E2BIG'), { code: 'E2BIG' }) };
    return success({});
  }
  return { status: 1, stdout: '', stderr: 'not in the fake herdr' };
}
const realSync = cp.spawnSync;
cp.spawnSync = (command, args, opts) => (command === 'herdr' ? answer(args) : realSync(command, args, opts));
syncBuiltinESMExports();
