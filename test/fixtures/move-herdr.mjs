// #5612: a fake herdr for a seat whose pane herdr moves. The seat's agent (pi, named synthetic-mv) is in the pane named
// by the file CB_TEST_PANE_FILE (empty: no such agent). As real herdr 0.9.5: pane get of a pane the seat moved away from
// (listed in CB_TEST_FORMER_FILE) still answers, with the pane's new id, until a herdr restart (CB_TEST_RESTARTED_FILE
// exists); then, and for any pane herdr never had, it is pane_not_found. Prompts are appended to
// CB_TEST_CALLS. Never invokes herdr; other child programs (git for code identity) are real.
import cp from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const NAME = 'synthetic-mv';
const text = (f) => { try { return readFileSync(f, 'utf8').trim(); } catch { return ''; } };
const here = () => text(process.env.CB_TEST_PANE_FILE);
const former = () => text(process.env.CB_TEST_FORMER_FILE).split(/\s+/).filter(Boolean);
const restarted = () => existsSync(process.env.CB_TEST_RESTARTED_FILE ?? '');
function answer(args) {
  const ok = (value) => ({ status: 0, stdout: JSON.stringify(value), stderr: '' });
  const pane = here();
  if (args[0] === 'agent' && args[1] === 'list') return ok({ result: { agents: pane ? [{ name: NAME, pane_id: pane, agent: 'pi', cwd: 'C:/synthetic' }] : [] } });
  if (args[0] === 'agent' && args[1] === 'get') return pane && args[2] === NAME ? ok({ result: { agent: { agent_status: 'idle', pane_id: pane } } })
    : { status: 1, stdout: '', stderr: '{"error":{"code":"agent_not_found"}}' };
  if (args[0] === 'agent' && args[1] === 'prompt' && args[2] === NAME) { appendFileSync(process.env.CB_TEST_CALLS, JSON.stringify(args) + '\n'); return ok({}); }
  if (args[0] === 'pane' && args[1] === 'get') return pane && (args[2] === pane || (!restarted() && former().includes(args[2]))) ? ok({ result: { pane: { pane_id: pane } } })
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
