// #5799: what `cb relay` does inside a seat tool's job: start a long-lived child and return. argv: <mode> <pidfile>.
// mode plain: Node's detached spawn (the relay launcher before #5799); outside: cli/detach.ts. The child only sleeps.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { startDetached } from '../../cli/detach.ts';

const [mode, pidFile] = process.argv.slice(2);
const args = ['-e', 'setTimeout(() => {}, 60000)'];
if (mode === 'plain') {
  const c = spawn(process.execPath, args, { detached: true, stdio: 'ignore', windowsHide: true });
  c.unref();
  writeFileSync(pidFile, String(c.pid));
} else {
  writeFileSync(pidFile, JSON.stringify(startDetached(process.execPath, args, process.env)));
}
