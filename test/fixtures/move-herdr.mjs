// #5612: a fake herdr for a seat whose pane herdr moves. The seat's agent (pi, named synthetic-mv) is in the pane named
// by the file CB_TEST_PANE_FILE (empty: no such agent); pane get knows only that pane. Prompts are appended to
// CB_TEST_CALLS. Never invokes herdr; other child programs (git for code identity) are real.
import cp from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const NAME = 'synthetic-mv';
const here = () => { try { return readFileSync(process.env.CB_TEST_PANE_FILE, 'utf8').trim(); } catch { return ''; } };
function answer(args) {
  const ok = (value) => ({ status: 0, stdout: JSON.stringify(value), stderr: '' });
  const pane = here();
  if (args[0] === 'agent' && args[1] === 'list') return ok({ result: { agents: pane ? [{ name: NAME, pane_id: pane, agent: 'pi', cwd: 'C:/synthetic' }] : [] } });
  if (args[0] === 'agent' && args[1] === 'get') return pane && args[2] === NAME ? ok({ result: { agent: { agent_status: 'idle', pane_id: pane } } })
    : { status: 1, stdout: '', stderr: '{"error":{"code":"agent_not_found"}}' };
  if (args[0] === 'agent' && args[1] === 'prompt' && args[2] === NAME) { appendFileSync(process.env.CB_TEST_CALLS, JSON.stringify(args) + '\n'); return ok({}); }
  if (args[0] === 'pane' && args[1] === 'get') return args[2] === pane ? ok({ result: { pane: { pane_id: pane } } })
    : { status: 1, stdout: `{"error":{"code":"pane_not_found","message":"pane ${args[2]} not found"}}`, stderr: '' };
  if (args[0] === 'pane' && args[1] === 'read') return { status: 1, stdout: '', stderr: 'not in this test' };
  throw new Error('unexpected fake herdr call: ' + args.slice(0, 2).join(' '));
}
const realSync = cp.spawnSync, realAsync = cp.execFile;
cp.spawnSync = (command, args, opts) => command === 'herdr' ? answer(args) : realSync(command, args, opts);
cp.execFile = (command, args, opts, callback) => {
  if (command !== 'herdr') return realAsync(command, args, opts, callback);
  const r = answer(args);
  setTimeout(() => callback(r.status ? Object.assign(new Error('fake herdr exit'), { code: r.status, killed: false }) : null, r.stdout, r.stderr), 0);
  return { kill() {} };
};
syncBuiltinESMExports();
