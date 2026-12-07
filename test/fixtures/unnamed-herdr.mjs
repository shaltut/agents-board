// #6177: a fake herdr for a codex typed by hand in a seat's pane: herdr lists the agent with no name. The agent is in the
// pane named by the file CB_TEST_PANE_FILE. `agent rename <pane or name> <name>` gives it a name (kept in
// CB_TEST_NAME_FILE) as real herdr 0.9.x does; `agent get` and `agent prompt` answer a pane id or the live name, and any
// other name (the stale one an earlier relay kept) is agent_not_found. Prompts and renames are appended to CB_TEST_CALLS.
// Never invokes herdr; other child programs (git for code identity) are real.
import cp from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const text = (f) => { try { return readFileSync(f, 'utf8').trim(); } catch { return ''; } };
const pane = () => text(process.env.CB_TEST_PANE_FILE);
const name = () => text(process.env.CB_TEST_NAME_FILE);
const mine = (target) => pane() && (target === pane() || (name() && target === name()));
const agent = () => ({ agent: 'codex', agent_status: 'working', pane_id: pane(), cwd: 'C:/synthetic', ...(name() ? { name: name() } : {}) });
function answer(args) {
  const ok = (value) => ({ status: 0, stdout: JSON.stringify(value), stderr: '' });
  const missing = { status: 1, stdout: '', stderr: '{"error":{"code":"agent_not_found"}}' };
  if (args[0] === 'agent' && args[1] === 'list') return ok({ result: { agents: pane() ? [agent()] : [] } });
  if (args[0] === 'agent' && args[1] === 'get') return mine(args[2]) ? ok({ result: { agent: agent() } }) : missing;
  if (args[0] === 'agent' && args[1] === 'rename') {
    appendFileSync(process.env.CB_TEST_CALLS, JSON.stringify(args) + '\n');
    if (!mine(args[2]) || !args[3]) return missing;
    writeFileSync(process.env.CB_TEST_NAME_FILE, args[3]);
    return ok({ result: { agent: agent() } });
  }
  if (args[0] === 'agent' && args[1] === 'prompt') {
    if (!mine(args[2])) return missing;
    appendFileSync(process.env.CB_TEST_CALLS, JSON.stringify(args) + '\n');
    return ok({});
  }
  if (args[0] === 'pane' && args[1] === 'get') return args[2] === pane() ? ok({ result: { pane: { pane_id: pane() } } })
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
