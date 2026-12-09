// #7507: a fake herdr for cb relay: the pane runs one agent of the kind CB_TEST_PANE_KIND. Answers only what cb relay asks before it starts a relay.
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const realSync = cp.spawnSync;
cp.spawnSync = (command, args, opts) => {
  if (command !== 'herdr') return realSync(command, args, opts);
  const ok = (value) => ({ status: 0, stdout: JSON.stringify(value), stderr: '' });
  if (args[0] === 'agent' && args[1] === 'list')
    return ok({ result: { agents: [{ name: 'synthetic', pane_id: process.env.HERDR_PANE_ID, agent: process.env.CB_TEST_PANE_KIND }] } });
  if (args[0] === 'pane' && args[1] === 'get') return ok({ result: { pane: { pane_id: args[2] } } });
  throw new Error('unexpected fake herdr call: ' + args.slice(0, 2).join(' '));
};
syncBuiltinESMExports();
