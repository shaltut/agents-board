// #5612: for a cb run that must never reach this machine's live herdr: every herdr call fails as if herdr were not
// installed (cb then keeps the pane its env names). Other child programs are real.
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const missing = () => Object.assign(new Error('spawnSync herdr ENOENT (test: no herdr)'), { code: 'ENOENT' });
const realSync = cp.spawnSync, realAsync = cp.execFile;
cp.spawnSync = (command, args, opts) => command === 'herdr' ? { status: null, stdout: '', stderr: '', error: missing() } : realSync(command, args, opts);
cp.execFile = (command, args, opts, callback) => {
  if (command !== 'herdr') return realAsync(command, args, opts, callback);
  setTimeout(() => callback(missing(), '', ''), 0);
  return { kill() {} };
};
syncBuiltinESMExports();
