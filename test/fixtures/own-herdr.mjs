// #6651: a fake herdr for the relay launcher's pane check. CB_TEST_PANES holds the panes as JSON: [{ pane_id, agent, session,
// pids }]; pane list and pane process-info answer from it. Never invokes herdr; other child programs are real.
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const panes = () => JSON.parse(process.env.CB_TEST_PANES || '[]');
function answer(args) {
  const ok = (value) => ({ status: 0, stdout: JSON.stringify(value), stderr: '' });
  if (args[0] === 'pane' && args[1] === 'list')
    return ok({ result: { panes: panes().map((p) => ({ pane_id: p.pane_id, agent: p.agent, ...(p.session ? { agent_session: { value: p.session } } : {}) })) } });
  if (args[0] === 'pane' && args[1] === 'process-info') {
    const p = panes().find((x) => x.pane_id === args[3]);
    return p ? ok({ result: { process_info: { pane_id: p.pane_id, shell_pid: 1, foreground_processes: (p.pids ?? []).map((pid) => ({ pid })) } } })
      : { status: 1, stdout: '{"error":{"code":"pane_not_found"}}', stderr: '' };
  }
  return { status: 1, stdout: '', stderr: 'not in this test' };
}
const realSync = cp.spawnSync;
cp.spawnSync = (command, args, opts) => command === 'herdr' ? answer(args) : realSync(command, args, opts);
syncBuiltinESMExports();
