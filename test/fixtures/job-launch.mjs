// #5799: what `cb relay` does inside a seat tool's job: start a long-lived child and return. argv: <mode> <out> <envfile>.
// mode plain: Node's detached spawn (the relay launcher before #5799); outside: cli/detach.ts. The child writes the
// CB_DETACH_COMMAND it got (none: "undefined") to <envfile>, then sleeps.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { startDetached } from '../../cli/detach.ts';

const [mode, out, envFile] = process.argv.slice(2);
const args = ['-e', "require('fs').writeFileSync(process.argv[1], String(process.env.CB_DETACH_COMMAND)); setTimeout(() => {}, 60000)", envFile];
if (mode === 'plain') {
  const c = spawn(process.execPath, args, { detached: true, stdio: 'ignore', windowsHide: true });
  c.unref();
  writeFileSync(out, JSON.stringify({ pid: c.pid }));
} else {
  writeFileSync(out, JSON.stringify(startDetached(process.execPath, args, process.env)));
}
